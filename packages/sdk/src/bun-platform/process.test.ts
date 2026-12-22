import { dlopen, FFIType } from 'bun:ffi'
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { closeSync, openSync } from 'node:fs'
import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createBunProcessRunner } from './process.js'

const F_SETFD = 2

/** The sandbox relies on this: bubblewrap hands every descriptor it receives on to the command. */
describe.skipIf(process.platform !== 'linux')('a child process gets no descriptor of the host besides its standard streams', () => {
	const libc = () => dlopen('libc.so.6', {
		fcntl: { args: [FFIType.int, FFIType.int, FFIType.int], returns: FFIType.int },
		system: { args: [FFIType.cstring], returns: FFIType.int },
	})
	const runner = createBunProcessRunner()
	let directory: string
	let descriptor: number
	let script: string

	beforeEach(async () => {
		directory = await realpath(await mkdtemp(join(tmpdir(), 'roj-descriptors-')))
		descriptor = openSync(directory, 'r')
		// A descriptor the host was started with has no close-on-exec flag; one it opens itself does.
		expect(libc().symbols.fcntl(descriptor, F_SETFD, 0)).toBe(0)
		script = `readlink /proc/self/fd/${descriptor} || echo none`
	})

	afterEach(async () => {
		closeSync(descriptor)
		await rm(directory, { recursive: true, force: true })
	})

	it('a plain start inherits it (the probe itself works)', async () => {
		const output = join(directory, 'plain.txt')
		expect(libc().symbols.system(Buffer.from(`{ ${script}; } > '${output}'\0`))).toBe(0)
		expect(await readFile(output, 'utf-8')).toBe(`${directory}\n`)
	})

	it('execFile', async () => {
		expect((await runner.execFile('/bin/sh', ['-c', script])).stdout).toBe('none\n')
	})

	for (const detached of [false, true]) {
		it(`spawn${detached ? ', detached' : ''}`, async () => {
			const child = runner.spawn('/bin/sh', ['-c', script], { stdio: ['ignore', 'pipe', 'pipe'], detached })
			let stdout = ''
			child.stdout?.on('data', (chunk: Buffer) => { stdout += chunk.toString() })
			await new Promise<void>((done, failed) => child.once('error', failed).once('close', () => done()))
			expect(stdout).toBe('none\n')
		})
	}
})
