import { describe, expect, it } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import z from 'zod/v4'
import { DOCUMENTS_DIR } from '~/core/llm/document-content.js'
import { MockLLMProvider } from '~/core/llm/mock.js'
import { withSessionId } from '~/core/events/test-helpers.js'
import { definePlugin } from '~/core/plugins/plugin-builder.js'
import { SessionId } from '~/core/sessions/schema.js'
import { createTool } from '~/core/tools/definition.js'
import { ToolCallId } from '~/core/tools/schema.js'
import { Ok } from '~/lib/utils/result.js'
import { moveInjectedResource } from '~/plugins/resources/fork.js'
import { resourcesPlugin } from '~/plugins/resources/plugin.js'
import { resourceEvents } from '~/plugins/resources/state.js'
import { resultEvictionPlugin } from '~/plugins/result-eviction/index.js'
import { selectSessionStats } from '~/plugins/session-stats/index.js'
import { uploadEvents } from '~/plugins/uploads/state.js'
import { createTestPreset, TestHarness, TestSession } from '~/testing/index.js'

const sessionDirSchema = z.object({ dir: z.string() })
const locatePlugin = definePlugin('locate')
	.method('sessionDir', { input: z.object({}), output: sessionDirSchema, handler: async (ctx) => Ok({ dir: ctx.environment.sessionDir }) })
	.tools(() => [createTool({ name: 'long_output', description: 'Long output', input: z.object({}), execute: async () => Ok('long result '.repeat(20_000)) })])
	.build()

async function sessionDir(session: TestSession): Promise<string> {
	const located = await session.callPluginMethod('locate.sessionDir', {})
	if (!located.ok) throw new Error(located.error.message)
	return sessionDirSchema.parse(located.value).dir
}

async function forkOf(harness: TestHarness, session: TestSession, eventIndex?: number): Promise<TestSession> {
	const forked = await harness.sessionManager.forkSession(session.sessionId, eventIndex ?? (await session.getEvents()).length - 1)
	if (!forked.ok) throw new Error(forked.error.message)
	return new TestSession(forked.value, harness)
}

const upload = (session: TestSession, filename: string, content: string) =>
	session.callPluginMethod('uploads.upload', {
		sessionId: String(session.sessionId),
		filename,
		mimeType: 'text/plain',
		size: content.length,
		fileBuffer: Buffer.from(content),
	})

async function inject(session: TestSession, filename: string, content: string): Promise<void> {
	const injected = await session.callPluginMethod('resources.inject', {
		sessionId: String(session.sessionId),
		filename,
		mimeType: 'text/plain',
		size: content.length,
		fileBuffer: Buffer.from(content),
	})
	expect(injected.ok).toBe(true)
}

describe('the files of a forked session', () => {
	it('include the messages and tool results that were cut in the history, also after the original is gone', async () => {
		const harness = new TestHarness({
			presets: [createTestPreset()],
			systemPlugins: [resultEvictionPlugin, locatePlugin],
			llmProvider: MockLLMProvider.withSequence([{ toolCalls: [{ id: ToolCallId('tc1'), name: 'long_output', input: {} }] }, { content: 'Done', toolCalls: [] }]),
		})
		const source = await harness.createSession('test')
		await source.sendAndWaitForIdle('long question '.repeat(20_000))
		const history = JSON.stringify([...source.state.agents.values()].map((agent) => agent.conversationHistory))
		const named = [...history.matchAll(/saved to: (\.[^\s\]]+)/g)].map(([, path]) => path)
		expect(named).toHaveLength(2)

		const fork = await forkOf(harness, source)
		await rm(await sessionDir(source), { recursive: true })

		const dir = await sessionDir(fork)
		const contents = await Promise.all(named.map((path) => readFile(join(dir, path), 'utf-8')))
		expect(contents[0]).toContain('long question')
		expect(contents[1]).toContain('long result')
		await harness.shutdown()
	})

	it('include the uploads the history knows, waiting for the next message as they did at that point', async () => {
		const harness = new TestHarness({ presets: [createTestPreset()], systemPlugins: [locatePlugin], llmProvider: MockLLMProvider.withFixedResponse({ content: 'Ok', toolCalls: [] }) })
		const source = await harness.createSession('test')
		expect((await upload(source, 'first.txt', 'first file')).ok).toBe(true)
		const forkPoint = (await source.getEvents()).length - 1
		const [first] = await source.getEventsByType(uploadEvents, 'attachment_uploaded')
		await source.sendAndWaitForIdle('Read it')
		expect((await upload(source, 'later.txt', 'later file')).ok).toBe(true)

		const fork = await forkOf(harness, source, forkPoint)

		const uploadDir = join(await sessionDir(fork), 'uploads', first.uploadId)
		expect(await readFile(join(uploadDir, 'first.txt'), 'utf-8')).toBe('first file')
		const metadata: unknown = JSON.parse(await readFile(join(uploadDir, 'meta.json'), 'utf-8'))
		expect(metadata).toMatchObject({ sessionId: String(fork.sessionId), path: expect.stringContaining(String(fork.sessionId)) })
		expect(metadata).not.toHaveProperty('usedInMessageId')
		expect(JSON.stringify(await fork.getEvents())).not.toContain('later.txt')
		const deleted = await fork.callPluginMethod('uploads.delete', { sessionId: String(fork.sessionId), uploadId: first.uploadId })
		expect(deleted.ok).toBe(true)
		expect(await readFile(join(await sessionDir(source), 'uploads', first.uploadId, 'first.txt'), 'utf-8')).toBe('first file')
		await harness.shutdown()
	})

	it('include the injected resources, in the directory of the fork', async () => {
		const root = await mkdtemp(join(tmpdir(), 'roj-fork-'))
		const harness = new TestHarness({
			presets: [createTestPreset({ workspaceDir: join(root, '{sessionId}'), plugins: [resourcesPlugin.configure({ targetDir: 'assets' })] })],
		})
		try {
			const workspaceDir = join(root, 'original')
			await mkdir(workspaceDir)
			const source = await harness.createSession('test', { workspaceDir })
			await inject(source, 'logo.txt', 'logo')

			const fork = await forkOf(harness, source)

			const targetDir = join(root, String(fork.sessionId), 'assets')
			expect(await fork.getEventsByType(resourceEvents, 'resource_injected')).toMatchObject([{ targetDir, paths: ['logo.txt'] }])
			expect(await readFile(join(targetDir, 'logo.txt'), 'utf-8')).toBe('logo')
		} finally {
			await harness.shutdown()
			await rm(root, { recursive: true, force: true })
		}
	})

	it('include the injected resources of a host that keeps them outside the workspace, by session', async () => {
		const root = await mkdtemp(join(tmpdir(), 'roj-fork-'))
		const targetDir = ({ sessionId }: { sessionId: string }) => join(root, 'assets', sessionId)
		const harness = new TestHarness({ presets: [createTestPreset({ plugins: [resourcesPlugin.configure({ targetDir })] })] })
		try {
			const source = await harness.createSession('test')
			await inject(source, 'logo.txt', 'logo')

			const fork = await forkOf(harness, source)

			expect(await fork.getEventsByType(resourceEvents, 'resource_injected')).toMatchObject([{ targetDir: join(root, 'assets', String(fork.sessionId)) }])
			expect(await readFile(join(root, 'assets', String(fork.sessionId), 'logo.txt'), 'utf-8')).toBe('logo')
		} finally {
			await harness.shutdown()
			await rm(root, { recursive: true, force: true })
		}
	})

	it('leave a shared directory shared when its name only contains the session ID', () => {
		const resourceInjected = (targetDir: string) =>
			withSessionId(SessionId('app'), resourceEvents.create('resource_injected', {
				resourceId: 'r1', filename: 'logo.txt', mimeType: 'text/plain', paths: ['logo.txt'], targetDir, injectedAt: 1,
			}))
		const event = resourceInjected('/data/app-assets')
		const directories = {
			source: { sessionId: SessionId('app'), sessionDir: '/sessions/app' },
			target: { sessionId: SessionId('fork'), sessionDir: '/sessions/fork' },
		}
		expect(moveInjectedResource(event, directories)).toEqual(event)
		expect(moveInjectedResource(resourceInjected('/data/app/assets'), directories)).toMatchObject({ targetDir: '/data/fork/assets' })
	})

	it('leave out what the agent put in place of an injected resource', async () => {
		const root = await mkdtemp(join(tmpdir(), 'roj-fork-'))
		const harness = new TestHarness({
			presets: [createTestPreset({ workspaceDir: join(root, '{sessionId}'), plugins: [resourcesPlugin.configure({ targetDir: 'assets' })] })],
		})
		try {
			const workspaceDir = join(root, 'original')
			await mkdir(workspaceDir)
			const source = await harness.createSession('test', { workspaceDir })
			for (const filename of ['link.txt', 'directory.txt', 'gone.txt', 'kept.txt']) await inject(source, filename, 'logo')
			const assets = join(workspaceDir, 'assets')
			for (const filename of ['link.txt', 'directory.txt', 'gone.txt']) await rm(join(assets, filename))
			await symlink(join(assets, 'kept.txt'), join(assets, 'link.txt'))
			await mkdir(join(assets, 'directory.txt'))

			const fork = await forkOf(harness, source)

			expect(await readdir(join(root, String(fork.sessionId), 'assets'))).toEqual(['kept.txt'])
		} finally {
			await harness.shutdown()
			await rm(root, { recursive: true, force: true })
		}
	})

	it('leave out an upload whose metadata was replaced', async () => {
		const harness = new TestHarness({ presets: [createTestPreset()], systemPlugins: [locatePlugin] })
		const source = await harness.createSession('test')
		expect((await upload(source, 'first.txt', 'first file')).ok).toBe(true)
		const [first] = await source.getEventsByType(uploadEvents, 'attachment_uploaded')
		const metadataPath = join(await sessionDir(source), 'uploads', first.uploadId, 'meta.json')
		await rm(metadataPath)
		await mkdir(metadataPath)

		const fork = await forkOf(harness, source)
		expect(await fork.getEventsByType(uploadEvents, 'attachment_uploaded')).toHaveLength(1)
		await harness.shutdown()
	})

	it('leave out only the entry that cannot be copied', async () => {
		const harness = new TestHarness({ presets: [createTestPreset()], systemPlugins: [locatePlugin] })
		const source = await harness.createSession('test')
		const dir = await sessionDir(source)
		for (const kind of [DOCUMENTS_DIR, '.results']) {
			await mkdir(join(dir, kind), { recursive: true })
			for (const name of ['a.txt', 'c.txt']) await writeFile(join(dir, kind, name), name)
			execFileSync('mkfifo', [join(dir, kind, 'b.txt')])
		}

		const fork = await forkOf(harness, source)

		for (const kind of [DOCUMENTS_DIR, '.results']) {
			expect((await readdir(join(await sessionDir(fork), kind))).sort()).toEqual(['a.txt', 'c.txt'])
		}
		await harness.shutdown()
	})

	it('leave no session behind when they cannot be copied', async () => {
		const harness = new TestHarness({ presets: [createTestPreset()], systemPlugins: [locatePlugin] })
		const source = await harness.createSession('test')
		const dir = await sessionDir(source)
		await mkdir(dir, { recursive: true })
		await symlink(tmpdir(), join(dir, DOCUMENTS_DIR))
		const sessions = await harness.eventStore.listSessions()

		await expect(harness.sessionManager.forkSession(source.sessionId, (await source.getEvents()).length - 1)).rejects.toThrow('EACCES')

		expect(await harness.eventStore.listSessions()).toEqual(sessions)
		await harness.shutdown()
	})
})

describe('the cost of a forked session', () => {
	it('counts only the calls the fork makes itself', async () => {
		const metrics = { ...MockLLMProvider.defaultMetrics(), cost: 0.5 }
		const harness = new TestHarness({ presets: [createTestPreset()], mockHandler: () => ({ content: 'Ok', toolCalls: [], finishReason: 'stop', metrics }) })
		const source = await harness.createSession('test')
		await source.sendAndWaitForIdle('Hello')

		const fork = await forkOf(harness, source)
		expect(selectSessionStats(fork.state).totalCost).toBe(0)
		await fork.sendAndWaitForIdle('Go on')

		expect(selectSessionStats(fork.state).totalCost).toBe(0.5)
		expect(selectSessionStats(source.state).totalCost).toBe(0.5)
		await harness.shutdown()
	})
})
