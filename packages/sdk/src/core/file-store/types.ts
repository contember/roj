/**
 * FileStore interface for centralized file operations.
 * All paths are relative to the store's root directory.
 * Used by tools, lib functions, and the LLM provider.
 */

import type { Result } from '~/lib/utils/result.js'

export interface FileStat {
	size: number
	isFile: boolean
	isDirectory: boolean
}

export interface FileEntry {
	name: string
	type: 'file' | 'directory' | 'symlink' | 'other'
	size?: number
}

export interface WriteOptions {
	atomic?: boolean
	/** Permissions of a file the write creates, subject to the umask. Not applied with `atomic`. */
	mode?: number
}

export interface ByteRange {
	offset: number
	length: number
}

export interface ScopeOptions {
	ownRoot?: boolean
}

export interface FileStore {
	/**
	 * Write text or binary content. Auto-creates parent dirs. Returns the agent-visible path.
	 * `atomic` replaces the file in one step, so a concurrent read sees the old content or the new, never part of it.
	 */
	write(path: string, content: string | Buffer, options?: WriteOptions): Promise<Result<{ path: string }, string>>

	/** Read file as UTF-8 text. */
	read(path: string): Promise<Result<string, string>>
	/** Read file as Buffer, or only `range` of it; past the end of the file there are fewer bytes, or none. */
	read(path: string, opts: { type: 'buffer'; range?: ByteRange }): Promise<Result<Buffer, string>>

	/** Check if a file exists. */
	exists(path: string): Promise<Result<boolean, string>>

	/** Get file/directory stats. */
	stat(path: string): Promise<Result<FileEntry, string>>

	/** List entries in a directory with type and size info. */
	list(path: string, options?: { maxDepth?: number; gitIgnore?: boolean }): Promise<Result<FileEntry[], string>>

	/** Remove a file. */
	remove(path: string): Promise<Result<void, string>>

	/**
	 * Resolve an agent-visible path to a real filesystem path, lexically.
	 *
	 * Does not follow symlinks, so it cannot decide containment on its own. Use
	 * it only where the path is never handed to the filesystem — everything that
	 * goes on to read, write or spawn wants `containedPath` instead.
	 */
	realPath(path: string): Result<string, string>

	/**
	 * Resolve to a real filesystem path, refusing one whose real target leaves
	 * the store's roots. What a caller that reaches the filesystem itself, rather
	 * than through this store, should ask for.
	 */
	containedPath(path: string): Promise<Result<string, string>>

	/** Get the agent-visible root paths (virtual when sandboxed, real otherwise) */
	getRoots(): { session: string; workspace?: string }

	/**
	 * A store of the paths under `subPath`. Links in it may lead anywhere this store may touch, or with `ownRoot` only
	 * under `subPath` itself, which nothing but the host may then be able to replace.
	 */
	scoped(subPath: string, options?: ScopeOptions): FileStore

	session: FileStore
	workspace?: FileStore
}
