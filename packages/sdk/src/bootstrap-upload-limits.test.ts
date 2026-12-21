import { afterEach, describe, expect, it } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { bootstrap, createSystemFromServices } from './bootstrap.js'
import { createBunPlatform } from './bun-platform/index.js'
import type { Config } from './config.js'
import { MockLLMProvider } from './core/llm/mock.js'
import { createTestPreset } from './testing/preset-helpers.js'
import type { UploadSettings } from './user-config.js'

const MiB = 1024 * 1024

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

async function bootWithUploads(uploads: UploadSettings | undefined, hostOverrides: Partial<Config> = {}, hostProcessingTimeoutMs?: number) {
	const dataPath = await mkdtemp(join(tmpdir(), 'roj-bootstrap-uploads-'))
	cleanups.push(() => rm(dataPath, { recursive: true, force: true }))
	const preset = createTestPreset()
	const config: Config = {
		port: 0,
		host: 'localhost',
		dataPath,
		persistence: 'memory',
		logLevel: 'error',
		logFormat: 'console',
		llmMock: () => ({ content: 'Ok', toolCalls: [], finishReason: 'stop', metrics: MockLLMProvider.defaultMetrics() }),
		...hostOverrides,
	}
	const services = bootstrap(config, { presets: [preset], uploads }, createBunPlatform(), { uploads: { processingTimeoutMs: hostProcessingTimeoutMs } })
	const system = createSystemFromServices(services)
	cleanups.push(() => system.shutdown())
	const created = await system.sessionManager.createSession(preset.id)
	if (!created.ok) throw new Error(created.error.message)
	const sessionId = created.value.id
	return {
		services,
		/** Declares `size` but sends a few bytes: the limit is checked against the declared size first. */
		upload: (size: number) =>
			system.sessionManager.callPluginMethod(sessionId, 'uploads.upload', {
				sessionId: String(sessionId),
				filename: 'source.txt',
				mimeType: 'text/plain',
				size,
				fileBuffer: Buffer.from('tiny'),
			}),
	}
}

describe('upload limits declared in the user config', () => {
	it('a declared maxFileSize replaces the 10 MB default and still refuses a larger file', async () => {
		const host = await bootWithUploads({ maxFileSize: 100 * MiB })

		expect((await host.upload(99 * MiB)).ok).toBe(true)

		const tooLarge = await host.upload(100 * MiB + 1)
		expect(tooLarge.ok).toBe(false)
		if (!tooLarge.ok) expect(tooLarge.error.message).toContain('File too large: max 100MB')
	})

	it('keeps the 10 MB default without a declaration', async () => {
		const host = await bootWithUploads(undefined)

		const tooLarge = await host.upload(10 * MiB + 1)
		expect(tooLarge.ok).toBe(false)
		if (!tooLarge.ok) expect(tooLarge.error.message).toContain('File too large: max 10MB')
	})

	it('a limit the host sets wins over the declared one', async () => {
		const host = await bootWithUploads({ maxFileSize: 100 * MiB }, { uploadMaxFileSize: 20 * MiB })

		const tooLarge = await host.upload(21 * MiB)
		expect(tooLarge.ok).toBe(false)
		if (!tooLarge.ok) expect(tooLarge.error.message).toContain('File too large: max 20MB')
	})

	it('merges archive limits per field, the host field first', async () => {
		const host = await bootWithUploads(
			{ archiveLimits: { maxEntries: 5000, maxTotalUncompressedSize: 500 * MiB } },
			{ uploadArchiveLimits: { maxEntries: 800, maxTotalUncompressedSize: undefined } },
		)

		expect(host.services.config.uploadArchiveLimits).toEqual({ maxEntries: 800, maxTotalUncompressedSize: 500 * MiB })
	})

	it('a declared processing timeout replaces the 120 s default unless the host sets one', async () => {
		expect((await bootWithUploads({ processingTimeoutMs: 600_000 })).services.uploadProcessingTimeoutMs).toBe(600_000)
		expect((await bootWithUploads({ processingTimeoutMs: 600_000 }, {}, 300_000)).services.uploadProcessingTimeoutMs).toBe(300_000)
	})

	it('refuses a declared limit that is not a valid size', async () => {
		await expect(bootWithUploads({ maxFileSize: 0 })).rejects.toThrow('Invalid uploads.maxFileSize: 0')
		await expect(bootWithUploads({ archiveLimits: { maxEntries: 1.5 } })).rejects.toThrow('Invalid uploads.archiveLimits.maxEntries: 1.5')
		await expect(bootWithUploads({ processingTimeoutMs: -1 })).rejects.toThrow('Invalid uploads.processingTimeoutMs: -1')
	})

	it('refuses an invalid declared limit even where the host overrides it', async () => {
		await expect(bootWithUploads({ maxFileSize: -1 }, { uploadMaxFileSize: 20 * MiB })).rejects.toThrow('Invalid uploads.maxFileSize: -1')
		await expect(
			bootWithUploads({ archiveLimits: { maxEntries: -5 } }, { uploadArchiveLimits: { maxEntries: 800 } }),
		).rejects.toThrow('Invalid uploads.archiveLimits.maxEntries: -5')
		await expect(bootWithUploads({ processingTimeoutMs: 0 }, {}, 600_000)).rejects.toThrow('Invalid uploads.processingTimeoutMs: 0')
	})
})
