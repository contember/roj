/**
 * Runs a host command over the workspace the way a sandboxed session runs its shell: the workspace holds
 * code and configuration the agent wrote, so whatever interprets it must not reach the host process.
 *
 * Unlike the shell tool, paths keep their host names: presets and worktrees refer to them.
 */

import { createHash } from 'node:crypto'
import { basename, dirname, isAbsolute, join, relative } from 'node:path'
import type { SessionEnvironment } from '~/core/sessions/session-environment.js'
import { inheritHostEnv } from '~/lib/utils/host-env.js'
import type { FileSystem } from '~/platform/fs.js'
import type { ShellGrant } from '~/platform/shell.js'
import { buildBwrapCommandArgs, bwrapInvocation, EMPTIED_DIRECTORIES } from './bwrap.js'
import { sessionRecordMasks } from './session-masks.js'

/** Under the host's home: package caches and `/tmp` of sandboxed sessions, one directory per session. */
const SCRATCH_DIR = '.roj-workspace'

/** What outlives a command in the sandbox's home, so that an install does not start from nothing or fill memory. */
const PERSISTENT_CACHES = ['.cache', '.bun', '.npm']

export interface WorkspaceCommand {
	file: string
	args: readonly string[]
	cwd?: string
	/** Variables on top of the inherited basics. */
	env?: Record<string, string>
	/** Directories outside the session and workspace the command writes to. */
	writable?: readonly string[]
	network: boolean
	/** Set for a long-running command that is stopped by a signal to its process group. */
	longRunning?: boolean
}

export interface PreparedCommand {
	file: string
	args: string[]
	env: Record<string, string>
	/** Whether the command runs in a sandbox, whose processes all end with a SIGKILL to the process group. */
	confined: boolean
}

export async function prepareWorkspaceCommand(
	command: WorkspaceCommand,
	environment: SessionEnvironment,
	fs: FileSystem,
): Promise<PreparedCommand> {
	if (!environment.sandboxed) {
		return { file: command.file, args: [...command.args], env: { ...inheritHostEnv(['TMPDIR']), ...command.env }, confined: false }
	}

	const requested: ShellGrant[] = [{ path: environment.sessionDir, mode: 'rw' }]
	if (environment.workspaceDir) requested.push({ path: environment.workspaceDir, mode: 'rw' })
	for (const path of command.writable ?? []) requested.push({ path, mode: 'rw' })
	for (const bind of environment.extraBinds ?? []) {
		requested.push({ path: bind.destPath ?? bind.path, source: bind.path, mode: bind.mode })
	}

	const grants = await arrangeGrants(requested, fs)
	const home = await mountPoint(hostHome(), fs)
	// Only a command that can download has something worth keeping.
	const scratch = command.network && home ? await scratchGrants(environment, home, grants, fs) : []
	const args = buildBwrapCommandArgs({
		argv: [command.file, ...command.args],
		cwd: command.cwd ?? environment.workspaceDir ?? environment.sessionDir,
		hidden: await hostHomes(home, fs),
		grants: [...scratch, ...grants],
		masks: await sessionRecordMasks(environment.sessionDir, grants, fs),
		network: command.network,
		dieWithParent: !command.longRunning,
		newSession: !command.longRunning,
	})
	return { ...bwrapInvocation(args, { ...inheritHostEnv(), ...command.env }), confined: true }
}

/** Removes what the session's commands kept between runs. */
export async function removeWorkspaceScratch(environment: SessionEnvironment, fs: FileSystem): Promise<void> {
	const home = await mountPoint(hostHome(), fs)
	if (environment.sandboxed && home) await fs.rm(scratchRoot(environment, home), { recursive: true, force: true })
}

/** The home the command inherits; a container user may have none, or `/`. */
function hostHome(): string | undefined {
	const home = process.env.HOME
	return home && isAbsolute(home) && home !== '/' ? home : undefined
}

/** Every directory to hide as the host's home: the inherited one and the account's, which `HOME` can differ from. */
async function hostHomes(home: string | undefined, fs: FileSystem): Promise<string[]> {
	const homes = new Set<string>()
	for (const candidate of [hostHome(), await accountHome(fs)]) {
		if (candidate) homes.add(await fs.realpath(candidate).catch(() => candidate))
	}
	if (home) homes.add(home)
	return [...homes].filter(path => path !== '/').sort((a, b) => depth(a) - depth(b))
}

async function accountHome(fs: FileSystem): Promise<string | undefined> {
	const uid = String(process.getuid?.())
	const accounts = await fs.readFile('/etc/passwd', 'utf-8').catch(() => '')
	const home = accounts.split('\n').map(line => line.split(':')).find(fields => fields[2] === uid)?.[5]
	return home && isAbsolute(home) && await fs.exists(home).catch(() => false) ? home : undefined
}

/**
 * Where bwrap can mount something the command knows as `path`. It cannot follow a link on the way, so a linked path
 * is mounted at its target; the host's link still leads there. Under an emptied directory there are no links left.
 */
async function mountPoint<T extends string | undefined>(path: T, fs: FileSystem): Promise<T | string> {
	if (path === undefined || EMPTIED_DIRECTORIES.some(parent => isWithin(path, parent))) return path
	return await fs.realpath(path).catch(() => path)
}

function scratchRoot(environment: SessionEnvironment, home: string): string {
	// Two data directories may hold a session of the same name.
	const id = createHash('sha256').update(environment.sessionDir).digest('hex').slice(0, 16)
	return join(home, SCRATCH_DIR, `${basename(environment.sessionDir)}-${id}`)
}

/**
 * Persistent directories for the caches and `/tmp`. One that would hold another mount point stays on tmpfs:
 * bwrap creates mount points by path, and the command could have left a link there.
 */
async function scratchGrants(environment: SessionEnvironment, home: string, others: readonly ShellGrant[], fs: FileSystem): Promise<ShellGrant[]> {
	const root = scratchRoot(environment, home)
	const grants = [
		{ path: '/tmp', source: join(root, 'tmp') },
		...PERSISTENT_CACHES.map(name => ({ path: join(home, name), source: join(root, name) })),
	].filter(({ path }) => ![home, ...others.map(grant => grant.path)].some(mounted => isWithin(mounted, path)))
	for (const { source } of grants) await fs.mkdir(source, { recursive: true })
	return grants.map(grant => ({ ...grant, mode: 'rw' }))
}

/**
 * Orders grants from the outside in, so an outer one never covers an inner one, and drops a writable path that
 * a writable grant already contains. Any other source inside a writable grant is refused: the command can swap
 * it for a link to anywhere, and no check could rule that out before bwrap follows it.
 */
async function arrangeGrants(requested: readonly ShellGrant[], fs: FileSystem): Promise<ShellGrant[]> {
	const kept: ShellGrant[] = []
	for (const grant of [...requested].sort((a, b) => depth(a.path) - depth(b.path))) {
		const enclosing = kept.filter(outer => isWithin(grant.path, outer.path)).at(-1)
		const contained = enclosing?.mode === 'rw' && isSamePath(enclosing) && grant.mode === 'rw' && isSamePath(grant)
		if (!contained) kept.push(grant)
	}

	const writable = kept.filter(grant => grant.mode === 'rw').map(grant => grant.source ?? grant.path)
	const arranged: ShellGrant[] = []
	for (const grant of kept) {
		const source = grant.source ?? grant.path
		for (const directory of writable) {
			if (await leadsInto(source, directory, fs)) {
				throw new Error(`Refusing to bind ${source} into the sandbox: it lies inside ${directory}, which the command can write to`)
			}
		}
		arranged.push({ path: await mountPoint(grant.path, fs), source, mode: grant.mode })
	}
	return arranged
}

/** Whether the way to `path` passes through `directory`, by name or through a link, without being that directory. */
async function leadsInto(path: string, directory: string, fs: FileSystem): Promise<boolean> {
	if (path === directory) return false
	const target = await fs.realpath(directory).catch(() => directory)
	for (let parent = dirname(path); parent !== dirname(parent); parent = dirname(parent)) {
		if (isWithin(await fs.realpath(parent).catch(() => parent), target)) return true
	}
	return false
}

function isSamePath(grant: ShellGrant): boolean {
	return grant.source === undefined || grant.source === grant.path
}

function isWithin(path: string, parent: string): boolean {
	const rest = relative(parent, path)
	return rest === '' || (rest !== '..' && !rest.startsWith('../') && !isAbsolute(rest))
}

function depth(path: string): number {
	return path.split('/').filter(Boolean).length
}
