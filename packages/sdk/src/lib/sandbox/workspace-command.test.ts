import { describe, expect, it } from 'bun:test'
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { createNodePlatform } from '~/testing/node-platform.js'
import { createSandboxedEnvironment } from '~/testing/sandboxed-environment.js'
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

it('starts in the real path of a relative workspace', async () => {
	const dataDir = await realpath(await mkdtemp(join(tmpdir(), 'roj-workspace-command-')))
	try {
		await mkdir(join(dataDir, 'sessions/one'), { recursive: true })
		await mkdir(join(dataDir, 'work'))
		const environment = createSandboxedEnvironment(createNodePlatform().fs, { dataDir, sessionId: 'one', workspaceDir: relative(process.cwd(), join(dataDir, 'work')) })
		const { args } = await prepareWorkspaceCommand({ ...command, cwd: environment.workspaceDir }, environment)
		expect(args[args.indexOf('--chdir') + 1]).toBe(join(dataDir, 'work'))
	} finally {
		await rm(dataDir, { recursive: true, force: true })
	}
})
