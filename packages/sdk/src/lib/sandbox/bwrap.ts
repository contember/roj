/** Command lines for bubblewrap; building one runs nothing, so any host can import this. */

import { isAbsolute, resolve } from 'node:path'
import type { ShellGrant, ShellMask } from '~/platform/shell.js'

export interface BwrapCommand {
	/** Program and arguments to run inside the sandbox. */
	argv: readonly string[]
	/** Working directory, as the command sees it. */
	cwd: string
	/** Host directories to present empty, besides {@link EMPTIED_DIRECTORIES}. */
	hidden?: readonly string[]
	/** What the command may reach; mounted in the order given. */
	grants?: readonly ShellGrant[]
	/** What to hide inside the grants. */
	masks?: readonly ShellMask[]
	/** Allow network access (default: false) */
	network?: boolean
}

export interface BwrapInvocation {
	args: string[]
	env: Record<string, string>
	/** How many descriptors, from {@link FIRST_EMPTY_FD} on, have to be open and read as empty. */
	emptyFds: number
}

/**
 * bwrap takes the content of a masked file from a descriptor; the first ones are the command's own streams.
 * A file on the host would have a path that a writable grant can contain, and tools stop at a device.
 */
export const FIRST_EMPTY_FD = 3

/** Host directories every command finds empty, apart from the grants in them. */
const EMPTIED_DIRECTORIES: readonly string[] = ['/tmp', '/home', '/root', '/run']

/** `/run` holds the host's control sockets; name resolution and NixOS programs are the parts a command needs. */
const RUN_EXCEPTIONS: readonly string[] = [
	'/run/systemd/resolve/stub-resolv.conf',
	'/run/systemd/resolve/resolv.conf',
	'/run/NetworkManager/resolv.conf',
	'/run/resolvconf/resolv.conf',
	'/run/connman/resolv.conf',
	'/run/netconfig/resolv.conf',
	'/run/current-system',
]

/** Where to find bwrap when the host has no usable `PATH`; an empty one would mean the working directory. */
const SYSTEM_PATH = '/usr/local/bin:/usr/bin:/bin:/run/current-system/sw/bin'

/** Variables that steer which program starts or what it loads: the loader's own list for privileged programs. */
const LAUNCHER_VARIABLES =
	/^(?:PATH|LD_.*|GLIBC_TUNABLES|GCONV_PATH|GETCONF_DIR|LOCPATH|NLSPATH|NIS_PATH|HOSTALIASES|LOCALDOMAIN|RES_OPTIONS|RESOLV_HOST_CONF|MALLOC_.*|TZDIR)$/

/** Private namespaces, a read-only host and no capabilities to start with, also when the host itself runs as root. */
export function buildBwrapCommandArgs(command: BwrapCommand): string[] {
	const args = ['--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc']
	for (const path of EMPTIED_DIRECTORIES) args.push('--tmpfs', path)
	for (const path of RUN_EXCEPTIONS) args.push('--ro-bind-try', path, path)
	for (const path of command.hidden ?? []) args.push('--tmpfs', path)

	for (const grant of command.grants ?? []) {
		args.push(grant.mode === 'ro' ? '--ro-bind' : '--bind', resolve(grant.source ?? grant.path), grant.path)
	}

	let emptyFd = FIRST_EMPTY_FD
	for (const mask of command.masks ?? []) {
		if (mask.kind === 'directory') args.push('--tmpfs', mask.path, '--remount-ro', mask.path)
		else args.push('--ro-bind-data', String(emptyFd++), mask.path)
	}

	args.push('--unshare-all')
	if (command.network) args.push('--share-net')
	args.push('--cap-drop', 'ALL', '--die-with-parent')
	// Without the separator a program name that looks like an option would be one.
	args.push('--chdir', command.cwd, '--', ...command.argv)
	return args
}

/**
 * How to start bwrap so that `env` reaches the command but cannot choose the bwrap that runs or what it loads.
 * Only the steering variables go on the command line; other local users can read that, so the rest stays off it.
 */
export function bwrapInvocation(command: BwrapCommand, env: Record<string, string>): BwrapInvocation {
	const hostPath = (process.env.PATH ?? '').split(':').filter(entry => isAbsolute(entry)).join(':')
	const launcherEnv: Record<string, string> = { PATH: hostPath || SYSTEM_PATH }
	const forCommand: string[] = []
	for (const [name, value] of Object.entries(env)) {
		if (LAUNCHER_VARIABLES.test(name)) forCommand.push('--setenv', name, value)
		else launcherEnv[name] = value
	}
	return {
		args: [...forCommand, ...buildBwrapCommandArgs(command)],
		env: launcherEnv,
		emptyFds: (command.masks ?? []).filter(mask => mask.kind === 'file').length,
	}
}
