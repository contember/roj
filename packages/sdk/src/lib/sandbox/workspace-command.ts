/**
 * Runs a host command over the workspace the way a sandboxed session runs its shell: the workspace holds
 * code and configuration the agent wrote, so whatever interprets it must not reach the host process.
 *
 * Unlike the shell tool, paths keep their host names: presets and worktrees refer to them.
 */

import { resolve } from 'node:path'
import type { SessionEnvironment } from '~/core/sessions/session-environment.js'
import { inheritHostEnv } from '~/lib/utils/host-env.js'
import type { ProcessRunner } from '~/platform/process.js'
import { bwrapInvocation } from './bwrap.js'
import { SandboxError } from './layout.js'

const PROBE_TIMEOUT_MS = 10_000

export interface WorkspaceCommand {
	file: string
	args: readonly string[]
	cwd?: string
	/** Variables on top of the inherited basics. */
	env?: Record<string, string>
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
	if (!environment.sandboxed) return unconfined(command)
	const { sandbox } = environment
	if (sandbox === 'host') return unconfined(command)
	if (!sandbox) throw new SandboxError('This session runs commands sandboxed, but the host cannot confine them.')

	const { home, ...mounts } = await sandbox.hostMounts(environment)
	const sandboxed = {
		...mounts,
		cwd: resolve(command.cwd ?? environment.workspaceDir ?? environment.sessionDir),
		network: command.network,
		dieWithParent: !command.longRunning,
		newSession: !command.longRunning,
	}
	const env = inheritHostEnv()
	// The host's own name for it may be a link, which leads nowhere inside.
	if (home !== undefined) env.HOME = home
	Object.assign(env, command.env)
	const invoke = (argv: readonly string[]) => ({ file: 'bwrap', ...bwrapInvocation({ ...sandboxed, argv }, env) })
	return { ...invoke([command.file, ...command.args]), confined: true, probe: invoke(['/bin/sh', '-c', ':']) }
}

/** Throws {@link SandboxError} with the reason when the sandbox cannot be set up. */
export async function probeSandbox(processRunner: ProcessRunner, probe: NonNullable<PreparedCommand['probe']>, cwd: string | undefined): Promise<void> {
	try {
		await processRunner.execFile(probe.file, probe.args, { cwd, env: probe.env, timeout: PROBE_TIMEOUT_MS })
	} catch (error) {
		// The message of a failed execFile repeats the whole command line.
		const missing = error instanceof Error && 'code' in error && error.code === 'ENOENT'
		const reason = missing ? `${probe.file} is not on the host's PATH, or the working directory is missing` : stderrOf(error).trim()
		throw new SandboxError(`the sandbox cannot start${reason ? `: ${reason}` : ''}`, { cause: error })
	}
}

/** What a failed `execFile` printed. */
export function stderrOf(error: unknown): string {
	return error instanceof Error && 'stderr' in error && typeof error.stderr === 'string' ? error.stderr : ''
}

function unconfined(command: WorkspaceCommand): PreparedCommand {
	return { file: command.file, args: [...command.args], env: { ...inheritHostEnv(['TMPDIR']), ...command.env }, confined: false }
}
