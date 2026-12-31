/**
 * SessionFileStore - single FileStore implementation with path resolution.
 *
 * Encapsulates all path resolution logic (sandboxed virtual paths, traversal
 * validation, agent-visible path mapping). Replaces the separate path-resolver
 * functions for FileStore consumers.
 *
 * Every operation resolves the path lexically and then checks that its real
 * target is still inside the area the store may touch — session and workspace
 * together, or whatever root a `scoped()` sub-store was carved out of. Links
 * are not banned: one whose target lands back inside stays usable.
 *
 * Three scopes:
 * - 'full': accepts agent-visible paths (/home/user/session/... or real paths)
 * - 'session': paths relative to sessionDir
 * - 'workspace': paths relative to workspaceDir
 */

import { randomUUID } from 'node:crypto'
import { basename, dirname, join, normalize, resolve } from 'node:path'
import { EVENTS_DIR, SESSION_LOG_FILE } from '~/core/events/session-record.js'
import { containmentOf, isUnder } from '~/core/file-store/containment.js'
import type { SessionEnvironment } from '~/core/sessions/session-environment.js'
import type { ByteRange, FileEntry, FileStore, ScopeOptions, WriteOptions } from '~/core/file-store/types.js'
import { confineFs, type FileSystem, type WalkEntry } from '~/platform/fs.js'
import { replaceViaRename } from '~/platform/replace-file.js'
import { readFileRange } from '~/lib/utils/fs-batch.js'
import { Err, Ok } from '~/lib/utils/result.js'
import type { Result } from '~/lib/utils/result.js'

// Virtual roots for sandboxed mode
const VIRTUAL_SESSION = '/home/user/session'
const VIRTUAL_WORKSPACE = '/home/user/workspace'

type FileStoreScope = 'full' | 'session' | 'workspace'

/** A lexically resolved path plus the roots its real target must stay inside. */
interface ResolvedPath {
	absolute: string
	roots: readonly string[]
}

/**
 * What the operation does with the final link, which decides what an
 * unresolvable one means: `follow` leaves it to the operation, `create` refuses
 * it because writing would create the target, `entry` checks the parent instead.
 */
type ContainmentMode = 'follow' | 'create' | 'entry'

export class SessionFileStore implements FileStore {
	/** Holds the roots while an operation runs; the checks before it name the path in their error. */
	private readonly confined: FileSystem

	constructor(
		private readonly sessionDir: string,
		private readonly workspaceDir: string | undefined,
		private readonly sandboxed: boolean,
		private readonly fs: FileSystem,
		private readonly scope: FileStoreScope = 'full',
		/** Set by `scoped()` so a sub-store cannot escape the roots it was carved out of. */
		private readonly containmentRoots?: readonly string[],
		/** The host's record of the session, which no store may touch. */
		private readonly reserved: readonly string[] = [EVENTS_DIR, SESSION_LOG_FILE].map((name) => join(resolve(sessionDir), name)),
	) {
		this.confined = confineFs(fs, this.allowedRoots(), { reserved })
	}

	/** Create a session-scoped FileStore (relative paths → sessionDir) */
	get session(): SessionFileStore {
		return new SessionFileStore(this.sessionDir, this.workspaceDir, this.sandboxed, this.fs, 'session', this.containmentRoots, this.reserved)
	}

	/** Create a workspace-scoped FileStore (relative paths → workspaceDir), or undefined if no workspace */
	get workspace(): SessionFileStore | undefined {
		if (!this.workspaceDir) return undefined
		return new SessionFileStore(this.sessionDir, this.workspaceDir, this.sandboxed, this.fs, 'workspace', this.containmentRoots, this.reserved)
	}

	async write(path: string, content: string | Buffer, options?: WriteOptions): Promise<Result<{ path: string }, string>> {
		const resolved = await this.resolveContained(path, 'create')
		if (!resolved.ok) return resolved
		if (options?.atomic === true) {
			// The rename replaces the entry rather than writing through a link at it, so its directory must be inside too.
			const parent = await this.resolveContained(path, 'entry')
			if (!parent.ok) return parent
		}

		try {
			await this.confined.mkdir(dirname(resolved.value), { recursive: true })
			if (options?.atomic === true) await this.replaceFile(resolved.value, content)
			else await this.confined.writeFile(resolved.value, content, { mode: options?.mode })
		} catch {
			return Err(`Failed to write: ${path}`)
		}

		return Ok({ path: toAgentPath(resolved.value, { sandboxed: this.sandboxed, sessionDir: this.sessionDir, workspaceDir: this.workspaceDir }) })
	}

	/** Writes beside the file and renames over it, so a reader never sees a partial write. */
	private async replaceFile(absolute: string, content: string | Buffer): Promise<void> {
		const rename = this.confined.rename
		// A platform without rename must have a writeFile no reader can interleave with (`FileSystem.rename`).
		if (rename === undefined) {
			await this.confined.writeFile(absolute, content)
			return
		}
		const pending = join(dirname(absolute), `.${basename(absolute)}.pending-${randomUUID()}`)
		await replaceViaRename(this.confined, rename.bind(this.confined), pending, absolute, content)
	}

	async read(path: string): Promise<Result<string, string>>
	async read(path: string, opts: { type: 'buffer'; range?: ByteRange }): Promise<Result<Buffer, string>>
	async read(path: string, opts?: { type: 'buffer'; range?: ByteRange }): Promise<Result<string | Buffer, string>> {
		const resolved = await this.resolveContained(path, 'follow')
		if (!resolved.ok) return resolved

		try {
			if (opts?.range !== undefined) {
				return Ok(await readFileRange(this.confined, resolved.value, opts.range.offset, opts.range.length))
			}
			if (opts?.type === 'buffer') {
				return Ok(await this.confined.readFile(resolved.value))
			}
			return Ok(await this.confined.readFile(resolved.value, 'utf-8'))
		} catch {
			return Err(`File not found: ${path}`)
		}
	}

	async exists(path: string): Promise<Result<boolean, string>> {
		const resolved = await this.resolveContained(path, 'follow')
		if (!resolved.ok) return resolved

		try {
			return Ok(await this.confined.exists(resolved.value))
		} catch {
			return Err(`Failed to check: ${path}`)
		}
	}

	async stat(path: string): Promise<Result<FileEntry, string>> {
		const resolved = await this.resolveContained(path, 'follow')
		if (!resolved.ok) return resolved

		try {
			// `stat` follows links on purpose — a link to a file inside the root is a file here.
			const s = await this.confined.stat(resolved.value)
			return Ok({
				size: s.size,
				type: s.isFile() ? 'file' : s.isDirectory() ? 'directory' : 'other',
				name: resolved.value.split('/').pop() || '',
			})
		} catch {
			return Err(`Not found: ${path}`)
		}
	}

	async list(
		path: string,
		options?: { maxDepth?: number; gitIgnore?: boolean },
	): Promise<Result<FileEntry[], string>> {
		const resolved = await this.resolveContained(path, 'follow')
		if (!resolved.ok) return resolved

		const maxDepth = options?.maxDepth ?? 1
		if (maxDepth < 1) return Ok([])

		try {
			// A readdir plus a stat per file is one question asked in pieces. Where
			// the platform takes it whole, ask it whole.
			if (this.confined.walk) {
				const base = resolved.value
				const found = await this.confined.walk(base, { depth: maxDepth })
				return Ok(found.filter((entry) => !this.isReserved(entry.path)).map((entry) => toFileEntry(entry, base)))
			}

			const entries: FileEntry[] = []
			const readAll = (): Promise<void> => this.walkInto(resolved.value, '', maxDepth, entries)
			await (this.confined.scopeReads ? this.confined.scopeReads(readAll) : readAll())
			return Ok(entries)
		} catch {
			return Err(`Directory not found: ${path}`)
		}
	}

	private async walkInto(
		absDir: string,
		relPrefix: string,
		remainingDepth: number,
		out: FileEntry[],
	): Promise<void> {
		const items = await this.confined.readdir(absDir, { withFileTypes: true })
		for (const item of items) {
			if (this.isReserved(join(absDir, item.name))) continue
			const relName = relPrefix ? `${relPrefix}/${item.name}` : item.name
			let type: FileEntry['type']
			let size: number | undefined
			if (item.isFile()) {
				type = 'file'
				const s = await this.confined.stat(join(absDir, item.name))
				size = s.size
			} else if (item.isDirectory()) {
				type = 'directory'
			} else if (item.isSymbolicLink()) {
				type = 'symlink'
			} else {
				type = 'other'
			}
			out.push({ name: relName, type, size })

			if (type === 'directory' && remainingDepth > 1) {
				await this.walkInto(join(absDir, item.name), relName, remainingDepth - 1, out)
			}
		}
	}

	async remove(path: string): Promise<Result<void, string>> {
		const resolved = await this.resolveContained(path, 'entry')
		if (!resolved.ok) return resolved

		try {
			await this.confined.unlink(resolved.value)
			return Ok(undefined)
		} catch {
			return Err(`Failed to remove: ${path}`)
		}
	}

	getRoots(): { session: string; workspace?: string } {
		if (this.sandboxed) {
			return {
				session: VIRTUAL_SESSION,
				workspace: this.workspaceDir ? VIRTUAL_WORKSPACE : undefined,
			}
		}
		return {
			session: this.sessionDir,
			workspace: this.workspaceDir,
		}
	}

	/** Lexical resolution only — despite the name it never follows a symlink. See FileStore.realPath. */
	realPath(path: string): Result<string, string> {
		const resolved = this.resolveScoped(path)
		return resolved.ok ? Ok(resolved.value.absolute) : resolved
	}

	/** See FileStore.containedPath. */
	containedPath(path: string): Promise<Result<string, string>> {
		return this.resolveContained(path, 'create')
	}

	/** Throws on a path it cannot resolve — never hand it unvalidated request data; use `realPath` there. */
	scoped(basePath: string, options?: ScopeOptions): SessionFileStore {
		// Resolve basePath relative to current scope
		const resolved = this.resolveScoped(basePath)
		if (!resolved.ok) {
			throw new Error(`Cannot scope to invalid path: ${basePath}`)
		}
		const { absolute, roots } = resolved.value
		return options?.ownRoot
			? new SessionFileStore(absolute, undefined, false, this.fs, 'session', [absolute])
			: new SessionFileStore(absolute, undefined, false, this.fs, 'session', roots, this.reserved)
	}

	// ============================================================================
	// Path resolution
	// ============================================================================

	/**
	 * Lexical resolution, plus a check that the real target has not left the roots.
	 * `mode` says what the operation does with the final link — see ContainmentMode.
	 */
	private async resolveContained(path: string, mode: ContainmentMode): Promise<Result<string, string>> {
		const resolved = this.resolveScoped(path)
		if (!resolved.ok) return resolved

		const { absolute, roots } = resolved.value
		const subject = mode === 'entry' ? dirname(absolute) : absolute
		switch (await containmentOf(this.fs, roots, subject, this.reserved)) {
			case 'outside':
				return Err(`Path '${path}' resolves outside allowed directories`)
			case 'unresolvable':
				return mode === 'create' ? Err(`Path '${path}' cannot be resolved`) : Ok(absolute)
			case 'inside':
				return Ok(absolute)
		}
	}

	private isReserved(absolute: string): boolean {
		return this.reserved.some((path) => isUnder(path, absolute))
	}

	/** The area this store may touch — both roots where a workspace is configured. */
	private allowedRoots(): readonly string[] {
		if (this.containmentRoots) return this.containmentRoots
		const roots = [resolve(this.sessionDir)]
		if (this.workspaceDir) roots.push(resolve(this.workspaceDir))
		return roots
	}

	private resolveScoped(path: string): Result<ResolvedPath, string> {
		switch (this.scope) {
			case 'full':
				return this.resolveAgentPath(path)
			case 'session':
				return this.resolveRelativePath(path, this.sessionDir)
			case 'workspace':
				if (!this.workspaceDir) return Err('No workspace directory configured')
				return this.resolveRelativePath(path, this.workspaceDir)
		}
	}

	/** Resolve a relative path within a root directory */
	private resolveRelativePath(path: string, rootDir: string): Result<ResolvedPath, string> {
		const normalized = normalize(path)
		if (normalized.startsWith('..') || normalized.startsWith('/')) {
			return Err(`Path traversal not allowed: ${path}`)
		}
		const absolute = resolve(join(rootDir, normalized))
		if (!absolute.startsWith(rootDir)) {
			return Err(`Path traversal not allowed: ${path}`)
		}
		return Ok({ absolute, roots: this.allowedRoots() })
	}

	/** Resolve an agent-visible path to real filesystem path (handles sandboxed virtual paths) */
	private resolveAgentPath(agentPath: string): Result<ResolvedPath, string> {
		if (this.sandboxed) {
			return this.resolveSandboxedPath(agentPath)
		}
		return this.resolveNonSandboxedPath(agentPath)
	}

	private resolveSandboxedPath(agentPath: string): Result<ResolvedPath, string> {
		if (agentPath.startsWith(VIRTUAL_SESSION + '/') || agentPath === VIRTUAL_SESSION) {
			const relative = agentPath.slice(VIRTUAL_SESSION.length)
			const absolutePath = resolve(this.sessionDir, relative.slice(1) || '.')
			return this.validateWithinRoot(absolutePath, this.sessionDir, agentPath)
		}

		if (agentPath.startsWith(VIRTUAL_WORKSPACE + '/') || agentPath === VIRTUAL_WORKSPACE) {
			if (!this.workspaceDir) {
				return Err('No workspace directory is configured for this session. Only session paths are available.')
			}
			const relative = agentPath.slice(VIRTUAL_WORKSPACE.length)
			const absolutePath = resolve(this.workspaceDir, relative.slice(1) || '.')
			return this.validateWithinRoot(absolutePath, this.workspaceDir, agentPath)
		}

		const validPrefixes = this.workspaceDir
			? `${VIRTUAL_SESSION}/ or ${VIRTUAL_WORKSPACE}/`
			: `${VIRTUAL_SESSION}/`

		return Err(`Path must start with ${validPrefixes}. Got: '${agentPath}'`)
	}

	private resolveNonSandboxedPath(agentPath: string): Result<ResolvedPath, string> {
		const absolutePath = resolve(agentPath)
		const normalizedSession = resolve(this.sessionDir)
		const normalizedWorkspace = this.workspaceDir ? resolve(this.workspaceDir) : null

		const isInSession = absolutePath === normalizedSession || absolutePath.startsWith(normalizedSession + '/')
		const isInWorkspace = normalizedWorkspace
			&& (absolutePath === normalizedWorkspace || absolutePath.startsWith(normalizedWorkspace + '/'))

		if (!isInSession && !isInWorkspace) {
			return Err(`Path '${agentPath}' is outside allowed directories`)
		}

		return Ok({ absolute: absolutePath, roots: this.allowedRoots() })
	}

	private validateWithinRoot(absolutePath: string, rootDir: string, originalPath: string): Result<ResolvedPath, string> {
		const normalizedRoot = resolve(rootDir)
		const isWithin = absolutePath === normalizedRoot || absolutePath.startsWith(normalizedRoot + '/')

		if (!isWithin) {
			return Err(`Path '${originalPath}' resolves outside allowed directories`)
		}

		return Ok({ absolute: absolutePath, roots: this.allowedRoots() })
	}
}

/** The path the file tools of the session take for a host path; one outside the session and the workspace stays as it is. */
export function toAgentPath(
	realPath: string,
	{ sandboxed, sessionDir, workspaceDir }: Pick<SessionEnvironment, 'sandboxed' | 'sessionDir' | 'workspaceDir'>,
): string {
	if (!sandboxed) return realPath

	const target = resolve(realPath)
	const normalizedSession = resolve(sessionDir)
	const normalizedWorkspace = workspaceDir ? resolve(workspaceDir) : null

	// Try workspace first (more specific match if workspace is inside session)
	if (normalizedWorkspace) {
		if (target === normalizedWorkspace) return VIRTUAL_WORKSPACE
		if (target.startsWith(normalizedWorkspace + '/')) {
			return VIRTUAL_WORKSPACE + target.slice(normalizedWorkspace.length)
		}
	}

	if (target === normalizedSession) return VIRTUAL_SESSION
	if (target.startsWith(normalizedSession + '/')) {
		return VIRTUAL_SESSION + target.slice(normalizedSession.length)
	}

	// Path is outside known roots - return as-is
	return realPath
}

/** A walked entry as the store reports it: name relative to the listed directory. */
function toFileEntry(entry: WalkEntry, baseDir: string): FileEntry {
	const prefixLength = baseDir.endsWith('/') ? baseDir.length : baseDir.length + 1
	return {
		name: entry.path.slice(prefixLength),
		type: entry.type,
		size: entry.type === 'file' ? entry.size : undefined,
	}
}
