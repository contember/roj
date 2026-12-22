import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

let emptyFile: string | undefined

/** A regular file with no content on the host, to mount over one that a command must not read or change. */
export function emptyHostFile(): string {
	// The host may clean its temporary directory while it runs.
	if (emptyFile !== undefined && existsSync(emptyFile)) return emptyFile
	const dir = mkdtempSync(join(tmpdir(), 'roj-empty-'))
	process.once('exit', () => rmSync(dir, { recursive: true, force: true }))
	const path = join(dir, 'empty')
	writeFileSync(path, '', { mode: 0o444 })
	emptyFile = path
	return path
}
