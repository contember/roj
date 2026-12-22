/**
 * A private directory for the command-line tools a preprocessor runs.
 *
 * They open their files by path, and agent commands can change what a path in the session directory leads to while a
 * tool runs. So the tool gets a copy of the upload here and writes here; its output reaches the session through a FileStore.
 */

import { basename, join } from 'node:path'
import { SessionFileStore } from '~/core/file-store/file-store.js'
import type { FileEntry, FileStore } from '~/core/file-store/types.js'
import { removeUnpacked } from '~/lib/archive/index.js'
import type { FileSystem } from '~/platform/fs.js'
import type { ProcessRunner } from '~/platform/process.js'
import type { UploadSource } from '../source.js'

export interface Staging {
	/** The copy of the upload, under its own name because tools go by the extension. */
	inputPath: string
	/** Where the tools write. Empty at the start. */
	outputDir: string
	/** The same directory as a store. */
	output: FileStore
}

export async function withStaging<T>(
	host: { fs: FileSystem; process: ProcessRunner; tmpDir: string },
	source: UploadSource,
	filename: string,
	use: (staging: Staging) => Promise<T>,
): Promise<T> {
	const root = join(host.tmpDir, `roj-upload-${crypto.randomUUID()}`)
	const inputDir = join(root, 'input')
	const outputDir = join(root, 'output')
	try {
		// Uploads are private, and other users of the machine can reach `tmpDir`.
		await host.fs.mkdir(root, { recursive: true, mode: 0o700 })
		await host.fs.mkdir(inputDir, { recursive: true })
		await host.fs.mkdir(outputDir, { recursive: true })
		const inputPath = join(inputDir, basename(filename))
		await host.fs.writeFile(inputPath, await source.bytes())
		return await use({ inputPath, outputDir, output: new SessionFileStore(outputDir, undefined, false, host.fs, 'session') })
	} finally {
		await removeUnpacked(host, root)
	}
}

/** Copies every regular file the tools wrote, with its permissions, and returns them. Throws when one cannot be stored. */
export async function storeOutput(fs: FileSystem, { output: from, outputDir }: Staging, to: FileStore): Promise<FileEntry[]> {
	const listed = await from.list('', { maxDepth: Number.MAX_SAFE_INTEGER })
	if (!listed.ok) throw new Error(`Could not list the extracted files: ${listed.error}`)
	const files = listed.value.filter((entry) => entry.type === 'file')
	for (const file of files) {
		const content = await from.read(file.name, { type: 'buffer' })
		if (!content.ok) throw new Error(`Could not read an extracted file: ${content.error}`)
		const { mode } = await fs.stat(join(outputDir, file.name))
		const written = await to.write(file.name, content.value, { mode: mode & 0o777 })
		if (!written.ok) throw new Error(`Could not store an extracted file: ${written.error}`)
	}
	return files
}
