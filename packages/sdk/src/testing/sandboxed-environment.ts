import type { SessionEnvironment } from '~/core/sessions/session-environment.js'
import { SandboxRegistry, type SessionSandboxOptions } from '~/lib/sandbox/session-sandbox.js'
import type { FileSystem } from '~/platform/fs.js'

/** The environment a session manager gives a sandboxed session, for a test that runs commands without one. */
export async function createSandboxedEnvironment(
	fs: FileSystem,
	options: Pick<SessionSandboxOptions, 'sessionDir' | 'workspaceDir' | 'binds' | 'dataDir'>,
): Promise<SessionEnvironment> {
	const sandbox = await new SandboxRegistry(fs).open({ sessionId: 'test', recordInFiles: true, ...options })
	return { sessionDir: options.sessionDir, workspaceDir: options.workspaceDir, sandboxed: true, sandbox }
}
