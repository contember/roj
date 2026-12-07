import { afterEach, beforeEach, expect, test } from 'bun:test'
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createBunFileSystem } from './fs.js'

const fs = createBunFileSystem()
let root: string

beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), 'roj-bun-fs-'))
})

afterEach(async () => {
	await chmod(root, 0o700)
	await rm(root, { recursive: true, force: true })
})

// Root reads through any permission bits, so the failure cannot be produced.
test.skipIf(process.getuid?.() === 0)('exists rejects when the path cannot be checked instead of answering missing', async () => {
	await mkdir(join(root, 'locked'))
	await writeFile(join(root, 'locked', 'file.txt'), 'x')
	await chmod(join(root, 'locked'), 0o000)
	try {
		await expect(fs.exists(join(root, 'locked', 'file.txt'))).rejects.toMatchObject({ code: 'EACCES' })
	} finally {
		await chmod(join(root, 'locked'), 0o700)
	}
	expect(await fs.exists(join(root, 'locked', 'file.txt'))).toBe(true)
})
