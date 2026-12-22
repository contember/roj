/**
 * What the commands of a sandboxed session reach, decided before the first of them runs.
 *
 * A sandbox is built from paths on the host each time a command starts. So none of those paths may lead through
 * a place that a command can change. For every session this host process has loaded:
 *
 * 1. nothing that is mounted, and no place it is mounted at, lies inside a directory that commands of any session
 *    can write to; being the same directory is fine, because its parent is out of reach;
 * 2. nothing that is mounted is reached through a link, which also covers what a session left behind earlier.
 *
 * {@link SandboxRegistry} is the only place that checks this. A command mounts only what passed.
 */

import { createHash } from 'node:crypto'
import { basename, isAbsolute, join, relative, resolve } from 'node:path'
import { EVENTS_DIR, SESSION_LOG_FILE } from '~/core/events/session-record.js'
import { canonicalize } from '~/core/file-store/containment.js'
import type { FileSystem } from '~/platform/fs.js'
import type { ShellGrant, ShellMask } from '~/platform/shell.js'
import type { ExtraBind } from '~/plugins/shell/plugin.js'

/** Where the shell tool presents the session and the workspace; every other command keeps the host's paths. */
export const VIRTUAL_SESSION = '/home/user/session'
export const VIRTUAL_WORKSPACE = '/home/user/workspace'

/** Under the host's home: package caches and `/tmp` of sandboxed sessions, one directory per session. */
const SCRATCH_DIR = '.roj-workspace'

/** What outlives a command in the sandbox's home, so that an install does not start from nothing or fill memory. */
const PERSISTENT_CACHES = ['.cache', '.bun', '.npm']

export class SandboxLayoutError extends Error {
	override readonly name = 'SandboxLayoutError'
}

interface Mount {
	/** What an error calls it. */
	label: string
	source: string
	mode: 'rw' | 'ro'
	/** Where commands find it. */
	places: readonly string[]
}

export interface SessionSandboxOptions {
	sessionId: string
	sessionDir: string
	workspaceDir?: string
	/** Host paths every command of the session reaches. */
	binds?: readonly ExtraBind[]
	/** The host's data directory, of which commands see only what is mounted. */
	dataDir?: string
	/** Set when the host keeps the event log or the session log as files in the session directory. */
	recordInFiles: boolean
}

/** The sandboxes of the sessions this host process has loaded. */
export class SandboxRegistry {
	private readonly sandboxes = new Set<SessionSandbox>()

	constructor(private readonly fs: FileSystem) {}

	/** Throws {@link SandboxLayoutError} when the session's directories cannot be kept apart from what commands write to. */
	async open(options: SessionSandboxOptions): Promise<SessionSandbox> {
		const home = await hostHome(this.fs)
		const sandbox = new SessionSandbox(this, this.fs, options, home, await hiddenDirectories(options.dataDir, home, this.fs))
		this.sandboxes.add(sandbox)
		try {
			const { sessionDir, workspaceDir } = options
			await this.admit(sandbox, [
				{ label: 'the session directory', source: resolve(sessionDir), mode: 'rw', places: [resolve(sessionDir), VIRTUAL_SESSION] },
				...(workspaceDir ? [{ label: 'the workspace', source: resolve(workspaceDir), mode: 'rw' as const, places: [resolve(workspaceDir), VIRTUAL_WORKSPACE] }] : []),
				...sandbox.scratch.map(({ source }) => ({ label: "the sandbox's cache directory", source, mode: 'rw' as const, places: [] })),
				...(options.binds ?? []).map(bindMount),
			])
		} catch (error) {
			this.sandboxes.delete(sandbox)
			throw error
		}
		return sandbox
	}

	/** Registers the mounts before it looks for links, so that a session loaded meanwhile is checked against them. */
	async admit(sandbox: SessionSandbox, mounts: readonly Mount[]): Promise<void> {
		const added = mounts.filter(mount => !sandbox.mounts.some(existing => isSameMount(existing, mount)))
		if (added.length === 0) return
		sandbox.mounts = [...sandbox.mounts, ...added]
		try {
			for (const other of this.sandboxes) {
				const conflict = findConflict(sandbox, other) ?? findConflict(other, sandbox)
				if (conflict) throw new SandboxLayoutError(conflict)
			}
			for (const mount of added) {
				const target = await canonicalize(this.fs, mount.source)
				if (target === mount.source) continue
				throw new SandboxLayoutError(
					`Cannot sandbox the session: ${mount.label} ${mount.source} is reached through a link${target === null ? ' that leads nowhere' : `. Configure its real path, ${target}`}.`,
				)
			}
		} catch (error) {
			sandbox.mounts = sandbox.mounts.filter(mount => !added.includes(mount))
			throw error
		}
	}

	release(sandbox: SessionSandbox): void {
		this.sandboxes.delete(sandbox)
	}
}

export class SessionSandbox {
	/** Everything the registry let in; replaced as a whole. */
	mounts: readonly Mount[] = []
	readonly sessionId: string
	/** Persistent directories for `/tmp` and the package caches of commands that keep the host's paths. */
	readonly scratch: readonly { path: string; source: string }[]
	private readonly sessionDir: string
	private readonly workspaceDir: string | undefined
	private readonly binds: readonly ExtraBind[]
	private readonly scratchRoot: string | undefined

	constructor(
		private readonly registry: SandboxRegistry,
		private readonly fs: FileSystem,
		private readonly options: SessionSandboxOptions,
		/** The home that commands inherit, by its real path; absent when the host has none. */
		readonly home: string | undefined,
		/** Host directories that commands find empty, apart from what is mounted there. */
		readonly hidden: readonly string[],
	) {
		this.sessionId = options.sessionId
		this.sessionDir = resolve(options.sessionDir)
		this.workspaceDir = options.workspaceDir && resolve(options.workspaceDir)
		this.binds = options.binds ?? []
		this.scratchRoot = home && scratchRoot(home, this.sessionDir)
		this.scratch = home && this.scratchRoot
			? [
				{ path: '/tmp', source: join(this.scratchRoot, 'tmp') },
				...PERSISTENT_CACHES.map(name => ({ path: join(home, name), source: join(scratchRoot(home, this.sessionDir), name) })),
			]
			: []
	}

	/** Lets a command of this session use further host paths, under the same check. */
	async admit(binds: readonly ExtraBind[]): Promise<void> {
		await this.registry.admit(this, binds.map(bindMount))
	}

	/** Lets commands write to a directory; one inside a place they can already write to needs no mount of its own. */
	async admitWritable(path: string): Promise<void> {
		if (!this.coversWriting(path)) await this.admit([{ path, mode: 'rw' }])
	}

	/** Mounts for a command that keeps the host's paths. */
	hostGrants(writable: readonly string[] = []): ShellGrant[] {
		return this.grants(this.sessionDir, this.workspaceDir, [
			...this.binds,
			...writable.filter(path => !this.coversWriting(path)).map((path): ExtraBind => ({ path, mode: 'rw' })),
		])
	}

	/** Mounts for the shell tool, which presents the session and the workspace under virtual paths. */
	virtualGrants(binds: readonly ExtraBind[]): ShellGrant[] {
		return this.grants(VIRTUAL_SESSION, this.workspaceDir && VIRTUAL_WORKSPACE, binds)
	}

	/** Creates the persistent directories; one that would hold another mount stays on tmpfs, where no link can be waiting. */
	async scratchGrants(others: readonly ShellGrant[]): Promise<ShellGrant[]> {
		const { home } = this
		if (!home) return []
		const usable = this.scratch.filter(({ path }) => ![home, ...others.map(grant => grant.path)].some(mounted => isWithin(mounted, path)))
		for (const { source } of usable) await this.fs.mkdir(source, { recursive: true })
		return usable.map(grant => ({ ...grant, mode: 'rw' }))
	}

	/** Masks over the host's own record of the session, at every place where `grants` expose it. */
	async masks(grants: readonly ShellGrant[]): Promise<ShellMask[]> {
		if (!this.options.recordInFiles) return []
		const empty = join(this.sessionDir, EVENTS_DIR, 'empty')
		if (!await this.fs.exists(empty)) {
			await this.fs.mkdir(join(this.sessionDir, EVENTS_DIR), { recursive: true })
			await this.fs.writeFile(empty, '')
		}
		const masks: ShellMask[] = []
		for (const grant of grants) {
			const source = grant.source ?? grant.path
			if (!isWithin(this.sessionDir, source)) continue
			const place = join(grant.path, relative(source, this.sessionDir))
			masks.push({ path: join(place, EVENTS_DIR), kind: 'directory' })
			// A sandbox cannot create the place for a mask in a read-only grant, and nothing can write there either.
			if (grant.mode === 'ro' && !await this.fs.exists(join(this.sessionDir, SESSION_LOG_FILE))) continue
			masks.push({ path: join(place, SESSION_LOG_FILE), kind: 'file', source: empty })
		}
		return masks
	}

	/** Deletes what the session's commands kept between runs. */
	async removeScratch(): Promise<void> {
		if (this.scratchRoot) await this.fs.rm(this.scratchRoot, { recursive: true, force: true })
	}

	/** Call once no process of the session is left. */
	close(): void {
		this.registry.release(this)
	}

	/** Every mount has to have passed the registry; from the outside in, so that an outer one never covers an inner one. */
	private grants(session: string, workspace: string | undefined, binds: readonly ExtraBind[]): ShellGrant[] {
		const grants: ShellGrant[] = [{ path: session, source: this.sessionDir, mode: 'rw' }]
		if (workspace && this.workspaceDir) grants.push({ path: workspace, source: this.workspaceDir, mode: 'rw' })
		for (const bind of binds) {
			const mount = bindMount(bind)
			if (!this.mounts.some(admitted => isSameMount(admitted, mount))) {
				throw new SandboxLayoutError(`Cannot sandbox the command: ${mount.source} was not admitted to the session's sandbox.`)
			}
			grants.push({ path: resolve(bind.destPath ?? bind.path), source: mount.source, mode: mount.mode })
		}
		return grants.sort((a, b) => depth(a.path) - depth(b.path))
	}

	private coversWriting(path: string): boolean {
		return [this.sessionDir, this.workspaceDir, ...this.binds.filter(bind => bind.mode === 'rw' && !bind.destPath).map(bind => resolve(bind.path))]
			.some(directory => directory !== undefined && isWithin(resolve(path), directory))
	}
}

function bindMount(bind: ExtraBind): Mount {
	return { label: 'the bind', source: resolve(bind.path), mode: bind.mode, places: [resolve(bind.destPath ?? bind.path)] }
}

function isSameMount(a: Mount, b: Mount): boolean {
	return a.source === b.source && a.mode === b.mode && b.places.every(place => a.places.includes(place)) && a.places.length === b.places.length
}

/** Says what of `mounted` lies inside a directory that commands of `writer` can write to. */
function findConflict(mounted: SessionSandbox, writer: SessionSandbox): string | undefined {
	const owner = mounted === writer ? 'its commands' : `commands of session ${writer.sessionId}`
	for (const mount of mounted.mounts) {
		for (const directory of writer.mounts) {
			if (directory.mode !== 'rw') continue
			if (isInside(mount.source, directory.source)) {
				return `Cannot sandbox session ${mounted.sessionId}: ${mount.label} ${mount.source} lies inside ${directory.label} ${directory.source}, which ${owner} can write to. Move one of them, so that neither contains the other.`
			}
			for (const place of mount.places) {
				const onHost = hostPathOf(place, mounted.mounts)
				if (onHost !== undefined && isInside(onHost, directory.source)) {
					return `Cannot sandbox session ${mounted.sessionId}: ${mount.label} ${mount.source} is mounted at ${place}, inside ${directory.label} ${directory.source}, which ${owner} can write to. Mount it somewhere else.`
				}
			}
		}
	}
	return undefined
}

/** Where on the host a path in the sandbox is, when it lies inside another mount. */
function hostPathOf(place: string, mounts: readonly Mount[]): string | undefined {
	const [innermost] = mounts
		.flatMap(mount => mount.places.map(path => ({ path, source: mount.source })))
		.filter(outer => isInside(place, outer.path))
		.sort((a, b) => depth(b.path) - depth(a.path))
	return innermost && join(innermost.source, relative(innermost.path, place))
}

/** The home that commands inherit; a container user may have none, or `/`. */
async function hostHome(fs: FileSystem): Promise<string | undefined> {
	const home = process.env.HOME
	return home && isAbsolute(home) && resolve(home) !== '/' ? await existing(home, fs) : undefined
}

/** The data directory and every home of the host: the inherited one and the account's, which `HOME` can differ from. */
async function hiddenDirectories(dataDir: string | undefined, home: string | undefined, fs: FileSystem): Promise<string[]> {
	const directories = [dataDir && resolve(dataDir), home, await accountHome(fs)]
	return [...new Set(directories.flatMap(path => path && path !== '/' ? [path] : []))]
		.sort((a, b) => depth(a) - depth(b))
}

async function accountHome(fs: FileSystem): Promise<string | undefined> {
	const uid = String(process.getuid?.())
	const accounts = await fs.readFile('/etc/passwd', 'utf-8').catch(() => '')
	const home = accounts.split('\n').map(line => line.split(':')).find(fields => fields[2] === uid)?.[5]
	return home && isAbsolute(home) ? await existing(home, fs) : undefined
}

async function existing(path: string, fs: FileSystem): Promise<string | undefined> {
	return await fs.realpath(path).catch(() => undefined)
}

function scratchRoot(home: string, sessionDir: string): string {
	// Two data directories may hold a session of the same name.
	const id = createHash('sha256').update(sessionDir).digest('hex').slice(0, 16)
	return join(home, SCRATCH_DIR, `${basename(sessionDir)}-${id}`)
}

/** Strictly inside: a directory is not inside itself. */
function isInside(path: string, parent: string): boolean {
	return path !== parent && isWithin(path, parent)
}

function isWithin(path: string, parent: string): boolean {
	const rest = relative(parent, path)
	return rest === '' || (rest !== '..' && !rest.startsWith('../') && !isAbsolute(rest))
}

function depth(path: string): number {
	return path.split('/').filter(Boolean).length
}
