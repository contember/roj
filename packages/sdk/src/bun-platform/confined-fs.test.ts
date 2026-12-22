import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, readlink, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { confineFs, type FileSystem } from '~/platform/fs.js'
import { canConfine } from './confined-fs.js'
import { createBunFileSystem } from './fs.js'

/** The code an operation failed with, or `done` when it did not fail. */
async function outcome(operation: Promise<unknown> | undefined): Promise<string> {
	try {
		await operation
		return 'done'
	} catch (error) {
		return error instanceof Error && 'code' in error ? String(error.code) : String(error)
	}
}

describe.skipIf(!canConfine)('confined file system', () => {
	let base: string
	let root: string
	let outside: string
	let outsideFile: string
	let fs: FileSystem
	let strict: FileSystem

	beforeEach(async () => {
		base = await realpath(await mkdtemp(join(tmpdir(), 'roj-confined-')))
		root = join(base, 'root')
		outside = join(base, 'outside')
		outsideFile = join(outside, 'file.txt')
		await mkdir(root)
		await mkdir(outside)
		await writeFile(outsideFile, 'original')
		fs = confineFs(createBunFileSystem(), [root])
		strict = confineFs(createBunFileSystem(), [root], { links: 'refuse' })
	})

	afterEach(async () => {
		await rm(base, { recursive: true, force: true })
	})

	async function expectOutsideUntouched(): Promise<void> {
		expect(await readFile(outsideFile, 'utf-8')).toBe('original')
		expect(await readdir(outside)).toEqual(['file.txt'])
	}

	test('reads, writes and lists files in a root as the plain file system does', async () => {
		const path = join(root, 'a/b/file.txt')
		await fs.mkdir(join(root, 'a/b'), { recursive: true })
		await fs.mkdir(join(root, 'a/b'), { recursive: true })
		await fs.writeFile(path, 'a longer first version')
		await fs.writeFile(path, 'short')
		await fs.appendFile(path, '+more')
		await fs.appendFile(join(root, 'new.log'), 'line\n')

		expect(await fs.readFile(path, 'utf-8')).toBe('short+more')
		expect((await fs.readFile(path)).toString()).toBe('short+more')
		expect(await readFile(join(root, 'new.log'), 'utf-8')).toBe('line\n')
		expect((await fs.stat(path)).size).toBe(10)
		expect(await fs.exists(path)).toBe(true)
		expect(await fs.exists(join(root, 'missing/file'))).toBe(false)
		expect((await fs.readdir(root)).sort()).toEqual(['a', 'new.log'])
		const [entry] = await fs.readdir(join(root, 'a'), { withFileTypes: true })
		expect({ name: entry.name, directory: entry.isDirectory(), parentPath: entry.parentPath }).toEqual({
			name: 'b',
			directory: true,
			parentPath: join(root, 'a'),
		})
		expect(await fs.realpath(path)).toBe(path)

		const handle = await fs.open(path, 'r')
		const buffer = Buffer.alloc(4)
		await handle.read(buffer, 0, 4, 6)
		await handle.close()
		expect(buffer.toString()).toBe('more')

		await fs.rename?.(path, join(root, 'moved.txt'))
		await fs.unlink(join(root, 'moved.txt'))
		await fs.rm(join(root, 'a'), { recursive: true })
		expect(await fs.readdir(root)).toEqual(['new.log'])
	})

	test('creates a missing root', async () => {
		const fresh = join(base, 'x/y')
		await confineFs(createBunFileSystem(), [fresh]).mkdir(join(fresh, 'z'), { recursive: true })
		expect(await readdir(fresh)).toEqual(['z'])
	})

	test('missing files fail with ENOENT, and rm with force ignores them', async () => {
		expect(await outcome(fs.readFile(join(root, 'nope')))).toBe('ENOENT')
		expect(await outcome(fs.writeFile(join(root, 'nope/file'), 'x'))).toBe('ENOENT')
		expect(await outcome(fs.rm(join(root, 'nope')))).toBe('ENOENT')
		await fs.rm(join(root, 'nope'), { force: true })
		await fs.rm(join(root, 'nope/deeper'), { recursive: true, force: true })
	})

	test('no operation follows a file link out of the root', async () => {
		const path = join(root, 'link')
		await symlink(outsideFile, path)
		for (const target of [fs, strict]) {
			expect(await outcome(target.writeFile(path, 'x'))).toBe('EACCES')
			expect(await outcome(target.appendFile(path, 'x'))).toBe('EACCES')
			expect(await outcome(target.readFile(path))).toBe('EACCES')
			expect(await outcome(target.stat(path))).toBe('EACCES')
			expect(await outcome(target.exists(path))).toBe('EACCES')
			expect(await outcome(target.access(path))).toBe('EACCES')
			expect(await outcome(target.realpath(path))).toBe('EACCES')
			expect(await outcome(target.open(path, 'r'))).toBe('EACCES')
			// The link itself is an entry of the root like any other.
			expect((await target.lstat(path)).isSymbolicLink()).toBe(true)
		}
		await fs.unlink(path)
		expect(await readdir(root)).toEqual([])
		await expectOutsideUntouched()
	})

	test('no operation follows a directory link out of the root', async () => {
		await symlink(outside, join(root, 'link'))
		await writeFile(join(root, 'own.txt'), 'own')
		const path = join(root, 'link/file.txt')
		for (const target of [fs, strict]) {
			expect(await outcome(target.writeFile(path, 'x'))).toBe('EACCES')
			expect(await outcome(target.writeFile(join(root, 'link/new.txt'), 'x'))).toBe('EACCES')
			expect(await outcome(target.readFile(path))).toBe('EACCES')
			expect(await outcome(target.lstat(path))).toBe('EACCES')
			expect(await outcome(target.readdir(join(root, 'link')))).toBe('EACCES')
			expect(await outcome(target.mkdir(join(root, 'link/new')))).toBe('EACCES')
			expect(await outcome(target.mkdir(join(root, 'link/new/deep'), { recursive: true }))).toBe('EACCES')
			expect(await outcome(target.unlink(path))).toBe('EACCES')
			expect(await outcome(target.rm(path, { force: true }))).toBe('EACCES')
			expect(await outcome(target.rename?.(join(root, 'own.txt'), join(root, 'link/own.txt')))).toBe('EACCES')
			expect(await outcome(target.rename?.(path, join(root, 'moved.txt')))).toBe('EACCES')
			expect(await outcome(target.cp(path, join(root, 'copy.txt')))).toBe('EACCES')
			expect(await outcome(target.cp(join(root, 'own.txt'), join(root, 'link/own.txt')))).toBe('EACCES')
		}
		await expectOutsideUntouched()
	})

	test('does not create the target of a link that leads nowhere', async () => {
		await symlink(join(outside, 'created.txt'), join(root, 'link'))
		expect(await outcome(fs.writeFile(join(root, 'link'), 'x'))).toBe('EACCES')
		expect(await outcome(fs.appendFile(join(root, 'link'), 'x'))).toBe('EACCES')
		expect(await outcome(fs.mkdir(join(root, 'link'), { recursive: true }))).toBe('ENOENT')
		await expectOutsideUntouched()
	})

	test('a link that stays in a root is followed, unless links are refused', async () => {
		await mkdir(join(root, 'real'))
		await writeFile(join(root, 'real/file.txt'), 'x')
		await symlink('real', join(root, 'dir'))

		await fs.writeFile(join(root, 'dir/file.txt'), 'through')
		expect(await readFile(join(root, 'real/file.txt'), 'utf-8')).toBe('through')
		expect(await outcome(strict.writeFile(join(root, 'dir/file.txt'), 'x'))).toBe('EACCES')
		expect(await outcome(strict.writeFile(join(root, 'dir/new.txt'), 'x'))).toBe('EACCES')
		expect(await outcome(strict.readFile(join(root, 'dir/file.txt')))).toBe('EACCES')
		expect(await outcome(strict.mkdir(join(root, 'dir'), { recursive: true }))).toBe('EACCES')
	})

	test('a root that is a link is trusted, one that lies in another root is not', async () => {
		const alias = join(base, 'alias')
		await mkdir(join(base, 'data'))
		await symlink('data', alias)
		await confineFs(createBunFileSystem(), [alias], { links: 'refuse' }).writeFile(join(alias, 'ok.txt'), 'ok')
		expect(await readFile(join(base, 'data/ok.txt'), 'utf-8')).toBe('ok')

		await symlink(outside, join(root, 'inner'))
		const nested = confineFs(createBunFileSystem(), [join(root, 'inner'), root])
		expect(await outcome(nested.writeFile(join(root, 'inner/new.txt'), 'x'))).toBe('EACCES')
		expect(await outcome(nested.mkdir(join(root, 'inner'), { recursive: true }))).toBe('EACCES')
		await expectOutsideUntouched()
	})

	test('refuses paths outside the roots', async () => {
		expect(await outcome(fs.writeFile(outsideFile, 'x'))).toBe('EACCES')
		expect(await outcome(fs.writeFile(join(root, '../outside/new.txt'), 'x'))).toBe('EACCES')
		expect(await outcome(fs.mkdir(join(outside, 'dir'), { recursive: true }))).toBe('EACCES')
		expect(await outcome(fs.mkdir(join(base, 'root-sibling'), { recursive: true }))).toBe('EACCES')
		await expectOutsideUntouched()
	})

	test('removing a tree removes the links in it, not what they lead to', async () => {
		await mkdir(join(root, 'tree/sub'), { recursive: true })
		await symlink(outside, join(root, 'tree/sub/link'))
		await fs.rm(join(root, 'tree'), { recursive: true })
		expect(await readdir(root)).toEqual([])
		await expectOutsideUntouched()
	})

	test('rejects a pipe instead of waiting for its other end', async () => {
		const pipe = join(root, 'pipe')
		expect(Bun.spawnSync(['mkfifo', pipe]).exitCode).toBe(0)
		expect(await outcome(fs.readFile(pipe))).toBe('EINVAL')
		expect(await outcome(fs.appendFile(pipe, 'x'))).toBe('EINVAL')
	})

	test('copies a tree with modes and links, replacing entries rather than writing through them', async () => {
		const source = join(base, 'source')
		await mkdir(join(source, 'sub'), { recursive: true })
		await writeFile(join(source, 'run.sh'), 'new')
		await chmod(join(source, 'run.sh'), 0o755)
		await writeFile(join(source, 'readonly'), 'new')
		await writeFile(join(source, 'linked'), 'new')
		await writeFile(join(source, 'sub/deep'), 'deep')
		await symlink('run.sh', join(source, 'alias'))
		await chmod(join(source, 'sub'), 0o700)
		const dest = join(root, 'dest')
		await mkdir(dest)
		await writeFile(join(dest, 'readonly'), 'old', { mode: 0o444 })
		await symlink(outsideFile, join(dest, 'linked'))

		await confineFs(createBunFileSystem(), [source, root]).cp(source, dest, { recursive: true, force: true })

		expect((await stat(join(dest, 'run.sh'))).mode & 0o777).toBe(0o755)
		expect((await stat(join(dest, 'sub'))).mode & 0o777).toBe(0o700)
		expect(await readFile(join(dest, 'readonly'), 'utf-8')).toBe('new')
		expect(await readFile(join(dest, 'linked'), 'utf-8')).toBe('new')
		expect((await lstat(join(dest, 'linked'))).isSymbolicLink()).toBe(false)
		expect(await readFile(join(dest, 'sub/deep'), 'utf-8')).toBe('deep')
		expect(await readlink(join(dest, 'alias'))).toBe('run.sh')
		await expectOutsideUntouched()
	})

	test('refuses to copy something onto itself or into itself', async () => {
		await mkdir(join(root, 'dir'))
		await writeFile(join(root, 'dir/a'), 'kept')
		await symlink('dir', join(root, 'link'))
		for (const [source, dest] of [['dir/a', 'dir/a'], ['dir/a', 'link/a'], ['dir', 'dir/copy'], ['dir', 'dir'], ['dir', 'link/new/copy']]) {
			expect(await outcome(fs.cp(join(root, source), join(root, dest), { recursive: true, force: true }))).toBe('EINVAL')
		}
		// A root that does not exist yet, under a name outside the other root that leads into it.
		const alias = join(base, 'alias')
		await symlink(join(root, 'dir'), alias)
		const missingRoot = confineFs(createBunFileSystem(), [join(root, 'dir'), join(alias, 'new')])
		expect(await outcome(missingRoot.cp(join(root, 'dir'), join(alias, 'new'), { recursive: true }))).toBe('EINVAL')
		expect(await readdir(join(root, 'dir'))).toEqual(['a'])
		expect(await readFile(join(root, 'dir/a'), 'utf-8')).toBe('kept')
	})

	test('does not remove a root', async () => {
		await writeFile(join(root, 'a'), 'kept')
		expect(await outcome(fs.rm(root, { recursive: true, force: true }))).toBe('EACCES')
		expect(await readdir(root)).toEqual(['a'])
	})

	test('creates files and directories with the mode asked for', async () => {
		await fs.mkdir(join(root, 'private/sub'), { recursive: true, mode: 0o700 })
		await fs.writeFile(join(root, 'private/run.sh'), 'x', { mode: 0o700 })
		for (const path of ['private', 'private/sub', 'private/run.sh']) {
			expect((await stat(join(root, path))).mode & 0o777).toBe(0o700)
		}
	})

	test('a copy without force keeps what is there, and a directory needs recursive', async () => {
		await writeFile(join(root, 'a'), 'new')
		await writeFile(join(root, 'b'), 'old')
		await fs.cp(join(root, 'a'), join(root, 'b'), { force: false })
		expect(await readFile(join(root, 'b'), 'utf-8')).toBe('old')
		await mkdir(join(root, 'dir'))
		expect(await outcome(fs.cp(join(root, 'dir'), join(root, 'dir2')))).toBe('EINVAL')
	})

	test('concurrent appends to a new file keep every line', async () => {
		const path = join(root, 'log')
		await Promise.all(Array.from({ length: 40 }, (_, i) => fs.appendFile(path, `${i}\n`)))
		expect((await readFile(path, 'utf-8')).trim().split('\n')).toHaveLength(40)
	})

	test('a reserved path is off limits by name, through a link and as an entry', async () => {
		await mkdir(join(root, 'record'))
		await writeFile(join(root, 'record/log'), 'original')
		await symlink('record', join(root, 'link'))
		const limited = confineFs(createBunFileSystem(), [root], { reserved: [join(root, 'record')] })
		for (const operation of [
			() => limited.readFile(join(root, 'record/log')),
			() => limited.appendFile(join(root, 'link/log'), 'x'),
			() => limited.writeFile(join(root, 'link/new'), 'x'),
			() => limited.readdir(join(root, 'link')),
			() => limited.unlink(join(root, 'record/log')),
			() => limited.rm(join(root, 'record'), { recursive: true }),
			() => limited.rename?.(join(root, 'record'), join(root, 'moved')),
			() => limited.rename?.(join(root, 'link'), join(root, 'record')),
		]) expect(await outcome(operation())).toBe('EACCES')
		expect(await readdir(join(root, 'record'))).toEqual(['log'])
		expect(await readFile(join(root, 'record/log'), 'utf-8')).toBe('original')
		await limited.writeFile(join(root, 'record-notes'), 'x')
		await limited.unlink(join(root, 'link'))
	})

	test('holds while a link keeps changing its target', async () => {
		const dir = join(root, 'dir')
		await mkdir(join(root, 'real'))
		await symlink('real', dir)
		// A rename changes the target in one step.
		const swap = `cd '${root}' && while :; do ln -s '${outside}' next; mv -T next dir; ln -s real next; mv -T next dir; done`
		const swapper = Bun.spawn(['sh', '-c', swap], { stdout: 'ignore', stderr: 'ignore' })
		const outcomes = new Set<string>()
		try {
			// The number of rounds that meet the link depends on the load of the machine.
			const deadline = Date.now() + 45_000
			for (let i = 0; i < 3000 || (!outcomes.has('EACCES') && Date.now() < deadline); i++) {
				outcomes.add(await outcome(fs.appendFile(join(dir, 'file.txt'), 'x')))
				outcomes.add(await outcome(fs.writeFile(join(dir, `new-${i % 50}`), 'x')))
				outcomes.add(await outcome(fs.mkdir(join(dir, `dir-${i % 50}`), { recursive: true })))
			}
		} finally {
			swapper.kill()
			await swapper.exited
		}
		// Both prove that the swap really interleaved with the writes.
		expect(outcomes).toContain('done')
		expect(outcomes).toContain('EACCES')
		await expectOutsideUntouched()
	}, 60_000)
})
