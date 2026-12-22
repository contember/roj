/**
 * FileSystem adapter interface.
 *
 * Platform-agnostic subset of `node:fs/promises` operations used across the SDK.
 * Concrete implementations live in runtime-specific packages (e.g. `@roj-ai/sdk/bun-platform`).
 */

import type { Dirent, Stats } from 'node:fs'
import type { FileHandle } from 'node:fs/promises'

export type { Dirent, FileHandle, Stats }

/**
 * Positional-read handle — the subset of `node:fs/promises` FileHandle the SDK uses.
 *
 * Narrower than `FileHandle` so a platform exposing only raw fds can implement it.
 * `FileHandle` satisfies it.
 */
export interface ReadableFileHandle {
	stat(): Promise<Stats>
	read(buffer: Buffer, offset: number, length: number, position: number): Promise<{ bytesRead: number; buffer: Buffer }>
	close(): Promise<void>
}

export interface FileSystem {
	readFile(path: string): Promise<Buffer>
	readFile(path: string, encoding: 'utf-8' | 'utf8'): Promise<string>

	/** `mode` is for a file the write creates, subject to the umask; a platform without permissions ignores it. */
	writeFile(path: string, data: string | Uint8Array, options?: { mode?: number }): Promise<void>
	appendFile(path: string, data: string | Uint8Array): Promise<void>
	/**
	 * FileEventStore requires atomic same-directory rename, including replacement of metadata files.
	 * Without it, an atomic FileStore write falls back to `writeFile`, which must then be atomic to readers.
	 */
	rename?(source: string, dest: string): Promise<void>

	/** `mode` is for the directories it creates; a platform without permissions ignores it. */
	mkdir(path: string, options?: { recursive?: boolean; mode?: number }): Promise<void>
	readdir(path: string): Promise<string[]>
	readdir(path: string, options: { withFileTypes: true }): Promise<Dirent[]>

	stat(path: string): Promise<Stats>
	/**
	 * Like `stat`, but reports the link itself instead of following it. Answers for
	 * a link whose target is gone, where `realpath` rejects.
	 */
	lstat(path: string): Promise<Stats>
	access(path: string, mode?: number): Promise<void>

	unlink(path: string): Promise<void>
	rm(path: string, options?: { recursive?: boolean; force?: boolean }): Promise<void>
	cp(source: string, dest: string, options?: { recursive?: boolean; force?: boolean }): Promise<void>

	open(path: string, flags?: string): Promise<ReadableFileHandle>

	/**
	 * Whether the path exists. False only when it or a parent is missing (`ENOENT`, `ENOTDIR`); rejects with any other
	 * error, so a storage or permission failure is never mistaken for an absent path.
	 */
	exists(path: string): Promise<boolean>

	/** Resolves symlinks and returns the canonical pathname. */
	realpath(path: string): Promise<string>

	/**
	 * Optional. The same files, limited to `roots`: an operation whose real target is elsewhere rejects, also when the
	 * tree changes while it runs. The roots themselves are trusted. For directories that agent commands can write to;
	 * use it through `confineFs`. Absent where those commands cannot redirect a host path. A wrapper that changes other
	 * operations must replace this one too, or its changes are skipped.
	 */
	confine?(roots: readonly string[], options?: ConfineOptions): FileSystem

	/**
	 * Optional. Every entry under `dir`, with the metadata a stat would return.
	 *
	 * Walking with readdir and stat asks the platform one question per entry and
	 * gives it no way to see that they belong together; asking for the subtree does.
	 * Absent on a plain node:fs platform, where the walk is what it would do anyway.
	 *
	 * `exclude` and `excludeHidden` are passed in so the platform can skip a
	 * subtree rather than return it for the caller to discard.
	 */
	walk?(dir: string, options?: WalkOptions): Promise<WalkEntry[]>

	/**
	 * Optional. Every byte of every path, asked for once.
	 *
	 * Reports per path instead of throwing, because a batch that threw on the first
	 * missing file would send the caller back to asking one at a time. Entries come
	 * back in the order they were asked for.
	 */
	readFiles?(paths: readonly string[]): Promise<ReadFilesEntry[]>

	/** Optional. Write a set of files as one operation. */
	writeFiles?(entries: readonly WriteFilesEntry[], options?: WriteFilesOptions): Promise<void>

	/**
	 * Optional. Remove a set of paths as one operation.
	 *
	 * Raises what `rm` raises, for the same reasons. A failure partway through
	 * leaves the paths before it removed.
	 */
	rmFiles?(paths: readonly string[], options?: { recursive?: boolean; force?: boolean }): Promise<void>

	/**
	 * Optional. Run `fn` with reads served from a per-operation cache, where the
	 * platform has one.
	 *
	 * A hint and nothing more: the same calls return the same answers with or
	 * without it. Prefer a verb where one fits — a verb cannot be forgotten the way
	 * a wrapper can.
	 */
	scopeReads?<T>(fn: () => Promise<T>): Promise<T>
}

export interface ConfineOptions {
	/**
	 * What a link below a root means. `inside` (default) follows it while its target stays in a root. `refuse` rejects
	 * it, for files only the host writes: following one could redirect the write to another file in the same root.
	 */
	links?: 'inside' | 'refuse'
	/** Paths in the roots that stay off limits, whatever name or link leads there. */
	reserved?: readonly string[]
}

/** `fs` limited to `roots`, or `fs` itself on a platform that needs no such limit. */
export function confineFs(fs: FileSystem, roots: readonly string[], options?: ConfineOptions): FileSystem {
	return fs.confine?.(roots, options) ?? fs
}

/** One entry under a walked directory. */
export interface WalkEntry {
	/** Absolute path. */
	path: string
	/**
	 * `other` covers what a walk can find but not classify — a FIFO, a socket.
	 * A symlink is reported as one whether or not its target resolves, so a
	 * broken link is still listed rather than silently dropped.
	 */
	type: 'file' | 'directory' | 'symlink' | 'other'
	/**
	 * Bytes as `stat` reports them, so a symlink carries its target's size: the
	 * loop this verb replaces follows the link, and a walk that did not would
	 * disagree with it. 0 for a directory, and for a link whose target is gone.
	 */
	size: number
	mtime: number
}

/** One path's answer from `readFiles`, in the order it was asked for. */
export interface ReadFilesEntry {
	path: string
	/** The bytes, or absent when `error` says why there are none. */
	content?: Buffer
	/** The code `readFile` would have thrown for this path. */
	error?: string
}

export interface WriteFilesEntry {
	path: string
	content: string | Uint8Array
}

export interface WriteFilesOptions {
	/** Create the directories the entries need, as `mkdir -p` would. Off by default. */
	createParents?: boolean
}

export interface WalkOptions {
	/** Levels to descend. 1 is the directory's own children; unlimited when absent. */
	depth?: number
	/** Entries to return at most, in traversal order. */
	limit?: number
	/** Names never returned and, for a directory, never descended into. */
	exclude?: readonly string[]
	/** The same, for every name beginning with a dot. */
	excludeHidden?: boolean
}
