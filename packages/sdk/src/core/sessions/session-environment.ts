import type { SessionSandbox } from '~/lib/sandbox/layout.js'

/**
 * Session environment directories.
 * Shared between agent-server tools and handler contexts.
 */
export interface SessionEnvironment {
	/** Absolute path to the session directory */
	sessionDir: string
	/** Absolute path to the workspace directory (optional) */
	workspaceDir?: string
	/** When true, agents see virtual paths instead of real filesystem paths */
	sandboxed: boolean
	/**
	 * What the session's confined commands reach; `host` where the platform's filesystem holds nothing but the session.
	 * Without it a sandboxed session runs no commands.
	 */
	sandbox?: SessionSandbox | 'host'
}
