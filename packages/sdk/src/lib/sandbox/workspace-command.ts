/**
 * Runs a host command over the workspace the way a sandboxed session runs its shell: the workspace holds
 * code and configuration the agent wrote, so whatever interprets it must not reach the host process.
 *
 * Unlike the shell tool, paths keep their host names: presets and worktrees refer to them.
 */

import { join } from 'node:path'
import type { SessionEnvironment } from '~/core/sessions/session-environment.js'
import { inheritHostEnv } from '~/lib/utils/host-env.js'
import type { FileSystem } from '~/platform/fs.js'
import type { ShellGrant } from '~/platform/shell.js'
import { buildBwrapCommandArgs } from './bwrap.js'

/** Host directory behind the sandbox's home and `/tmp`: package caches survive a restart and stay off tmpfs. */
const SCRATCH_DIR = '.roj-workspace'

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
}

export async function prepareWorkspaceCommand(
	command: WorkspaceCommand,
	/** Absent for a caller without a session; the command then runs unconfined. */
	environment: SessionEnvironment | undefined,
	fs: FileSystem,
): Promise<PreparedCommand> {
	if (!environment?.sandboxed) {
		return { file: command.file, args: [...command.args], env: { ...inheritHostEnv(['TMPDIR']), ...command.env } }
	}

	// The same HOME the command inherits, so the two cannot disagree.
	const home = process.env.HOME
	const scratch = join(home ?? '/tmp', SCRATCH_DIR)
	await fs.mkdir(join(scratch, 'home'), { recursive: true })
	await fs.mkdir(join(scratch, 'tmp'), { recursive: true })

	const grants: ShellGrant[] = [{ path: '/tmp', source: join(scratch, 'tmp'), mode: 'rw' }]
	if (home) grants.push({ path: home, source: join(scratch, 'home'), mode: 'rw' })
	grants.push({ path: environment.sessionDir, mode: 'rw' })
	if (environment.workspaceDir) grants.push({ path: environment.workspaceDir, mode: 'rw' })
	for (const path of command.writable ?? []) grants.push({ path, mode: 'rw' })
	for (const bind of environment.extraBinds ?? []) {
		grants.push({ path: bind.destPath ?? bind.path, source: bind.path, mode: bind.mode })
	}

	return {
		file: 'bwrap',
		args: buildBwrapCommandArgs({
			argv: [command.file, ...command.args],
			cwd: command.cwd ?? environment.workspaceDir ?? environment.sessionDir,
			grants,
			network: command.network,
			dieWithParent: !command.longRunning,
		}),
		env: { ...inheritHostEnv(), ...command.env },
	}
}
