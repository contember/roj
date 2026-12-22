/**
 * The invariant of the sandbox: nothing that a session mounts, and no place it is mounted at, lies inside a
 * directory that commands of any loaded session can write to, and nothing is reached through a link.
 */

import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { mkdir, mkdtemp, realpath, rename, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MemoryEventStore } from '~/core/events/memory.js'
import { resourcesPlugin } from '~/plugins/resources/plugin.js'
import { type ExtraBind, shellPlugin } from '~/plugins/shell/plugin.js'
import { createTestPreset, TestHarness } from '~/testing/index.js'
import { createNodeFileSystem } from '~/testing/node-platform.js'
import { SandboxRegistry, type SessionSandboxOptions } from './session-sandbox.js'

const fs = createNodeFileSystem()
const originalHome = process.env.HOME
let root: string
let registry: SandboxRegistry
const at = (...parts: string[]) => join(root, ...parts)

beforeEach(async () => {
	root = await realpath(await mkdtemp(join(tmpdir(), 'roj-layout-')))
	for (const name of ['home', 'data/sessions/a', 'data/sessions/b', 'workspaces/a/inner', 'workspaces/b', 'shared/tools', 'other']) {
		await mkdir(at(name), { recursive: true })
	}
	process.env.HOME = at('home')
	registry = new SandboxRegistry(fs)
})

afterEach(async () => {
	if (originalHome === undefined) delete process.env.HOME
	else process.env.HOME = originalHome
	await rm(root, { recursive: true, force: true })
})

const open = (name: 'a' | 'b', overrides: Partial<SessionSandboxOptions> = {}) =>
	registry.open({ sessionId: name, sessionDir: at('data/sessions', name), workspaceDir: at('workspaces', name), dataDir: at('data'), recordInFiles: true, ...overrides })

const rw = (path: string, destPath?: string): ExtraBind => ({ path, mode: 'rw', destPath })
const ro = (path: string, destPath?: string): ExtraBind => ({ path, mode: 'ro', destPath })

describe('one session', () => {
	const refused: [string, () => Partial<SessionSandboxOptions>, string][] = [
		['a bind inside the workspace', () => ({ binds: [ro(at('workspaces/a/inner'))] }), 'lies inside the workspace'],
		['a writable bind inside the workspace', () => ({ binds: [rw(at('workspaces/a/inner'))] }), 'lies inside the workspace'],
		['a bind inside another writable bind', () => ({ binds: [rw(at('shared')), ro(at('shared/tools'))] }), 'lies inside the bind'],
		['a workspace inside the session directory', () => ({ workspaceDir: at('data/sessions/a/workspace') }), 'lies inside the session directory'],
		['a session directory inside the workspace', () => ({ workspaceDir: at('data') }), 'lies inside the workspace'],
		['a workspace inside a writable bind', () => ({ binds: [rw(at('workspaces'))] }), 'lies inside the bind'],
		['a data directory inside a writable bind', () => ({ binds: [rw(root, '/mnt')] }), 'lies inside the bind'],
		['the caches inside a writable bind', () => ({ binds: [rw(at('home'))] }), 'cache directory'],
		['a bind mounted inside the workspace', () => ({ binds: [ro(at('other'), at('workspaces/a/inner'))] }), 'is mounted at'],
		["a bind mounted inside the shell's view of the workspace", () => ({ binds: [ro(at('other'), '/home/user/workspace/other')] }), 'is mounted at'],
		["a bind mounted inside the shell's view of the session", () => ({ binds: [ro(at('other'), '/home/user/session/other')] }), 'is mounted at'],
		['a bind mounted inside a writable bind that is itself inside a read-only one', () => ({ binds: [ro(at('other'), '/mnt'), rw(at('shared'), '/mnt/shared'), ro(at('home'), '/mnt/shared/tools')] }), 'is mounted at'],
		['a bind mounted inside a writable bind under another name', () => ({ binds: [rw(at('shared'), '/mnt'), ro(at('other'), '/mnt/tools')] }), 'is mounted at'],
		['a bind mounted inside the workspace under another name', () => ({ binds: [ro(at('workspaces/a'), '/mnt'), ro(at('other'), '/mnt/inner')] }), 'is mounted at'],
		['a path that differs only in spelling', () => ({ binds: [ro(`${at('other')}/../workspaces/a/inner/`)] }), 'lies inside the workspace'],
	]
	for (const [name, overrides, message] of refused) {
		it(`refuses ${name}`, async () => {
			await expect(open('a', overrides())).rejects.toThrow(message)
			// Nothing of the refused session stays reserved.
			await open('b', { workspaceDir: at('workspaces/a/inner') })
		})
	}

	it('names both paths and says what to do', async () => {
		await expect(open('a', { binds: [ro(at('workspaces/a/inner'))] })).rejects.toThrow(
			`Cannot sandbox session a: the bind ${at('workspaces/a/inner')} lies inside the workspace ${at('workspaces/a')}, which its commands can write to. Move one of them, so that neither contains the other.`,
		)
	})

	it('refuses whatever is reached through a link, and names the real path', async () => {
		await symlink(at('other'), at('link'))
		await symlink(at('shared'), at('shared-link'))
		await symlink(at('nowhere'), at('dangling'))
		await expect(open('a', { binds: [ro(at('link'))] })).rejects.toThrow(`Configure its real path, ${at('other')}`)
		await expect(open('a', { binds: [ro(at('shared-link/tools'))] })).rejects.toThrow(`Configure its real path, ${at('shared/tools')}`)
		await expect(open('a', { binds: [ro(at('dangling'))] })).rejects.toThrow('leads nowhere')
		await expect(open('a', { workspaceDir: at('link') })).rejects.toThrow('the workspace')
		await expect(open('a', { sessionDir: at('shared-link/a') })).rejects.toThrow('the session directory')
	})

	it('accepts directories side by side, the same one twice, and a read-only one around the others', async () => {
		const sandbox = await open('a', { binds: [rw(at('shared')), ro(at('other'), at('home/other')), ro(at('workspaces')), ro(root, '/mnt'), rw(at('workspaces/a'), '/copy')] })
		const places = sandbox.hostGrants().map(grant => grant.path)
		expect(places.indexOf(at('workspaces'))).toBeLessThan(places.indexOf(at('workspaces/a')))
		await open('b', { workspaceDir: at('data/sessions/b') })
	})

	it('checks what is added later the same way, and mounts nothing that was not', async () => {
		const sandbox = await open('a')
		await expect(sandbox.admit([ro(at('workspaces/a/inner'))])).rejects.toThrow('lies inside the workspace')
		await expect(sandbox.admitWritable(at('data/sessions'))).rejects.toThrow('lies inside the bind')
		expect(() => sandbox.hostGrants([at('other')])).toThrow('was not admitted')
		await sandbox.admitWritable(at('other'))
		expect(sandbox.hostGrants([at('other')])).toContainEqual({ path: at('other'), source: at('other'), mode: 'rw' })
		await expect((await open('b', { binds: [rw(at('shared'), '/mnt')] })).admitWritable(at('shared/tools'))).rejects.toThrow('lies inside the bind')
		// Commands can write there already, so it needs no mount.
		await sandbox.admitWritable(at('workspaces/a/inner'))
		expect(sandbox.hostGrants([at('workspaces/a/inner')])).toEqual(sandbox.hostGrants())
	})
})

describe('sessions of one host', () => {
	it("refuses one whose directories lie inside another's, whichever comes first", async () => {
		const inner = { workspaceDir: at('workspaces/a/inner') }
		const first = await open('a')
		await expect(open('b', inner)).rejects.toThrow('which commands of session a can write to')
		first.close()
		const second = await open('b', inner)
		await expect(open('a')).rejects.toThrow('Cannot sandbox session b')
		second.close()
		await open('a')
	})

	it("refuses a bind inside another session's workspace or bind", async () => {
		await open('a', { binds: [rw(at('shared'))] })
		await expect(open('b', { binds: [ro(at('workspaces/a/inner'))] })).rejects.toThrow('commands of session a')
		await expect(open('b', { binds: [ro(at('shared/tools'))] })).rejects.toThrow('commands of session a')
		await expect(open('b', { binds: [ro(at('shared'), '/mnt'), ro(at('other'), '/mnt/tools')] })).rejects.toThrow('is mounted at')
	})

	it('refuses what a loaded session adds when it reaches into another one', async () => {
		await open('a')
		const other = await open('b')
		await expect(other.admitWritable(at('workspaces'))).rejects.toThrow('Cannot sandbox session a')
		await expect(other.admitWritable(at('workspaces/a/inner'))).rejects.toThrow('commands of session a')
		await other.admitWritable(at('other'))
	})

	it('lets sessions share a workspace and binds', async () => {
		await open('a', { binds: [rw(at('shared'))] })
		await open('b', { workspaceDir: at('workspaces/a'), binds: [rw(at('shared'))] })
	})

	it('admits only one of two conflicting sessions that load at once', async () => {
		const results = await Promise.allSettled([open('a'), open('b', { workspaceDir: at('workspaces/a/inner') })])
		expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1)
	})

	it('does not follow what a session that is gone left behind', async () => {
		const gone = await open('a')
		await rename(at('workspaces/a/inner'), at('workspaces/a/moved'))
		await symlink(at('home'), at('workspaces/a/inner'))
		gone.close()
		await expect(open('b', { binds: [ro(at('workspaces/a/inner'))] })).rejects.toThrow('reached through a link')
		await expect(open('b', { workspaceDir: at('workspaces/a/inner/project') })).rejects.toThrow('reached through a link')
	})
})

describe('session manager', () => {
	const harnesses: TestHarness[] = []
	afterEach(async () => {
		for (const harness of harnesses.splice(0)) await harness.shutdown()
	})

	const host = (options: { extraBinds?: ExtraBind[]; targetDir?: string; eventStore?: MemoryEventStore; sandboxed?: boolean } = {}) => {
		const harness = new TestHarness({
			eventStore: options.eventStore,
			presets: [{
				...createTestPreset({ plugins: [shellPlugin.configure({ cwd: '/tmp', extraBinds: options.extraBinds }), resourcesPlugin.configure({ targetDir: options.targetDir })] }),
				sandboxed: options.sandboxed ?? true,
			}],
			systemPlugins: [shellPlugin, resourcesPlugin],
		})
		harnesses.push(harness)
		return harness
	}

	it('refuses to create a session with a nested layout, and leaves nothing of it', async () => {
		const eventStore = new MemoryEventStore()
		const harness = host({ eventStore, extraBinds: [ro(at('workspaces/a/inner'))] })
		await expect(harness.createSession('test', { workspaceDir: at('workspaces/a') })).rejects.toThrow('lies inside the workspace')
		expect(await eventStore.listSessions()).toEqual([])
	})

	it('leaves an unsandboxed session alone', async () => {
		await host({ sandboxed: false, extraBinds: [ro(at('workspaces/a/inner'))] }).createSession('test', { workspaceDir: at('workspaces/a') })
	})

	it('checks a session again when a restarted host loads it, but keeps a closed one readable', async () => {
		const eventStore = new MemoryEventStore()
		const before = host({ eventStore })
		const session = await before.createSession('test', { workspaceDir: at('workspaces/a') })
		const id = session.sessionId
		await before.shutdown()

		// The same host with a bind that the session could have prepared.
		const after = host({ eventStore, extraBinds: [ro(at('workspaces/a/inner'))] })
		const loaded = await after.sessionManager.getSession(id)
		expect(loaded.ok).toBe(false)
		if (!loaded.ok) expect(JSON.stringify(loaded.error)).toContain('lies inside the workspace')

		const fixed = host({ eventStore })
		const reopened = await fixed.sessionManager.getSession(id)
		if (!reopened.ok) throw new Error(JSON.stringify(reopened.error))
		await reopened.value.close()
		expect((await host({ eventStore, extraBinds: [ro(at('workspaces/a/inner'))] }).sessionManager.getSession(id)).ok).toBe(true)
	})

	it("frees a session's directories when it closes", async () => {
		const harness = host()
		const session = await harness.createSession('test', { workspaceDir: at('workspaces/a') })
		const inner = () => harness.createSession('test', { workspaceDir: at('workspaces/a/inner') })
		await expect(inner()).rejects.toThrow('commands of session')
		await session.close()
		await inner()
	})

	it("refuses a resource whose target directory lies in another session's way, before writing there", async () => {
		const harness = host({ targetDir: at('workspaces') })
		await harness.createSession('test', { workspaceDir: at('workspaces/a') })
		const session = await harness.createSession('test', { workspaceDir: at('workspaces/b') })
		const fileBuffer = Buffer.from('x')
		const inject = session.callPluginMethod('resources.inject', {
			sessionId: String(session.sessionId), filename: 'a.txt', mimeType: 'text/plain', size: 1, fileBuffer,
		})
		await expect(inject).rejects.toThrow('Cannot sandbox session')
		expect(await fs.exists(at('workspaces/a.txt'))).toBe(false)
	})
})
