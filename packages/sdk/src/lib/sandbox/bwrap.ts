/** Command lines for bubblewrap; building one runs nothing, so any host can import this. */

import { resolve } from 'node:path'
import type { ShellGrant } from '~/platform/shell.js'

export interface BwrapCommand {
	/** Program and arguments to run inside the sandbox. */
	argv: readonly string[]
	/** Working directory, as the command sees it. */
	cwd: string
	/** What the command may reach; mounted in the order given. */
	grants?: readonly ShellGrant[]
	/** Allow network access (default: false) */
	network?: boolean
	/**
	 * Kill the sandbox with bwrap itself (default: true). A long-running command that has to handle
	 * SIGTERM needs false: bwrap dies of a signal to the process group at once and would take it along.
	 */
	dieWithParent?: boolean
}

/** Private PID namespace, `/proc` and `/tmp`, a read-only host, home directories out of reach except for grants. */
export function buildBwrapCommandArgs(command: BwrapCommand): string[] {
	const args = ['--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc', '--tmpfs', '/tmp', '--tmpfs', '/home', '--tmpfs', '/root']

	for (const grant of command.grants ?? []) {
		args.push(grant.mode === 'ro' ? '--ro-bind' : '--bind', resolve(grant.source ?? grant.path), grant.path)
	}

	args.push('--unshare-all')
	if (command.network) args.push('--share-net')
	if (command.dieWithParent !== false) args.push('--die-with-parent')
	args.push('--chdir', command.cwd, ...command.argv)
	return args
}
