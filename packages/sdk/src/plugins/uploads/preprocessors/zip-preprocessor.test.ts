import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { chmod, mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { SessionFileStore } from '~/core/file-store/file-store.js'
import { ArchiveBudget } from '~/lib/archive/index.js'
import { SYMLINK_INFO_ZIP_6_FIXTURE } from '~/lib/archive/archive-inspection.fixtures.js'
import type { ProcessRunner } from '~/platform/process.js'
import { silentLogger } from '../../../lib/logger/logger.js'
import { createNodePlatform } from '../../../testing/node-platform.js'
import { type PreprocessorContext, PreprocessorRegistry } from '../preprocessor.js'
import type { UploadSource } from '../source.js'
import { ZipPreprocessor } from './zip-preprocessor.js'

/** Names a path the stubbed process runner answers for; the bytes copied for the tools do not matter. */
function localZip(path: string): UploadSource {
	const unread = () => {
		throw new Error('The zip preprocessor reads the archive through its tools')
	}
	return { size: 0, localPath: path, stream: unread, bytes: async () => new Uint8Array(), range: unread }
}

/** The tools work on a private copy, never on the path the upload has in the session directory. */
function staged(name: string, prefix = '') {
	return expect.stringMatching(new RegExp(`^${prefix}${tmpdir()}/roj-upload-[^/]+/input/${name.replace('.', '\\.')}$`))
}

interface ListingEntry {
	name: string
	size: number
	type?: 'file' | 'directory'
}

function zipListing(entries: readonly ListingEntry[]): string {
	const noun = entries.length === 1 ? 'entry' : 'entries'
	const bodies = entries.map((entry, index) => {
		const type = entry.type ?? 'file'
		const mode = type === 'directory' ? '040775' : '100664'
		return `Central directory entry #${index + 1}:
---------------------------

  ${entry.name}

  file system or operating system of origin:      Unix
  uncompressed size:                              ${entry.size} bytes
  length of filename:                             ${new TextEncoder().encode(entry.name).byteLength} characters
  Unix file attributes (${mode} octal):            attributes
  MS-DOS file attributes (00 hex):                none
`
	})
	return `Archive: fixture.zip
  central directory contains ${entries.length} ${noun}.

${bodies.join('\n')}`
}

describe('ZipPreprocessor archive inspection', () => {
	const platform = createNodePlatform()
	let workDir: string

	beforeEach(async () => {
		workDir = await mkdtemp(join(tmpdir(), 'roj-zip-preprocessor-'))
	})

	afterEach(async () => {
		await rm(workDir, { recursive: true, force: true })
	})

	function createContext(): PreprocessorContext {
		return {
			files: new SessionFileStore(workDir, undefined, false, platform.fs, 'session'),
			uploadId: 'upload',
			sessionId: 'session',
			filename: 'archive.zip',
			attempt: 1,
		}
	}

	it.each([
		['parent traversal', zipListing([{ name: '../outside.txt', size: 1 }])],
		['backslash path', zipListing([{ name: 'dir\\outside.txt', size: 1 }])],
		['symlink', SYMLINK_INFO_ZIP_6_FIXTURE],
		[
			'entry limit',
			zipListing(
				Array.from({ length: 501 }, (_, index) => ({
					name: `file-${index}.txt`,
					size: 0,
				})),
			),
		],
		['size limit', zipListing([{ name: 'large.bin', size: 100 * 1024 * 1024 + 1 }])],
	])('rejects %s before extraction or derived writes', async (_label, listing) => {
		const calls: string[][] = []
		const process: ProcessRunner = {
			async execFile(command, args) {
				calls.push([command, ...args])
				return { stdout: listing, stderr: '' }
			},
			spawn() {
				throw new Error('not used')
			},
		}
		const preprocessor = new ZipPreprocessor({
			registry: new PreprocessorRegistry(),
			logger: silentLogger,
			fs: platform.fs,
			process,
			tmpDir: platform.tmpDir,
		})

		const result = await preprocessor.process(localZip('/unsafe.zip'), 'application/zip', createContext())

		expect(result.ok).toBe(false)
		expect(calls).toEqual([['unzip', '-Z', '-v', staged('unsafe.zip')]])
		expect(await platform.fs.exists(join(workDir, 'extracted'))).toBe(false)
		expect(await platform.fs.exists(join(workDir, 'content.txt'))).toBe(false)
	})

	it('fails a warning from archive inspection without extracting', async () => {
		let callCount = 0
		const process: ProcessRunner = {
			async execFile() {
				callCount++
				throw new Error('unzip exited with code 1 after warnings')
			},
			spawn() {
				throw new Error('not used')
			},
		}
		const preprocessor = new ZipPreprocessor({
			registry: new PreprocessorRegistry(),
			logger: silentLogger,
			fs: platform.fs,
			process,
			tmpDir: platform.tmpDir,
		})

		const result = await preprocessor.process(localZip('/warning.zip'), 'application/zip', createContext())

		expect(result.ok).toBe(false)
		expect(callCount).toBe(1)
		expect(await platform.fs.exists(join(workDir, 'extracted'))).toBe(false)
	})

	it('fails an extraction warning without listing or writing derived files', async () => {
		const calls: string[][] = []
		const process: ProcessRunner = {
			async execFile(command, args) {
				calls.push([command, ...args])
				if (args[0] === '-Z') {
					return { stdout: zipListing([{ name: 'safe.txt', size: 4 }]), stderr: '' }
				}
				throw new Error('unzip exited with code 1 after warnings')
			},
			spawn() {
				throw new Error('not used')
			},
		}
		const preprocessor = new ZipPreprocessor({
			registry: new PreprocessorRegistry(),
			logger: silentLogger,
			fs: platform.fs,
			process,
			tmpDir: platform.tmpDir,
		})

		const result = await preprocessor.process(localZip('/warning.zip'), 'application/zip', createContext())

		expect(result.ok).toBe(false)
		expect(calls).toHaveLength(2)
		expect(calls[0]).toEqual(['unzip', '-Z', '-v', staged('warning.zip')])
		expect(calls[1]?.slice(0, 4)).toEqual(['unzip', '-q', '-o', staged('warning.zip')])
		expect(await platform.fs.exists(join(workDir, 'content.txt'))).toBe(false)
	})

	it('propagates an inspection abort without extracting', async () => {
		const controller = new AbortController()
		const reason = new Error('cancel inspection')
		let callCount = 0
		const process: ProcessRunner = {
			async execFile(_command, _args, options) {
				callCount++
				expect(options?.signal).toBe(controller.signal)
				controller.abort(reason)
				throw reason
			},
			spawn() {
				throw new Error('not used')
			},
		}
		const preprocessor = new ZipPreprocessor({
			registry: new PreprocessorRegistry(),
			logger: silentLogger,
			fs: platform.fs,
			process,
			tmpDir: platform.tmpDir,
		})

		const result = await preprocessor.process(localZip('/aborted.zip'), 'application/zip', {
			...createContext(),
			signal: controller.signal,
		})

		expect(result).toEqual({ ok: false, error: reason })
		expect(callCount).toBe(1)
		expect(await platform.fs.exists(join(workDir, 'extracted'))).toBe(false)
	})

	it('does not extract when inspection resolves after aborting', async () => {
		const controller = new AbortController()
		const reason = new Error('cancel after listing')
		const calls: string[][] = []
		const process: ProcessRunner = {
			async execFile(command, args) {
				calls.push([command, ...args])
				controller.abort(reason)
				return { stdout: zipListing([{ name: 'safe.txt', size: 4 }]), stderr: '' }
			},
			spawn() {
				throw new Error('not used')
			},
		}
		const preprocessor = new ZipPreprocessor({
			registry: new PreprocessorRegistry(),
			logger: silentLogger,
			fs: platform.fs,
			process,
			tmpDir: platform.tmpDir,
		})

		const result = await preprocessor.process(localZip('/abort-after-listing.zip'), 'application/zip', {
			...createContext(),
			signal: controller.signal,
		})

		expect(result).toEqual({ ok: false, error: reason })
		expect(calls).toEqual([['unzip', '-Z', '-v', staged('abort-after-listing.zip')]])
		expect(await platform.fs.exists(join(workDir, 'extracted'))).toBe(false)
	})

	it('stores an entry whose permissions keep even its owner from reading it', async () => {
		const stored: string[] = []
		const process: ProcessRunner = {
			...platform.process,
			async execFile(command, args, options) {
				if (command === 'chmod') return platform.process.execFile(command, args, options)
				if (args[0] === '-Z') return { stdout: zipListing([{ name: 'closed.txt', size: 4 }]), stderr: '' }
				const path = join(args[args.indexOf('-d') + 1], 'closed.txt')
				await writeFile(path, 'text')
				await chmod(path, 0)
				return { stdout: '', stderr: '' }
			},
		}
		const preprocessor = new ZipPreprocessor({ registry: new PreprocessorRegistry(), logger: silentLogger, fs: platform.fs, process, tmpDir: platform.tmpDir })
		const context = createContext()
		const result = await preprocessor.process(localZip('/closed.zip'), 'application/zip', context)
		if (!result.ok) throw result.error
		const read = await context.files.read('extracted/closed.txt')
		if (read.ok) stored.push(read.value)
		expect(stored).toEqual(['text'])
	})

	it('deletes its copy also when extraction fails and leaves a closed directory', async () => {
		let staging = ''
		const process: ProcessRunner = {
			...platform.process,
			async execFile(command, args, options) {
				if (command === 'chmod') return platform.process.execFile(command, args, options)
				if (args[0] === '-Z') return { stdout: zipListing([{ name: 'closed/a.txt', size: 4 }]), stderr: '' }
				staging = args[args.indexOf('-d') + 1]
				await mkdir(join(staging, 'closed'))
				await writeFile(join(staging, 'closed/a.txt'), 'text')
				await chmod(join(staging, 'closed'), 0)
				throw new Error('bad CRC')
			},
		}
		const preprocessor = new ZipPreprocessor({ registry: new PreprocessorRegistry(), logger: silentLogger, fs: platform.fs, process, tmpDir: platform.tmpDir })
		const result = await preprocessor.process(localZip('/damaged.zip'), 'application/zip', createContext())
		expect(result).toMatchObject({ ok: false, error: { message: 'unzip failed: bad CRC' } })
		expect(await platform.fs.exists(dirname(staging))).toBe(false)
	})

	it('names the tool that failed', async () => {
		const process: ProcessRunner = {
			...platform.process,
			async execFile(command, args) {
				if (command === 'chmod') throw new Error('spawn chmod ENOENT')
				return { stdout: args[0] === '-Z' ? zipListing([{ name: 'a.txt', size: 4 }]) : '', stderr: '' }
			},
		}
		const preprocessor = new ZipPreprocessor({ registry: new PreprocessorRegistry(), logger: silentLogger, fs: platform.fs, process, tmpDir: platform.tmpDir })
		const result = await preprocessor.process(localZip('/a.zip'), 'application/zip', createContext())
		expect(result).toMatchObject({ ok: false, error: { message: 'chmod of the extracted files failed' } })
	})

	it('stores a read-only entry as read-only', async () => {
		const process: ProcessRunner = {
			...platform.process,
			async execFile(command, args, options) {
				if (command === 'chmod') return platform.process.execFile(command, args, options)
				if (args[0] === '-Z') return { stdout: zipListing([{ name: 'fixed.sh', size: 4 }]), stderr: '' }
				const path = join(args[args.indexOf('-d') + 1], 'fixed.sh')
				await writeFile(path, 'text')
				await chmod(path, 0o555)
				return { stdout: '', stderr: '' }
			},
		}
		const preprocessor = new ZipPreprocessor({ registry: new PreprocessorRegistry(), logger: silentLogger, fs: platform.fs, process, tmpDir: platform.tmpDir })
		const result = await preprocessor.process(localZip('/fixed.zip'), 'application/zip', createContext())
		if (!result.ok) throw result.error
		expect((await stat(join(workDir, 'extracted/fixed.sh'))).mode & 0o777).toBe(0o555)
	})

	it('inspects each nested archive before extracting that depth', async () => {
		const calls: string[] = []
		const process: ProcessRunner = {
			async execFile(command, args) {
				if (command === 'chmod') return { stdout: '', stderr: '' }
				if (args[0] === '-Z') {
					const archivePath = args[args.length - 1]
					calls.push(`inspect:${archivePath}`)
					return archivePath.endsWith('nested.zip')
						? {
								stdout: zipListing([{ name: 'leaf.txt', size: 4 }]),
								stderr: '',
							}
						: {
								stdout: zipListing([{ name: 'nested.zip', size: 4 }]),
								stderr: '',
							}
				}

				const archivePath = args[2]
				const destination = args[args.indexOf('-d') + 1]
				calls.push(`extract:${archivePath}`)
				await mkdir(destination, { recursive: true })
				if (archivePath.endsWith('nested.zip')) {
					await writeFile(join(destination, 'leaf.txt'), 'leaf')
				} else {
					await writeFile(join(destination, 'nested.zip'), 'nested')
				}
				return { stdout: '', stderr: '' }
			},
			spawn() {
				throw new Error('not used')
			},
		}
		const preprocessor = new ZipPreprocessor({
			registry: new PreprocessorRegistry(),
			logger: silentLogger,
			fs: platform.fs,
			process,
			tmpDir: platform.tmpDir,
		})

		const result = await preprocessor.process(localZip('/outer.zip'), 'application/zip', createContext())

		expect(result.ok).toBe(true)
		expect(calls).toEqual([
			staged('outer.zip', 'inspect:'),
			staged('outer.zip', 'extract:'),
			staged('nested.zip', 'inspect:'),
			staged('nested.zip', 'extract:'),
		])
	})

	it('shares one configured budget across nested archives', async () => {
		const calls: string[] = []
		const process: ProcessRunner = {
			async execFile(command, args) {
				if (command === 'chmod') return { stdout: '', stderr: '' }
				if (args[0] === '-Z') {
					const archivePath = args[args.length - 1]
					calls.push(`inspect:${archivePath}`)
					return archivePath.endsWith('nested.zip')
						? { stdout: zipListing([{ name: 'one.txt', size: 3 }, { name: 'two.txt', size: 3 }]), stderr: '' }
						: { stdout: zipListing([{ name: 'nested.zip', size: 4 }]), stderr: '' }
				}

				const archivePath = args[2]
				const destination = args[args.indexOf('-d') + 1]
				calls.push(`extract:${archivePath}`)
				await mkdir(destination, { recursive: true })
				await writeFile(join(destination, 'nested.zip'), 'nested')
				return { stdout: '', stderr: '' }
			},
			spawn() {
				throw new Error('not used')
			},
		}
		const preprocessor = new ZipPreprocessor({
			registry: new PreprocessorRegistry(),
			logger: silentLogger,
			fs: platform.fs,
			process,
			tmpDir: platform.tmpDir,
		})

		const result = await preprocessor.process(localZip('/outer.zip'), 'application/zip', {
			...createContext(),
			archiveBudget: new ArchiveBudget({ maxEntries: 2, maxTotalUncompressedSize: 100 }),
		})

		expect(result.ok).toBe(false)
		if (result.ok) return
		expect(result.error.message).toContain('aggregate 2 entry limit')
		expect(calls).toEqual([
			staged('outer.zip', 'inspect:'),
			staged('outer.zip', 'extract:'),
			staged('nested.zip', 'inspect:'),
		])
	})
})
