/**
 * Bun/Node FileSystem adapter — thin wrapper over `node:fs/promises`.
 *
 * Bun's `node:fs/promises` is a full-fidelity polyfill; this module is thus
 * identical under Bun and Node runtimes.
 */

import * as fsp from 'node:fs/promises'
import type { FileSystem } from '../platform/index.js'
import { canConfine, confineFileSystem } from './confined-fs.js'

/** `FileSystem.exists` over `node:fs/promises`: only a missing path or parent answers false. */
export async function pathExists(path: string): Promise<boolean> {
	try {
		await fsp.access(path)
		return true
	} catch (error) {
		if (error instanceof Error && 'code' in error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) return false
		throw error
	}
}

export function createBunFileSystem(): FileSystem {
	return {
		readFile: ((path: string, encoding?: 'utf-8' | 'utf8') =>
			encoding ? fsp.readFile(path, encoding) : fsp.readFile(path)) as FileSystem['readFile'],

		writeFile: (path, data, options) => fsp.writeFile(path, data, options),
		appendFile: (path, data) => fsp.appendFile(path, data),
		rename: (source, dest) => fsp.rename(source, dest),

		mkdir: async (path, options) => {
			await fsp.mkdir(path, options)
		},

		readdir: ((path: string, options?: { withFileTypes: true }) =>
			options?.withFileTypes
				? fsp.readdir(path, { withFileTypes: true })
				: fsp.readdir(path)) as FileSystem['readdir'],

		stat: (path) => fsp.stat(path),
		lstat: (path) => fsp.lstat(path),
		access: (path, mode) => fsp.access(path, mode),

		unlink: (path) => fsp.unlink(path),
		rm: (path, options) => fsp.rm(path, options),
		cp: async (source, dest, options) => {
			await fsp.cp(source, dest, options)
		},

		open: (path, flags) => fsp.open(path, flags),

		exists: pathExists,

		realpath: (path) => fsp.realpath(path),

		...(canConfine ? { confine: confineFileSystem } : {}),
	}
}
