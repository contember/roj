import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import * as fs from 'node:fs'
import { tmpdir } from 'node:os'
import * as path from 'node:path'
import type { FileSystem } from '~/platform/fs.js'
import { createNodeFileSystem } from '~/testing/node-platform.js'
import { SessionFileStore, toAgentPath } from './file-store.js'

let base: string
let root: string
let workspace: string
let outside: string
let store: SessionFileStore

beforeEach(() => {
	base = fs.mkdtempSync(path.join(tmpdir(), 'roj-file-store-'))
	root = path.join(base, 'session')
	workspace = path.join(base, 'workspace')
	outside = path.join(base, 'outside')
	for (const dir of [root, workspace, outside]) fs.mkdirSync(dir, { recursive: true })
	fs.writeFileSync(path.join(root, 'inside.txt'), 'inside')
	fs.writeFileSync(path.join(outside, 'secret.txt'), 'secret')
	store = new SessionFileStore(root, undefined, false, createNodeFileSystem(), 'session')
})

afterEach(() => {
	fs.rmSync(base, { recursive: true, force: true })
})

describe('SessionFileStore path containment', () => {
	it('reads through a link whose target stays inside the root', async () => {
		fs.symlinkSync(path.join(root, 'inside.txt'), path.join(root, 'link.txt'))

		const result = await store.read('link.txt')
		expect(result).toEqual({ ok: true, value: 'inside' })
	})

	it('reads through a linked directory inside the root', async () => {
		fs.mkdirSync(path.join(root, 'pkg'))
		fs.writeFileSync(path.join(root, 'pkg', 'index.js'), 'module')
		fs.mkdirSync(path.join(root, 'node_modules'))
		fs.symlinkSync(path.join(root, 'pkg'), path.join(root, 'node_modules', 'dep'))

		const result = await store.read('node_modules/dep/index.js')
		expect(result).toEqual({ ok: true, value: 'module' })
	})

	it('writes through a link whose target stays inside the root', async () => {
		fs.symlinkSync(path.join(root, 'inside.txt'), path.join(root, 'link.txt'))

		const result = await store.write('link.txt', 'rewritten')
		expect(result.ok).toBe(true)
		expect(fs.readFileSync(path.join(root, 'inside.txt'), 'utf-8')).toBe('rewritten')
	})

	it('rejects reading through a link that points outside the root', async () => {
		fs.symlinkSync(path.join(outside, 'secret.txt'), path.join(root, 'escape.txt'))

		const result = await store.read('escape.txt')
		expect(result.ok).toBe(false)
		expect(result.ok ? '' : result.error).toContain('outside allowed directories')
	})

	it('rejects writing through a directory link that points outside the root', async () => {
		fs.symlinkSync(outside, path.join(root, 'escape'))

		const result = await store.write('escape/planted.txt', 'payload')
		expect(result.ok).toBe(false)
		expect(fs.existsSync(path.join(outside, 'planted.txt'))).toBe(false)
	})

	it('rejects listing a linked directory that points outside the root', async () => {
		fs.symlinkSync(outside, path.join(root, 'escape'))

		const result = await store.list('escape')
		expect(result.ok).toBe(false)
	})

	it('allows writing a new file under a path that does not exist yet', async () => {
		const result = await store.write('nested/deep/new.txt', 'created')
		expect(result.ok).toBe(true)
		expect(fs.readFileSync(path.join(root, 'nested', 'deep', 'new.txt'), 'utf-8')).toBe('created')
	})

	it('reports a link to a file as a file', async () => {
		fs.symlinkSync(path.join(root, 'inside.txt'), path.join(root, 'link.txt'))

		const result = await store.stat('link.txt')
		expect(result.ok && result.value.type).toBe('file')
	})

	it('rejects an agent path that escapes through a link in full scope', async () => {
		fs.symlinkSync(path.join(outside, 'secret.txt'), path.join(root, 'escape.txt'))
		const fullStore = new SessionFileStore(root, undefined, false, createNodeFileSystem())

		const result = await fullStore.read(path.join(root, 'escape.txt'))
		expect(result.ok).toBe(false)
	})

	it('keeps a scoped sub-store inside the root it was carved out of', async () => {
		fs.mkdirSync(path.join(root, 'sub'))
		fs.symlinkSync(path.join(outside, 'secret.txt'), path.join(root, 'sub', 'escape.txt'))

		const result = await store.scoped('sub').read('escape.txt')
		expect(result.ok).toBe(false)
	})

	it('returns a contained path for a caller that reaches the filesystem itself', async () => {
		fs.symlinkSync(path.join(outside, 'secret.txt'), path.join(root, 'escape.txt'))

		expect(await store.containedPath('inside.txt')).toEqual({ ok: true, value: path.join(root, 'inside.txt') })
		expect((await store.containedPath('escape.txt')).ok).toBe(false)
	})
})

describe('SessionFileStore across both of its roots', () => {
	function bothRoots(): SessionFileStore {
		return new SessionFileStore(root, workspace, false, createNodeFileSystem())
	}

	it('allows a workspace link whose target is in the session root', async () => {
		fs.symlinkSync(path.join(root, 'inside.txt'), path.join(workspace, 'data.csv'))

		const result = await bothRoots().read(path.join(workspace, 'data.csv'))
		expect(result).toEqual({ ok: true, value: 'inside' })
	})

	it('allows a session link whose target is in the workspace root', async () => {
		fs.writeFileSync(path.join(workspace, 'built.txt'), 'built')
		fs.symlinkSync(path.join(workspace, 'built.txt'), path.join(root, 'built.link'))

		const result = await bothRoots().read(path.join(root, 'built.link'))
		expect(result).toEqual({ ok: true, value: 'built' })
	})

	it('still rejects a link that leaves both roots', async () => {
		fs.symlinkSync(path.join(outside, 'secret.txt'), path.join(workspace, 'escape.txt'))

		const result = await bothRoots().read(path.join(workspace, 'escape.txt'))
		expect(result.ok).toBe(false)
	})
})

describe('SessionFileStore on a link it cannot resolve', () => {
	it('refuses to write through one, and does not create its target', async () => {
		// The guard the required `lstat` exists for: without it the path reads as
		// missing, the write follows the link, and the file lands outside the root.
		fs.symlinkSync(path.join(outside, 'planted.txt'), path.join(root, 'dangling.txt'))

		const result = await store.write('dangling.txt', 'payload')
		expect(result.ok).toBe(false)
		expect(result.ok ? '' : result.error).toContain('cannot be resolved')
		expect(fs.existsSync(path.join(outside, 'planted.txt'))).toBe(false)
	})

	it('removes it, because unlink acts on the link and not its target', async () => {
		fs.symlinkSync(path.join(root, 'gone.txt'), path.join(root, 'dangling.txt'))

		expect(await store.remove('dangling.txt')).toEqual({ ok: true, value: undefined })
		expect(fs.existsSync(path.join(root, 'dangling.txt'))).toBe(false)
	})

	it('reports it as absent rather than as an error', async () => {
		fs.symlinkSync(path.join(root, 'gone.txt'), path.join(root, 'dangling.txt'))

		expect(await store.exists('dangling.txt')).toEqual({ ok: true, value: false })
	})

	it('still refuses to remove one reached through a directory link that leaves the root', async () => {
		fs.symlinkSync(outside, path.join(root, 'escape'))

		const result = await store.remove('escape/secret.txt')
		expect(result.ok).toBe(false)
		expect(fs.existsSync(path.join(outside, 'secret.txt'))).toBe(true)
	})
})

describe('SessionFileStore.scoped with its own root', () => {
	it('refuses a link to a sibling that the parent store may touch', async () => {
		fs.mkdirSync(path.join(root, 'a'))
		fs.mkdirSync(path.join(root, 'b'))
		fs.writeFileSync(path.join(root, 'b/file.txt'), 'b')
		fs.symlinkSync(path.join(root, 'b'), path.join(root, 'a/link'))

		const own = store.scoped('a', { ownRoot: true })
		expect((await own.read('link/file.txt')).ok).toBe(false)
		expect((await own.scoped('link').write('new.txt', 'x')).ok).toBe(false)
		expect((await own.scoped('sub').write('new.txt', 'x')).ok).toBe(true)
		expect((await store.scoped('a').read('link/file.txt')).ok).toBe(true)
		expect(fs.readdirSync(path.join(root, 'b'))).toEqual(['file.txt'])
	})
})

describe("SessionFileStore and the host's record of the session", () => {
	const outsideError = (file: string) => ({ ok: false, error: `Path '${file}' resolves outside allowed directories` })

	beforeEach(() => {
		fs.mkdirSync(path.join(root, '.events'))
		fs.writeFileSync(path.join(root, '.events/events.jsonl'), 'recorded')
		fs.writeFileSync(path.join(root, 'session.log'), 'recorded')
		fs.mkdirSync(path.join(root, 'sub'))
		fs.symlinkSync('.events', path.join(root, 'link'))
		fs.symlinkSync('../.events', path.join(root, 'sub/link'))
	})

	it('refuses it by name, through a link and in a sub-store', async () => {
		for (const file of ['.events/events.jsonl', 'link/events.jsonl', 'sub/link/events.jsonl', 'session.log']) {
			expect<unknown>(await store.read(file)).toEqual(outsideError(file))
			expect<unknown>(await store.write(file, 'x')).toEqual(outsideError(file))
			expect((await store.remove(file)).ok).toBe(false)
		}
		expect<unknown>(await store.scoped('sub').read('link/events.jsonl')).toEqual(outsideError('link/events.jsonl'))
		expect(fs.readFileSync(path.join(root, '.events/events.jsonl'), 'utf-8')).toBe('recorded')
		expect(fs.readFileSync(path.join(root, 'session.log'), 'utf-8')).toBe('recorded')
	})

	it('leaves it out of listings', async () => {
		const listed = await store.list('', { maxDepth: 5 })
		if (!listed.ok) throw new Error(listed.error)
		expect(listed.value.map((entry) => entry.name).sort()).toEqual(['inside.txt', 'link', 'sub', 'sub/link'])
	})

	it.skipIf(process.platform !== 'linux')('refuses it when a directory turns into a link after the check', async () => {
		const node = createNodeFileSystem()
		const swapped = path.join(root, 'swapped')
		fs.mkdirSync(swapped)
		const swapping: FileSystem = {
			...node,
			realpath: async (target) => {
				const real = await node.realpath(target)
				if (target === swapped) {
					fs.rmdirSync(swapped)
					fs.symlinkSync('.events', swapped)
				}
				return real
			},
		}
		const result = await new SessionFileStore(root, undefined, false, swapping, 'session').write('swapped/new.jsonl', 'x')
		expect(result.ok).toBe(false)
		expect(fs.readdirSync(path.join(root, '.events'))).toEqual(['events.jsonl'])
	})
})

describe('SessionFileStore atomic write', () => {
	/** A slow disk lets a reader in while a write is half done. */
	function halvingFileSystem(options: { rename: boolean }): { fs: FileSystem; midWrite: () => Promise<void>; finish: () => void } {
		const node = createNodeFileSystem()
		let reachedMidWrite: () => void = () => {}
		const midWrite = new Promise<void>((resolve) => { reachedMidWrite = resolve })
		let finish: () => void = () => {}
		const finished = new Promise<void>((resolve) => { finish = resolve })
		const writeFile = async (target: string, data: string | Uint8Array): Promise<void> => {
			const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : data
			await node.writeFile(target, bytes.subarray(0, bytes.length / 2))
			reachedMidWrite()
			await finished
			await node.writeFile(target, bytes)
		}
		return { fs: { ...node, confine: undefined, writeFile, rename: options.rename ? node.rename : undefined }, midWrite: () => midWrite, finish }
	}

	it('lets a concurrent read see the old content or the new, never a partial write', async () => {
		fs.writeFileSync(path.join(root, 'meta.json'), '{"status":"processing"}')
		const halving = halvingFileSystem({ rename: true })
		const atomicStore = new SessionFileStore(root, undefined, false, halving.fs, 'session')

		const writing = atomicStore.write('meta.json', '{"status":"ready"}', { atomic: true })
		await halving.midWrite()
		expect(await atomicStore.read('meta.json')).toEqual({ ok: true, value: '{"status":"processing"}' })
		halving.finish()

		expect((await writing).ok).toBe(true)
		expect(await atomicStore.read('meta.json')).toEqual({ ok: true, value: '{"status":"ready"}' })
		expect(fs.readdirSync(root).sort()).toEqual(['inside.txt', 'meta.json'])
	})

	it('leaves no pending file behind when the rename fails', async () => {
		const node = createNodeFileSystem()
		const failing = new SessionFileStore(root, undefined, false, {
			...node,
			confine: undefined,
			rename: async () => { throw new Error('rename refused') },
		}, 'session')

		expect((await failing.write('meta.json', '{}', { atomic: true })).ok).toBe(false)
		expect(fs.readdirSync(root)).toEqual(['inside.txt'])
	})

	it('refuses an atomic write whose directory is outside the root, though its link points back inside', async () => {
		fs.symlinkSync(outside, path.join(root, 'link'))
		fs.symlinkSync(path.join(root, 'inside.txt'), path.join(outside, 'meta.json'))

		const result = await store.write('link/meta.json', 'replaced', { atomic: true })
		expect(result.ok).toBe(false)
		expect(fs.readdirSync(outside).sort()).toEqual(['meta.json', 'secret.txt'])
		expect(fs.lstatSync(path.join(outside, 'meta.json')).isSymbolicLink()).toBe(true)
		expect(fs.readFileSync(path.join(root, 'inside.txt'), 'utf8')).toBe('inside')
	})

	it('writes in place on a platform without rename', async () => {
		const halving = halvingFileSystem({ rename: false })
		halving.finish()
		const inPlace = new SessionFileStore(root, undefined, false, halving.fs, 'session')

		expect((await inPlace.write('meta.json', '{"status":"ready"}', { atomic: true })).ok).toBe(true)
		expect(fs.readFileSync(path.join(root, 'meta.json'), 'utf8')).toBe('{"status":"ready"}')
	})
})

describe('toAgentPath', () => {
	it('names a workspace configured by a relative path', () => {
		const environment = { sandboxed: true, sessionDir: '/data/sessions/s1', workspaceDir: './workspace' }
		expect(toAgentPath('./workspace', environment)).toBe('/home/user/workspace')
		expect(toAgentPath('./workspace', { ...environment, sandboxed: false })).toBe('./workspace')
	})
})
