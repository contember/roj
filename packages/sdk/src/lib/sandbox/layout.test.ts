import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { mkdir, mkdtemp, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Preset } from '~/core/preset/index.js'
import { SessionId } from '~/core/sessions/schema.js'
import type { ExtraBind } from '~/plugins/shell/plugin.js'
import { createTestPreset, TestHarness } from '~/testing/index.js'
import { createNodePlatform } from '~/testing/node-platform.js'
import { SandboxLayout, SandboxError, type SandboxedPreset, type SandboxLayoutOptions } from './layout.js'

const { fs } = createNodePlatform()
const rw = (path: string, destPath?: string): ExtraBind => ({ path, destPath, mode: 'rw' })
const ro = (path: string, destPath?: string): ExtraBind => ({ path, destPath, mode: 'ro' })

/** Paths that need not exist: the constructor decides from the configuration alone. */
function layout(preset: Partial<SandboxedPreset> = {}, options: Partial<SandboxLayoutOptions> = {}) {
	return new SandboxLayout(fs, { dataDir: '/srv/data', presets: [{ id: 'a', binds: [], ...preset }], ...options })
}

describe('sandbox layout of a configuration', () => {
	it.each([
		['its own directory next to the data', { workspaceDir: '/srv/project' }, {}],
		['a directory for each session', { workspaceDir: '/srv/work/{sessionId}' }, {}],
		['a directory for each session beside others of the host', { workspaceDir: '/srv/data/workspaces/{sessionId}' }, {}],
		['workspaces that the host names', {}, { workspacesDir: '/srv/work' }],
		['a repository beside the workspaces', { binds: [rw('/srv/repo/.git')] }, { workspacesDir: '/srv/work' }],
		['tools and caches beside the sessions', { binds: [ro('/srv/data/tools'), rw('/srv/data/cache', '/home/user/.cache')] }, {}],
		['a read-only bind around the workspace', { workspaceDir: '/srv/projects/one', binds: [ro('/srv/projects', '/mnt')] }, {}],
		['a read-only bind around the workspaces, under its own path', { binds: [ro('/srv/projects')] }, { workspacesDir: '/srv/projects/work' }],
		['a read-only bind around a shared workspace, under its own path', { workspaceDir: '/srv/projects/one', binds: [ro('/srv/projects')] }, {}],
		['a read-only bind around the virtual paths that nobody writes to', { binds: [ro('/srv/files', '/home')] }, {}],
		['a read-only bind of the host directory with the name of the virtual paths', { binds: [ro('/home')] }, {}],
		['a workspace that is also a bind', { workspaceDir: '/srv/project', binds: [rw('/srv/project')] }, {}],
	])('accepts %s', (_name, preset, options) => {
		expect(layout(preset, options).forPreset('a')).toBeDefined()
	})

	it.each([
		['the sessions inside a shared workspace', { workspaceDir: '/srv' }, {}, 'the directory of the sessions /srv/data/sessions lies inside the workspace /srv'],
		['a shared workspace inside the sessions', { workspaceDir: '/srv/data/sessions/shared' }, {}, 'the workspace /srv/data/sessions/shared lies inside the directory of the sessions'],
		['the workspaces inside the sessions', {}, { workspacesDir: '/srv/data/sessions/work' }, 'the directory of the workspaces /srv/data/sessions/work lies inside'],
		['the sessions inside the workspaces', {}, { workspacesDir: '/srv/data' }, 'the directory of the sessions /srv/data/sessions lies inside the directory of the workspaces /srv/data'],
		['the sessions inside a writable bind', { binds: [rw('/srv/data')] }, {}, 'the directory of the sessions /srv/data/sessions lies inside the bind /srv/data'],
		['the sessions inside a read-only bind', { binds: [ro('/srv', '/mnt')] }, {}, 'the bind /srv contains /srv/data/sessions'],
		['the sessions as a writable bind', { binds: [rw('/srv/data/sessions')] }, {}, 'is also the bind'],
		['a bind inside a shared workspace', { workspaceDir: '/srv/project', binds: [ro('/srv/project/tools')] }, {}, 'the bind /srv/project/tools lies inside the workspace'],
		['a bind inside another writable one', { binds: [rw('/srv/a'), ro('/srv/a/b')] }, {}, 'the bind /srv/a/b lies inside the bind /srv/a'],
		['a bind inside the workspaces', { binds: [ro('/srv/work/tools')] }, { workspacesDir: '/srv/work' }, 'lies inside the directory of the workspaces'],
		['one shared workspace inside another', {}, { presets: [{ id: 'a', workspaceDir: '/srv/p', binds: [] }, { id: 'b', workspaceDir: '/srv/p/q', binds: [] }] }, 'the workspace /srv/p/q lies inside the workspace /srv/p'],
		['a bind of one preset inside a writable bind of another', {}, { presets: [{ id: 'a', binds: [rw('/srv/a')] }, { id: 'b', binds: [ro('/srv/a/b')] }] }, 'lies inside the bind /srv/a'],
		['a session placeholder above the last part', { workspaceDir: '/srv/{sessionId}/work' }, {}, 'only the last part of its workspaceDir'],
		['a bind over the session', { binds: [ro('/srv/tools', '/home/user/session')] }, {}, 'which overlaps /home/user/session'],
		['a writable bind inside the workspace', { binds: [rw('/srv/tools', '/home/user/workspace/tools')] }, {}, 'which overlaps /home/user/workspace'],
		['a bind mounted inside a writable bind of another preset', {}, { presets: [{ id: 'a', binds: [rw('/srv/a')] }, { id: 'b', binds: [ro('/srv/tools', '/srv/a/tools')] }] }, 'which overlaps /srv/a'],
		['a bind mounted inside a shared workspace of another preset', {}, { presets: [{ id: 'a', workspaceDir: '/srv/p', binds: [] }, { id: 'b', binds: [ro('/srv/tools', '/srv/p/tools')] }] }, 'which overlaps /srv/p'],
		['a bind mounted in a workspace that another bind shows', { workspaceDir: '/srv/projects/one', binds: [ro('/srv/projects', '/mnt'), ro('/srv/tools', '/mnt/one/tools')] }, {}, 'which overlaps /srv/projects/one'],
		['a shared workspace mounted in a writable bind of another preset', {}, { presets: [{ id: 'a', binds: [rw('/srv/a')] }, { id: 'b', workspaceDir: '/srv/p/one', binds: [ro('/srv/a', '/srv/p')] }] }, 'shows /srv/a/one where /srv/p/one is mounted'],
		['workspaces mounted in a writable bind of another preset', {}, { workspacesDir: '/srv/p/work', presets: [{ id: 'a', binds: [rw('/srv/a')] }, { id: 'b', binds: [ro('/srv/a', '/srv/p')] }] }, 'shows /srv/a/work/{sessionId}'],
		['workspaces mounted directly in a writable bind of another preset', {}, { workspacesDir: '/srv/p/work', presets: [{ id: 'a', binds: [rw('/srv/a/work')] }, { id: 'b', binds: [ro('/srv/a', '/srv/p')] }] }, 'commands can write to /srv/a/work'],
		['the sessions mounted in a writable bind of another preset', {}, { presets: [{ id: 'a', binds: [rw('/srv/a')] }, { id: 'b', binds: [ro('/srv/a', '/srv/data')] }] }, 'shows /srv/a/sessions/{sessionId}'],
		['the virtual paths mounted in a writable bind of another preset', {}, { presets: [{ id: 'a', binds: [rw('/srv/a')] }, { id: 'b', binds: [ro('/srv/a', '/home')] }] }, 'shows /srv/a/user/session where /home/user/session is mounted'],
		['the virtual paths in a directory of the host with their name that another preset writes to', {}, { presets: [{ id: 'a', binds: [rw('/home', '/tmp/homes')] }, { id: 'b', binds: [ro('/home')] }] }, 'shows /home/user/session where /home/user/session is mounted'],
		['workspaces mounted in a writable bind of the same preset', { binds: [rw('/srv/a'), ro('/srv/a', '/srv/p')] }, { workspacesDir: '/srv/p/work' }, 'shows /srv/a/work/{sessionId}'],
		['a bind over a shared workspace', { workspaceDir: '/srv/project', binds: [ro('/srv/tools', '/srv/project')] }, {}, 'which overlaps /srv/project'],
	])('refuses %s', (_name, preset, options, message) => {
		const build = () => layout(preset, options)
		expect(build).toThrow(SandboxError)
		expect(build).toThrow(message)
	})

	it('hides the data path, unless that is the root itself', async () => {
		expect(await layout().forPreset('a')?.hidden()).toContain('/srv/data')
		expect(await layout({}, { dataDir: '/' }).forPreset('a')?.hidden()).not.toContain('/')
	})

	it('refuses binds that a plugin adds to the configured ones of its preset', async () => {
		const configured = layout({}, { presets: [{ id: 'a', binds: [ro('/srv/tools')] }, { id: 'b', binds: [rw('/srv/cache')] }] })
		const directories = { sessionDir: '/srv/data/sessions/one' }
		for (const bind of [ro('/srv/other'), rw('/srv/cache'), rw('/srv/tools'), ro('/srv/tools', '/mnt')]) {
			await expect(configured.forPreset('a')?.virtualMounts(directories, [bind])).rejects.toThrow(`the bind ${bind.path} is not in the configuration of the preset`)
		}
	})

	it('accepts only sessions and workspaces directly in the configured directories', () => {
		const configured = layout({ workspaceDir: '/srv/shared' }, { workspacesDir: '/srv/work' })
		const sessionDir = '/srv/data/sessions/one'
		for (const workspaceDir of [undefined, sessionDir, '/srv/shared', '/srv/work/one', '/srv/work/one/']) {
			expect(() => configured.assertSession({ sessionDir, workspaceDir })).not.toThrow()
		}
		for (const workspaceDir of ['/srv/work', '/srv/work/one/deep', '/srv/work/../other', '/srv/shared/deep', '/srv/data/sessions/two', '/elsewhere']) {
			expect(() => configured.assertSession({ sessionDir, workspaceDir })).toThrow("Set 'workspacesDir'")
		}
		expect(() => configured.assertSession({ sessionDir: '/srv/data/sessions/one/deep' })).toThrow('is not directly in /srv/data/sessions')
	})
})

it("hides the host's record at each place that shows the session directory", async () => {
	const dataDir = await realpath(await mkdtemp(join(tmpdir(), 'roj-layout-')))
	try {
		const sessionDir = join(dataDir, 'sessions/one')
		await mkdir(join(sessionDir, '.events'), { recursive: true })
		await writeFile(join(sessionDir, 'session.log'), 'logged')
		const mounts = await layout({}, { dataDir }).forPreset('a')?.virtualMounts({ sessionDir, workspaceDir: sessionDir }, [])
		expect(mounts?.masks.map((mask) => `${mask.kind} ${mask.path}`).sort()).toEqual([
			'directory /home/user/session/.events',
			'directory /home/user/workspace/.events',
			'file /home/user/session/session.log',
			'file /home/user/workspace/session.log',
		])
	} finally {
		await rm(dataDir, { recursive: true, force: true })
	}
})

describe('sessions of a sandboxed preset', () => {
	let root: string
	let harness: TestHarness | undefined
	const at = (path: string) => join(root, path)
	const start = (preset: Partial<Preset>, options: { workspacesDir?: string; eventStore?: TestHarness['eventStore'] } = {}) =>
		harness = new TestHarness({ presets: [{ ...createTestPreset(), sandboxed: true, ...preset }], ...options })

	beforeEach(async () => {
		root = await realpath(await mkdtemp(join(tmpdir(), 'roj-layout-')))
		for (const path of ['work', 'outside']) await mkdir(at(path))
	})
	afterEach(async () => {
		await harness?.shutdown()
		harness = undefined
		await rm(root, { recursive: true, force: true })
	})

	it('keep a host with a refused configuration from starting', () => {
		expect(() => start({ workspaceDir: '/' })).toThrow(SandboxError)
		expect(() => start({ workspaceDir: '/', sandboxed: false })).not.toThrow()
	})

	it('are not created with a workspace outside the configured places, and leave nothing behind', async () => {
		const sessionId = SessionId('00000000-0000-7000-8000-000000000001')
		const { sessionManager, eventStore } = start({}, { workspacesDir: at('work') })
		const refused = await sessionManager.createSession('test', { sessionId, workspaceDir: at('outside') })
		expect(JSON.stringify(refused)).toContain("Set 'workspacesDir'")
		expect(await eventStore.exists(sessionId)).toBe(false)
		expect((await sessionManager.createSession('test', { sessionId, workspaceDir: at('work/one') })).ok).toBe(true)
	})

	it('are not opened when a directory became a link, but stay readable once closed', async () => {
		const first = start({ workspaceDir: at('work/one') })
		const open = await first.createSession('test')
		const closed = await first.createSession('test')
		await closed.close()
		await rename(at('work/one'), at('moved'))
		await symlink(at('outside'), at('work/one'))

		const second = new TestHarness({ presets: [{ ...createTestPreset({ workspaceDir: at('work/one') }), sandboxed: true }], eventStore: first.eventStore })
		try {
			expect(JSON.stringify(await second.sessionManager.getSession(open.sessionId))).toContain('is reached through a link')
			expect((await second.sessionManager.getSession(closed.sessionId)).ok).toBe(true)
		} finally {
			await second.shutdown()
		}
	})
})
