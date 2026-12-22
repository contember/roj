import { expect, test } from 'bun:test'
import type { ProcessRunner } from '~/platform/process.js'
import { createNodePlatform } from '~/testing/node-platform.js'
import { removeUnpacked } from './unpack.js'

test('reports why a directory cannot be deleted, not that its permissions could not be changed', async () => {
	const platform = createNodePlatform()
	const process: ProcessRunner = {
		...platform.process,
		execFile: async () => {
			throw new Error('chmod failed')
		},
	}
	const fs = {
		...platform.fs,
		rm: async () => {
			throw new Error('EBUSY')
		},
	}
	await expect(removeUnpacked({ fs, process }, '/unpacked')).rejects.toThrow('EBUSY')
})
