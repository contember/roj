/**
 * Runs a host command over the workspace the way a sandboxed session runs its shell: the workspace holds
 * code and configuration the agent wrote, so whatever interprets it must not reach the host process.
 *
 * Unlike the shell tool, paths keep their host names: presets and worktrees refer to them.
 */

import { basename, isAbsolute, join, relative } from 'node:path'
import type { SessionEnvironment } from '~/core/sessions/session-environment.js'
import { inheritHostEnv } from '~/lib/utils/host-env.js'
import type { FileSystem } from '~/platform/fs.js'
import type { ShellGrant } from '~/platform/shell.js'
import { buildBwrapCommandArgs, bwrapInvocation } from './bwrap.js'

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

	const home = hostHome()
	// Only a command that can download has something worth keeping.
	const scratch = command.network ? await scratchGrants(environment, home, requested, fs) : []
	const args = buildBwrapCommandArgs({
		argv: [command.file, ...command.args],
		cwd: command.cwd ?? environment.workspaceDir ?? environment.sessionDir,
		hidden: home ? [home] : [],
		grants: [...scratch, ...await arrangeGrants(requested, fs)],
		network: command.network,
		dieWithParent: !command.longRunning,
		newSession: !command.longRunning,
	})
	return { ...bwrapInvocation(args, { ...inheritHostEnv(), ...command.env }), confined: true }
}

/** Removes what the session's commands kept between runs. */
export async function removeWorkspaceScratch(environment: SessionEnvironment, fs: FileSystem): Promise<void> {
	const home = hostHome()
	if (environment.sandboxed && home) await fs.rm(scratchRoot(environment, home), { recursive: true, force: true })
}

/** The home the command inherits; a container user may have none, or `/`. */
function hostHome(): string | undefined {
	const home = process.env.HOME
	return home && isAbsolute(home) && home !== '/' ? home : undefined
}

function scratchRoot(environment: SessionEnvironment, home: string): string {
	return join(home, SCRATCH_DIR, basename(environment.sessionDir))
}

/**
 * Persistent directories for the caches and `/tmp`. One that would hold another mount point stays on tmpfs:
 * bwrap creates mount points by path, and the command could have left a link there.
 */
async function scratchGrants(environment: SessionEnvironment, home: string | undefined, requested: readonly ShellGrant[], fs: FileSystem): Promise<ShellGrant[]> {
	if (!home) return []
	const root = scratchRoot(environment, home)
	const grants = [
		{ path: '/tmp', source: join(root, 'tmp') },
		...PERSISTENT_CACHES.map(name => ({ path: join(home, name), source: join(root, name) })),
	].filter(({ path }) => ![home, ...requested.map(grant => grant.path)].some(mounted => isWithin(mounted, path)))
	for (const { source } of grants) await fs.mkdir(source, { recursive: true })
	return grants.map(grant => ({ ...grant, mode: 'rw' }))
}

/**
 * Orders grants from the outside in, so an outer one never covers an inner one, and drops a writable path that
 * a writable grant already contains. Mounting that one again would follow whatever link the command left there.
 */
async function arrangeGrants(requested: readonly ShellGrant[], fs: FileSystem): Promise<ShellGrant[]> {
	const arranged: ShellGrant[] = []
	for (const grant of [...requested].sort((a, b) => depth(a.path) - depth(b.path))) {
		const source = grant.source ?? grant.path
		const enclosing = arranged.filter(outer => isWithin(grant.path, outer.path)).at(-1)
		if (enclosing && enclosing.mode === 'rw' && grant.mode === 'rw' && isSamePath(enclosing) && isSamePath(grant)) continue

		for (const outer of requested) {
			const outerSource = outer.source ?? outer.path
			if (outer === grant || outer.mode !== 'rw' || source === outerSource || !isWithin(source, outerSource)) continue
			const expected = join(await fs.realpath(outerSource), relative(outerSource, source))
			if (await fs.realpath(source) !== expected) {
				throw new Error(`Refusing to mount ${source} into the sandbox: a link inside a writable directory redirects it`)
			}
		}
		arranged.push(grant)
	}
	return arranged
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
