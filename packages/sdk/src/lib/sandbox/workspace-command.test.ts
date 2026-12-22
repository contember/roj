import { describe, expect, it } from 'bun:test'
import { prepareWorkspaceCommand, type WorkspaceCommand } from './workspace-command.js'

const command: WorkspaceCommand = { file: 'true', args: [], network: false }

describe('a workspace command on a host without a sandbox', () => {
	it('is refused in a sandboxed session', async () => {
		await expect(prepareWorkspaceCommand(command, { sessionDir: '/srv/session', sandboxed: true })).rejects.toThrow('the host cannot confine them')
	})

	it('runs directly where the whole host is confined, or the session is not sandboxed', async () => {
		for (const environment of [{ sandboxed: true, sandbox: 'host' as const }, { sandboxed: false }]) {
			expect(await prepareWorkspaceCommand(command, { sessionDir: '/srv/session', ...environment })).toMatchObject({ file: 'true', confined: false })
		}
	})
})
