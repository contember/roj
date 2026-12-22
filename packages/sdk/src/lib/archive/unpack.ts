import type { FileSystem } from '~/platform/fs.js'
import type { ProcessRunner } from '~/platform/process.js'

const DEFAULT_TIMEOUT_MS = 60_000
const MAX_BUFFER = 50 * 1024 * 1024

/** An archive can carry permissions that keep its owner from reading what was extracted, so those are added. */
export async function unpackZip(
	process: ProcessRunner,
	archive: string,
	dir: string,
	options: { exclude?: readonly string[]; signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<void> {
	const run = { timeout: options.timeoutMs ?? DEFAULT_TIMEOUT_MS, maxBuffer: MAX_BUFFER, signal: options.signal }
	const exclude = options.exclude?.length ? ['-x', ...options.exclude] : []
	await process.execFile('unzip', ['-q', '-o', archive, '-d', dir, ...exclude], run)
	try {
		await process.execFile('chmod', ['-R', 'u+rX', dir], run)
	} catch (error) {
		throw new Error('chmod of the extracted files failed', { cause: error })
	}
}

/** Deletes a directory tools wrote to, also when an archive's permissions keep its owner from emptying it. */
export async function removeUnpacked(host: { fs: FileSystem; process: ProcessRunner }, dir: string): Promise<void> {
	try {
		await host.fs.rm(dir, { recursive: true, force: true })
	} catch {
		await host.process.execFile('chmod', ['-R', 'u+rwX', dir], { timeout: DEFAULT_TIMEOUT_MS })
		await host.fs.rm(dir, { recursive: true, force: true })
	}
}
