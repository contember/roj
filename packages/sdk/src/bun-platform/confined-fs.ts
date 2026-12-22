/**
 * File access limited to a set of directories, for trees that agent commands write to at the same time.
 *
 * Checking a path and then using it leaves a gap in which the path can change. Here every target is held open first,
 * the kernel is asked where it really is, and the operation runs on what is held. Needs Linux's `/proc/self/fd`.
 */

import { constants, existsSync } from 'node:fs'
import type { Dirent } from 'node:fs'
import * as fsp from 'node:fs/promises'
import { basename, dirname, join, relative, resolve } from 'node:path'
import { isUnder } from '~/core/file-store/containment.js'
import type { ConfineOptions, FileHandle, FileSystem } from '~/platform/fs.js'

export const canConfine = process.platform === 'linux' && existsSync('/proc/self/fd')

/** Holds an entry without reading, writing or creating it. Not exported by `node:fs`. */
const O_PATH = 0o10000000

/** How the kernel names an entry that was removed while held. */
const REMOVED_SUFFIX = ' (deleted)'

const MAX_CREATE_ATTEMPTS = 5

class PathNotAllowedError extends Error {
	readonly code = 'EACCES'
	constructor(path: string) {
		super(`EACCES: path is outside the allowed directories: ${path}`)
		this.name = 'PathNotAllowedError'
	}
}

class InvalidCopyError extends Error {
	readonly code = 'EINVAL'
	constructor(source: string, dest: string) {
		super(`EINVAL: cannot copy ${source} to itself or into itself: ${dest}`)
		this.name = 'InvalidCopyError'
	}
}

class NotARegularFileError extends Error {
	readonly code = 'EINVAL'
	constructor(path: string) {
		super(`EINVAL: not a regular file: ${path}`)
		this.name = 'NotARegularFileError'
	}
}

function hasCode(error: unknown, ...codes: string[]): boolean {
	return error instanceof Error && 'code' in error && typeof error.code === 'string' && codes.includes(error.code)
}

/** A held entry, or `name` in a held directory, as a path that nothing outside this process can redirect. */
function heldPath(handle: FileHandle, name?: string): string {
	return name === undefined ? `/proc/self/fd/${handle.fd}` : `/proc/self/fd/${handle.fd}/${name}`
}

export function confineFileSystem(rootPaths: readonly string[], options: ConfineOptions = {}): FileSystem {
	const absoluteRoots = [...new Set(rootPaths.map((root) => resolve(root)))]
	// A root inside another one can be replaced like anything else in there, so only the outermost are trusted.
	const roots = absoluteRoots.filter((root) => !absoluteRoots.some((other) => other !== root && isUnder(other, root)))
	const isRoot = (path: string): boolean => roots.includes(resolve(path))

	async function isReserved(real: string): Promise<boolean> {
		for (const path of options.reserved ?? []) {
			const parent = await fsp.realpath(dirname(path)).catch(() => null)
			if (parent !== null && isUnder(join(parent, basename(path)), real)) return true
		}
		return false
	}

	async function assertAllowed(handle: FileHandle, path: string): Promise<void> {
		const real = await fsp.readlink(heldPath(handle))
		if (await isReserved(real)) throw new PathNotAllowedError(path)
		for (const root of roots) {
			const realRoot = await fsp.realpath(root).catch(() => null)
			if (realRoot === null) continue
			if (options.links !== 'refuse') {
				if (isUnder(realRoot, real)) return
				continue
			}
			if (!isUnder(root, path)) continue
			const expected = join(realRoot, relative(root, path))
			if (real === expected || real === expected + REMOVED_SUFFIX) return
		}
		throw new PathNotAllowedError(path)
	}

	/** Runs `use` with the entry at `path` held, once it is known to be allowed. */
	async function withHeld<T>(path: string, flags: number, use: (handle: FileHandle) => Promise<T>): Promise<T> {
		const absolute = resolve(path)
		const handle = await fsp.open(absolute, O_PATH | flags)
		try {
			await assertAllowed(handle, absolute)
			return await use(handle)
		} finally {
			await handle.close()
		}
	}

	/** For operations on the entry itself, a link included: its directory is held, the entry only named in it. */
	function withEntry<T>(path: string, use: (entry: string) => Promise<T>): Promise<T> {
		const absolute = resolve(path)
		return withHeld(dirname(absolute), constants.O_DIRECTORY, async (parent) => {
			const name = basename(absolute)
			if (await isReserved(join(await fsp.readlink(heldPath(parent)), name))) throw new PathNotAllowedError(path)
			return use(heldPath(parent, name))
		})
	}

	/** Only a regular file: opening a pipe or a device could block or act on it. */
	function openExisting(path: string, flags: string | number): Promise<FileHandle> {
		return withHeld(path, 0, async (held) => {
			if (!(await held.stat()).isFile()) throw new NotARegularFileError(path)
			return fsp.open(heldPath(held), flags)
		})
	}

	async function openForWriting(path: string, how: number, mode?: number): Promise<FileHandle> {
		for (let attempt = 0; attempt < MAX_CREATE_ATTEMPTS; attempt++) {
			try {
				return await openExisting(path, constants.O_WRONLY | how)
			} catch (error) {
				if (!hasCode(error, 'ENOENT')) throw error
			}
			try {
				// O_EXCL never creates through a link, so a link without a target ends as EEXIST.
				return await withEntry(path, (entry) => fsp.open(entry, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | how, mode))
			} catch (error) {
				if (!hasCode(error, 'EEXIST')) throw error
			}
		}
		throw new PathNotAllowedError(path)
	}

	async function withFile<T>(opening: Promise<FileHandle>, use: (handle: FileHandle) => Promise<T>): Promise<T> {
		const handle = await opening
		try {
			return await use(handle)
		} finally {
			await handle.close()
		}
	}

	function readFile(path: string): Promise<Buffer>
	function readFile(path: string, encoding: 'utf-8' | 'utf8'): Promise<string>
	function readFile(path: string, encoding?: 'utf-8' | 'utf8'): Promise<Buffer | string> {
		return withFile<Buffer | string>(openExisting(path, 'r'), (file) => encoding ? file.readFile(encoding) : file.readFile())
	}

	function readdir(path: string): Promise<string[]>
	function readdir(path: string, options: { withFileTypes: true }): Promise<Dirent[]>
	function readdir(path: string, options?: { withFileTypes: true }): Promise<string[] | Dirent[]> {
		return withHeld<string[] | Dirent[]>(path, constants.O_DIRECTORY, async (dir) => {
			if (!options) return fsp.readdir(heldPath(dir))
			const entries = await fsp.readdir(heldPath(dir), { withFileTypes: true })
			for (const entry of entries) entry.parentPath = path
			return entries
		})
	}

	const assertDirectory = (path: string): Promise<void> => withHeld(path, constants.O_DIRECTORY, async () => {})

	async function makeDirectories(path: string, mode?: number): Promise<void> {
		if (isRoot(path)) {
			await fsp.mkdir(path, { recursive: true, mode })
			return
		}
		try {
			return await assertDirectory(path)
		} catch (error) {
			if (!hasCode(error, 'ENOENT')) throw error
		}
		await makeDirectories(dirname(path), mode)
		try {
			await withEntry(path, (entry) => fsp.mkdir(entry, { mode }))
		} catch (error) {
			if (!hasCode(error, 'EEXIST')) throw error
			await assertDirectory(path)
		}
	}

	async function remove(path: string): Promise<void> {
		if (isRoot(path)) throw new PathNotAllowedError(path)
		if (!(await fs.lstat(path)).isDirectory()) return fs.unlink(path)
		for (const name of await readdir(path)) await remove(join(path, name))
		await withEntry(path, (entry) => fsp.rmdir(entry))
	}

	/** Whether `dest`, or the nearest part of its path that exists, is `source` or lies in it, through links too. */
	async function leadsInto(source: string, dest: string): Promise<boolean> {
		if (isUnder(source, dest)) return true
		if (!(await fs.lstat(source)).isDirectory()) return false
		// Looked up outside the roots too: a root need not exist yet, and the answer can only refuse the copy.
		let existing = dest
		let real: string | undefined
		while ((real = await fsp.realpath(existing).catch(() => undefined)) === undefined) existing = dirname(existing)
		return isUnder(await fs.realpath(source), real)
	}

	async function copy(source: string, dest: string, options: { recursive?: boolean; force?: boolean }): Promise<void> {
		const stats = await fs.lstat(source)
		const existing = await fs.lstat(dest).catch((error: unknown) => {
			if (hasCode(error, 'ENOENT')) return null
			throw error
		})
		if (existing !== null && existing.ino === stats.ino && existing.dev === stats.dev) throw new InvalidCopyError(source, dest)
		if (stats.isDirectory()) {
			if (!options.recursive) throw new NotARegularFileError(source)
			await makeDirectories(dest)
			for (const name of await readdir(source)) await copy(join(source, name), join(dest, name), options)
			// Last, because the mode may not allow adding entries.
			if (existing === null) await withHeld(dest, constants.O_DIRECTORY, (dir) => fsp.chmod(heldPath(dir), stats.mode & 0o777))
			return
		}
		if (options.force === false && existing !== null) return
		// Replaces the entry, so a read-only file is overwritten and a link is not written through.
		await fs.rm(dest, { force: true })
		if (stats.isSymbolicLink()) {
			const target = await withEntry(source, (entry) => fsp.readlink(entry))
			await withEntry(dest, (entry) => fsp.symlink(target, entry))
			return
		}
		await withFile(openExisting(source, 'r'), (from) =>
			withFile(openForWriting(dest, 0, 0o600), async (to) => {
				await fsp.copyFile(heldPath(from), heldPath(to))
				await to.chmod((await from.stat()).mode & 0o777)
			}))
	}

	const fs: FileSystem = {
		readFile,
		writeFile: (path, data, options) => withFile(openForWriting(path, constants.O_TRUNC, options?.mode), (file) => file.writeFile(data)),
		appendFile: (path, data) => withFile(openForWriting(path, constants.O_APPEND), (file) => file.appendFile(data)),
		rename: (source, dest) => withEntry(source, (from) => withEntry(dest, (to) => fsp.rename(from, to))),

		mkdir: async (path, options) => {
			const absolute = resolve(path)
			const mode = options?.mode
			if (options?.recursive) await makeDirectories(absolute, mode)
			else if (isRoot(absolute)) await fsp.mkdir(absolute, { mode })
			else await withEntry(absolute, (entry) => fsp.mkdir(entry, { mode }))
		},
		readdir,

		stat: (path) => withHeld(path, 0, (held) => held.stat()),
		lstat: (path) => isRoot(path) ? fsp.lstat(path) : withEntry(path, (entry) => fsp.lstat(entry)),
		access: (path, mode) => withHeld(path, 0, (held) => fsp.access(heldPath(held), mode)),
		exists: async (path) => {
			try {
				await withHeld(path, 0, async () => {})
				return true
			} catch (error) {
				if (hasCode(error, 'ENOENT', 'ENOTDIR')) return false
				throw error
			}
		},

		unlink: (path) => withEntry(path, (entry) => fsp.unlink(entry)),
		rm: async (path, options) => {
			try {
				if (options?.recursive) await remove(resolve(path))
				// Not `fsp.rm`: Node's works by path in several steps, and the entry can change between them.
				else await withEntry(path, (entry) => fsp.unlink(entry))
			} catch (error) {
				if (!options?.force || !hasCode(error, 'ENOENT')) throw error
			}
		},
		cp: async (source, dest, options) => {
			if (await leadsInto(resolve(source), resolve(dest))) throw new InvalidCopyError(source, dest)
			await copy(resolve(source), resolve(dest), options ?? {})
		},

		open: (path, flags) => openExisting(path, flags ?? 'r'),
		realpath: (path) => withHeld(path, 0, (held) => fsp.readlink(heldPath(held))),
	}
	return fs
}
