/** What an ordinary program needs from the host to start; the rest is passed by whoever declares the command. */
const COMMAND_ENV_VARS = ['PATH', 'HOME', 'USER', 'SHELL', 'TERM', 'LANG', 'LC_ALL', 'TZ']

/** The host variables a child process inherits: the common set plus `extra`, without the unset ones. */
export function inheritHostEnv(extra: readonly string[] = []): Record<string, string> {
	const env: Record<string, string> = {}
	for (const name of [...COMMAND_ENV_VARS, ...extra]) {
		const value = process.env[name]
		if (value) env[name] = value
	}
	return env
}
