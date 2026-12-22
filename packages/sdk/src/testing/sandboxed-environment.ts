import { join } from 'node:path'
import type { SessionEnvironment } from '~/core/sessions/session-environment.js'
import { SandboxLayout } from '~/lib/sandbox/layout.js'
import type { FileSystem } from '~/platform/fs.js'
import type { ExtraBind } from '~/plugins/shell/plugin.js'

export interface SandboxedEnvironmentOptions {
	/** The session directory is `sessions/<sessionId>` in it. */
	dataDir: string
	sessionId: string
	workspaceDir?: string
	/** Host paths the session's commands reach besides its own directories. */
	binds?: readonly ExtraBind[]
}

/** The environment a session manager gives a sandboxed session, for a test that runs commands without one. */
export function createSandboxedEnvironment(fs: FileSystem, { dataDir, sessionId, workspaceDir, binds = [] }: SandboxedEnvironmentOptions): SessionEnvironment {
	const layout = new SandboxLayout(fs, { dataDir, presets: [{ id: 'test', workspaceDir, binds }] })
	return { sessionDir: join(dataDir, 'sessions', sessionId), workspaceDir, sandboxed: true, sandbox: layout.forPreset('test') }
}
