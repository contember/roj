import { afterEach, beforeEach, expect, test } from 'bun:test'
import { writeFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { SessionFileStore } from '~/core/file-store/file-store.js'
import { Ok } from '~/lib/utils/result.js'
import type { ProcessRunner } from '~/platform/process.js'
import { silentLogger } from '../../../lib/logger/logger.js'
import { createNodePlatform } from '../../../testing/node-platform.js'
import { PreprocessorRegistry } from '../preprocessor.js'
import { PdfPreprocessor } from './pdf-preprocessor.js'

const platform = createNodePlatform()
let workDir: string

beforeEach(async () => {
	workDir = await mkdtemp(join(tmpdir(), 'roj-pdf-preprocessor-'))
})

afterEach(async () => {
	await rm(workDir, { recursive: true, force: true })
})

test('describes at most 20 pictures when one scan finds more', async () => {
	const names = Array.from({ length: 40 }, (_, index) => `img-${String(index).padStart(3, '0')}.png`)
	let measured = 0
	const process: ProcessRunner = {
		async execFile(command, args) {
			if (command === 'pdfimages') {
				const imagesDir = dirname(args[args.length - 1])
				// Synchronous, so the first scan of the directory finds all of them.
				for (const name of names) writeFileSync(join(imagesDir, name), new Uint8Array(1000))
			}
			if (command === 'vipsheader') {
				measured++
				return { stdout: '100\n100\n', stderr: '' }
			}
			return { stdout: '', stderr: '' }
		},
		spawn() {
			throw new Error('not used')
		},
	}
	const classified: string[] = []
	const registry = new PreprocessorRegistry()
	registry.register({
		name: 'classifier',
		supportedMimeTypes: ['image/*'],
		async process(_source, _mimeType, ctx) {
			classified.push(ctx.filename)
			return Ok({ extractedContent: 'A picture' })
		},
	})
	const bytes = new Uint8Array([1])
	const preprocessor = new PdfPreprocessor({ registry, logger: silentLogger, fs: platform.fs, process, tmpDir: platform.tmpDir })

	const result = await preprocessor.process(
		{
			size: bytes.length,
			localPath: '/document.pdf',
			stream: () => new Blob([bytes]).stream(),
			bytes: async () => bytes,
			range: async (offset, length) => bytes.subarray(offset, offset + length),
		},
		'application/pdf',
		{
			files: new SessionFileStore(workDir, undefined, false, platform.fs, 'session'),
			uploadId: 'upload',
			sessionId: 'session',
			filename: 'document.pdf',
			attempt: 1,
		},
	)

	expect(measured).toBe(40)
	expect(classified).toHaveLength(20)
	expect(result.ok && result.value.derivedPaths).toHaveLength(21)
})
