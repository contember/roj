/**
 * Which host directories the commands of sandboxed sessions mount, decided from the configuration alone.
 *
 * A sandbox is built from paths on the host each time a command starts, so none of those paths may lead through a
 * place that commands can change. Commands write to their session directory, their workspace and the writable binds.
 * So every session directory and workspace is a direct child of a configured directory, or a configured directory
 * itself, and nothing that is mounted lies inside a place that commands of any session can write to.
 */

import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { EVENTS_DIR, SESSION_LOG_FILE } from '~/core/events/session-record.js'
import { canonicalize, isUnder } from '~/core/file-store/containment.js'
import { confineFs, type FileSystem } from '~/platform/fs.js'
import type { ShellGrant, ShellMask } from '~/platform/shell.js'
import type { ExtraBind } from '~/plugins/shell/plugin.js'

/** Where the shell tool presents the session and the workspace; every other command keeps the host's paths. */
export const VIRTUAL_SESSION = '/home/user/session'
export const VIRTUAL_WORKSPACE = '/home/user/workspace'

export const SESSION_ID_PLACEHOLDER = '{sessionId}'

export class SandboxError extends Error {
	override readonly name = 'SandboxError'
}

export interface SandboxedPreset {
	id: string
	/** The preset's own, with its placeholder. */
	workspaceDir?: string
	binds: readonly ExtraBind[]
}

export interface SandboxLayoutOptions {
	/** The host's data directory; commands see only what is mounted of it. */
	dataDir: string
	/** Holds the workspaces that hosts name when they create a session. */
	workspacesDir?: string
	presets: readonly SandboxedPreset[]
}

export interface SessionDirectories {
	sessionDir: string
	workspaceDir?: string
}

export interface SandboxMounts {
	/** Host directories to present empty, before the grants. */
	hidden: string[]
	/** From the outside in, so that an outer one never covers an inner one. */
	grants: ShellGrant[]
	masks: ShellMask[]
}

interface Directory {
	label: string
	path: string
}

export class SandboxLayout {
	private readonly dataDir: string
	private readonly sessionsDir: string
	/** Each holds one workspace per session, directly in it. */
	private readonly workspaceParents: readonly string[]
	/** Workspaces that all sessions of a preset share. */
	private readonly sharedWorkspaces: readonly string[]
	private readonly presets: ReadonlyMap<string, readonly ExtraBind[]>
	private homes: Promise<HostHomes> | undefined

	/** Throws {@link SandboxError} when commands could change what a later command mounts. */
	constructor(private readonly fs: FileSystem, options: SandboxLayoutOptions) {
		this.dataDir = resolve(options.dataDir)
		this.sessionsDir = join(this.dataDir, 'sessions')
		const parents = options.workspacesDir === undefined ? [] : [resolve(options.workspacesDir)]
		const shared: string[] = []
		for (const { id, workspaceDir } of options.presets) {
			if (!workspaceDir) continue
			const path = resolve(workspaceDir)
			if (!path.includes(SESSION_ID_PLACEHOLDER)) shared.push(path)
			else if (dirname(path).includes(SESSION_ID_PLACEHOLDER)) {
				throw new SandboxError(`Cannot sandbox preset '${id}': only the last part of its workspaceDir may contain ${SESSION_ID_PLACEHOLDER}, not ${workspaceDir}.`)
			} else parents.push(dirname(path))
		}
		this.workspaceParents = [...new Set(parents)]
		this.sharedWorkspaces = [...new Set(shared)]
		this.presets = new Map(options.presets.map(({ id, binds }) => [id, binds]))
		this.assertApart([...this.presets.values()].flat())
		const all = [...this.presets.values()].flat()
		for (const binds of this.presets.values()) this.assertPlaces(binds, all)
	}

	/** Undefined for a preset that is not sandboxed. */
	forPreset(id: string): SessionSandbox | undefined {
		const binds = this.presets.get(id)
		return binds && new SessionSandbox(this, this.fs, binds)
	}

	/** Host directories that commands find empty, and the home they inherit. */
	async hostDirectories(): Promise<{ hidden: string[]; home: string | undefined }> {
		this.homes ??= findHomes(this.fs)
		const { inherited, account } = await this.homes
		const hidden = [this.dataDir, inherited, account].flatMap((path) => path === undefined || path === '/' ? [] : [path])
		return { hidden: [...new Set(hidden)].sort((a, b) => depth(a) - depth(b)), home: inherited }
	}

	/** Covers a file that commands must not read. No writable bind may contain the data path, so none reaches it there. */
	async emptyFile(): Promise<string> {
		const path = join(this.dataDir, '.empty')
		if (!(await this.fs.exists(path))) await this.fs.writeFile(path, '')
		return path
	}

	assertSession({ sessionDir, workspaceDir }: SessionDirectories): void {
		if (dirname(resolve(sessionDir)) !== this.sessionsDir) {
			throw new SandboxError(`Cannot sandbox the session: ${sessionDir} is not directly in ${this.sessionsDir}.`)
		}
		if (!workspaceDir) return
		const path = resolve(workspaceDir)
		if (path === resolve(sessionDir) || this.sharedWorkspaces.includes(path)) return
		if (this.workspaceParents.includes(dirname(path)) && dirname(path) !== this.sessionsDir) return
		const known = [...this.workspaceParents.map((parent) => `directly in ${parent}`), ...this.sharedWorkspaces]
		throw new SandboxError(
			`Cannot sandbox the session: its workspace ${workspaceDir} is not where the configuration places workspaces (${known.join(' or ') || 'none is configured'}). Set 'workspacesDir' to the directory that holds the workspaces.`,
		)
	}

	/** Nothing that is mounted may lie inside a place that commands of any session can write to. */
	private assertApart(binds: readonly ExtraBind[]): void {
		const parents: Directory[] = [
			{ label: 'the directory of the sessions', path: this.sessionsDir },
			...this.workspaceParents.map((path) => ({ label: 'the directory of the workspaces', path })),
		]
		const shared = this.sharedWorkspaces.map((path) => ({ label: 'the workspace', path }))
		const writable = [...shared, ...binds.filter((bind) => bind.mode === 'rw').map(bindSource)]
		for (const parent of parents) {
			for (const other of parents) if (isInside(other.path, parent.path)) throw conflict(parent, other)
			for (const other of writable) if (isUnder(other.path, parent.path)) throw conflict(parent, other)
		}
		for (const { path, mode } of binds) {
			if (mode === 'rw' || !isUnder(resolve(path), this.sessionsDir)) continue
			throw new SandboxError(`Cannot sandbox the sessions: the bind ${path} contains ${this.sessionsDir}, so commands could read other sessions there. Bind the directory they need instead.`)
		}
		for (const mounted of [...shared, ...binds.map(bindSource)]) {
			for (const other of [...parents, ...writable]) if (isInside(other.path, mounted.path)) throw conflict(mounted, other)
		}
	}

	/** Mounting creates a missing place, so no place may lie where commands of any preset can write either. */
	private assertPlaces(binds: readonly ExtraBind[], all: readonly ExtraBind[]): void {
		const virtual = [VIRTUAL_SESSION, VIRTUAL_WORKSPACE]
		const parents = [this.sessionsDir, ...this.workspaceParents]
		const writable = [...this.sharedWorkspaces, ...all.filter((bind) => bind.mode === 'rw').map((bind) => resolve(bind.path))]
		for (const bind of binds) {
			const place = bindPlace(bind)
			const refuse = (other: string): never => {
				throw new SandboxError(`Cannot sandbox the sessions: the bind ${bind.path} is mounted at ${place}, which overlaps ${other}. Mount it somewhere else.`)
			}
			for (const other of virtual) if (isUnder(other, place)) refuse(other)
			for (const path of [place, ...shownIn(binds, place)]) for (const other of [...parents, ...writable]) if (isInside(other, path)) refuse(other)
			for (const other of this.sharedWorkspaces) if (other === place && resolve(bind.path) !== other) refuse(other)
			if (bind.mode === 'ro') continue
			for (const other of [...virtual, ...parents]) if (isUnder(place, other)) refuse(other)
			for (const other of [...this.sharedWorkspaces, ...binds.map(bindPlace)]) if (isInside(place, other)) refuse(other)
		}
		// Sessions and workspaces are mounted too, under their own path or a virtual one, also where a bind shows another directory.
		const real = [...this.sharedWorkspaces, ...parents.map((parent) => join(parent, SESSION_ID_PLACEHOLDER))]
		for (const own of [...virtual.map((place) => ({ place, source: undefined })), ...real.map((place) => ({ place, source: place }))]) {
			for (const path of shownIn(binds, own.place)) {
				// Mounted on itself it is there already. A virtual path never is, also where the host has a directory of that name.
				if (path === own.source) continue
				const other = [...parents, ...writable].find((directory) => isInside(directory, path))
				if (other === undefined) continue
				throw new SandboxError(`Cannot sandbox the sessions: a bind shows ${path} where ${own.place} is mounted, and commands can write to ${other}. Mount the bind somewhere else.`)
			}
		}
	}
}

/** What the commands of one session reach. */
export class SessionSandbox {
	constructor(
		private readonly layout: SandboxLayout,
		private readonly fs: FileSystem,
		/** Host paths every command of the session reaches. */
		private readonly binds: readonly ExtraBind[],
	) {}

	/** Refuses a session whose directories are not where the configuration places them, or are reached through a link. */
	async assertUsable(directories: SessionDirectories): Promise<void> {
		this.layout.assertSession(directories)
		await this.assertReal([directories.sessionDir, directories.workspaceDir])
	}

	/** Host directories that commands find empty, apart from what is mounted in them. */
	async hidden(): Promise<readonly string[]> {
		return (await this.layout.hostDirectories()).hidden
	}

	/** Mounts for a command that keeps the host's paths. */
	async hostMounts(directories: SessionDirectories): Promise<SandboxMounts & { home: string | undefined }> {
		const { sessionDir, workspaceDir } = directories
		const { home } = await this.layout.hostDirectories()
		return { ...await this.mounts(directories, { session: resolve(sessionDir), workspace: workspaceDir && resolve(workspaceDir) }, this.binds), home }
	}

	/** Mounts for the shell tool, which presents the session and the workspace under virtual paths. */
	async virtualMounts(directories: SessionDirectories, binds: readonly ExtraBind[]): Promise<SandboxMounts> {
		const unknown = binds.find((bind) => !this.binds.some((known) => isSameBind(known, bind)))
		// The layout was checked for the configured ones, against every other preset.
		if (unknown) throw new SandboxError(`Cannot sandbox the command: the bind ${unknown.path} is not in the configuration of the preset. Add it to the extraBinds of its shell plugin.`)
		return await this.mounts(directories, { session: VIRTUAL_SESSION, workspace: VIRTUAL_WORKSPACE }, binds)
	}

	/** Whether commands that keep the host's paths can write to `path`. */
	coversWriting({ sessionDir, workspaceDir }: SessionDirectories, path: string): boolean {
		const writable = [sessionDir, workspaceDir, ...this.binds.filter((bind) => bind.mode === 'rw' && bindPlace(bind) === resolve(bind.path)).map((bind) => bind.path)]
		return writable.some((directory) => directory !== undefined && isUnder(resolve(directory), resolve(path)))
	}

	private async mounts(
		directories: SessionDirectories,
		places: { session: string; workspace?: string },
		binds: readonly ExtraBind[],
	): Promise<SandboxMounts> {
		const { sessionDir, workspaceDir } = directories
		this.layout.assertSession(directories)
		const grants: ShellGrant[] = [{ path: places.session, source: resolve(sessionDir), mode: 'rw' }]
		if (workspaceDir && places.workspace) grants.push({ path: places.workspace, source: resolve(workspaceDir), mode: 'rw' })
		for (const bind of binds) grants.push({ path: bindPlace(bind), source: resolve(bind.path), mode: bind.mode })
		const { hidden } = await this.layout.hostDirectories()
		const masks = await this.recordMasks(grants, resolve(sessionDir))
		// Last: the layout holds against sandboxed commands, this also against whatever else writes on the host.
		await this.assertReal(grants.map((grant) => grant.source))
		return { hidden, grants: grants.sort((a, b) => depth(a.path) - depth(b.path)), masks }
	}

	/**
	 * Masks over the host's own record of the session, at every place where a grant exposes it.
	 * No command starts without them, so none can replace what a later mask is mounted on.
	 */
	private async recordMasks(grants: readonly ShellGrant[], sessionDir: string): Promise<ShellMask[]> {
		await this.createRecord(sessionDir)
		const source = await this.layout.emptyFile()
		return grants.flatMap(({ path, source: from = path }): ShellMask[] => {
			if (!isUnder(from, sessionDir)) return []
			const place = join(path, relative(from, sessionDir))
			return [{ path: join(place, EVENTS_DIR), kind: 'directory' }, { path: join(place, SESSION_LOG_FILE), kind: 'file', source }]
		})
	}

	/** The host writes its record when it has something to say, which can be after the first command. */
	private async createRecord(sessionDir: string): Promise<void> {
		const fs = confineFs(this.fs, [sessionDir], { links: 'refuse' })
		const kinds = async () => new Map((await fs.readdir(sessionDir, { withFileTypes: true })).map((entry) => [entry.name, entry]))
		const before = await kinds()
		if (!before.has(EVENTS_DIR)) await fs.mkdir(join(sessionDir, EVENTS_DIR), { recursive: true })
		if (!before.has(SESSION_LOG_FILE)) await fs.appendFile(join(sessionDir, SESSION_LOG_FILE), '')
		const after = await kinds()
		if (!after.get(EVENTS_DIR)?.isDirectory() || !after.get(SESSION_LOG_FILE)?.isFile()) {
			throw new SandboxError(`Cannot sandbox the session: ${EVENTS_DIR} has to be a directory and ${SESSION_LOG_FILE} a file in ${sessionDir}. Something else took their place.`)
		}
	}

	private async assertReal(paths: readonly (string | undefined)[]): Promise<void> {
		for (const path of paths) {
			if (path === undefined) continue
			const expected = resolve(path)
			const target = await canonicalize(this.fs, expected)
			if (target === expected) continue
			throw new SandboxError(
				`Cannot sandbox the session: ${path} is reached through a link${target === null ? ' that leads nowhere' : `. Configure its real path, ${target}`}.`,
			)
		}
	}
}

function bindSource(bind: ExtraBind): Directory {
	return { label: 'the bind', path: resolve(bind.path) }
}

function bindPlace(bind: ExtraBind): string {
	return resolve(bind.destPath ?? bind.path)
}

/** Where the binds around `place` keep it: a mount there is created in their sources. */
function shownIn(binds: readonly ExtraBind[], place: string): string[] {
	return binds.flatMap((outer) => isInside(bindPlace(outer), place) ? [join(resolve(outer.path), relative(bindPlace(outer), place))] : [])
}

function isSameBind(a: ExtraBind, b: ExtraBind): boolean {
	return resolve(a.path) === resolve(b.path) && a.mode === b.mode && bindPlace(a) === bindPlace(b)
}

function conflict(mounted: Directory, writable: Directory): SandboxError {
	const where = mounted.path === writable.path ? 'is also' : 'lies inside'
	return new SandboxError(
		`Cannot sandbox the sessions: ${mounted.label} ${mounted.path} ${where} ${writable.label} ${writable.path}, where their commands can write. Move one of them, so that neither contains the other.`,
	)
}

interface HostHomes {
	/** The home that commands inherit, by its real path; a container user may have none. */
	inherited: string | undefined
	/** The account's, which `HOME` can differ from. */
	account: string | undefined
}

async function findHomes(fs: FileSystem): Promise<HostHomes> {
	const existing = async (path: string | undefined): Promise<string | undefined> =>
		path && isAbsolute(path) && resolve(path) !== '/' ? await fs.realpath(path).catch(() => undefined) : undefined
	const uid = String(process.getuid?.())
	const accounts = await fs.readFile('/etc/passwd', 'utf-8').catch(() => '')
	return {
		inherited: await existing(process.env.HOME),
		account: await existing(accounts.split('\n').map((line) => line.split(':')).find((fields) => fields[2] === uid)?.[5]),
	}
}

/** Strictly inside: a directory is not inside itself. */
function isInside(parent: string, path: string): boolean {
	return path !== parent && isUnder(parent, path)
}

function depth(path: string): number {
	return path.split('/').filter(Boolean).length
}
