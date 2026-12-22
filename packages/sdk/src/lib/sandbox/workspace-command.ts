/**
 * Runs a host command over the workspace the way a sandboxed session runs its shell: the workspace holds
 * code and configuration the agent wrote, so whatever interprets it must not reach the host process.
 *
 * Unlike the shell tool, paths keep their host names: presets and worktrees refer to them.
 */

import type { SessionEnvironment } from '~/core/sessions/session-environment.js'
import { inheritHostEnv } from '~/lib/utils/host-env.js'
import { buildBwrapCommandArgs, bwrapInvocation } from './bwrap.js'

export interface WorkspaceCommand {
	file: string
	args: readonly string[]
	cwd?: string
	/** Variables on top of the inherited basics. */
	env?: Record<string, string>
	/** Directories the command writes to besides the session's own; the session's sandbox has to have admitted them. */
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
	/** Runs nothing in the same sandbox: fails when the sandbox cannot be set up. */
	probe?: { file: string; args: string[]; env: Record<string, string> }
}

export async function prepareWorkspaceCommand(command: WorkspaceCommand, environment: SessionEnvironment): Promise<PreparedCommand> {
	if (!environment.sandboxed) {
		return { file: command.file, args: [...command.args], env: { ...inheritHostEnv(['TMPDIR']), ...command.env }, confined: false }
	}
	const { sandbox } = environment
	if (!sandbox) throw new Error('This session runs commands sandboxed, but its environment has no sandbox.')

	const grants = sandbox.hostGrants(command.writable)
	// Only a command that can download has something worth keeping.
	const scratch = command.network ? await sandbox.scratchGrants(grants) : []
	const sandboxed = {
		cwd: command.cwd ?? environment.workspaceDir ?? environment.sessionDir,
		hidden: sandbox.hidden,
		grants: [...scratch, ...grants],
		masks: await sandbox.masks(grants),
		network: command.network,
		dieWithParent: !command.longRunning,
		newSession: !command.longRunning,
	}
	const env = inheritHostEnv()
	// The host's own name for it may be a link, which leads nowhere inside.
	if (sandbox.home !== undefined) env.HOME = sandbox.home
	Object.assign(env, command.env)
	const invoke = (argv: readonly string[]) => bwrapInvocation(buildBwrapCommandArgs({ ...sandboxed, argv }), env)
	return { ...invoke([command.file, ...command.args]), confined: true, probe: invoke(['/bin/sh', '-c', ':']) }
}
