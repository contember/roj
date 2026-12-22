import { expect, it } from 'bun:test'
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { ConsoleLogger } from '@roj-ai/sdk'
import { GitInstanceFs } from './git-instance-fs.js'

it('does not run hooks or the file system monitor of the repository', async () => {
	const dataPath = await mkdtemp(join(tmpdir(), 'roj-git-instance-'))
	try {
		const gitFs = new GitInstanceFs(dataPath, new ConsoleLogger({ level: 'error' }))
		await gitFs.initInstance('one')
		const hooks = join(gitFs.repoDir('one'), 'hooks')
		await mkdir(hooks, { recursive: true })
		await writeFile(join(hooks, 'post-checkout'), `#!/bin/sh\ntouch '${dataPath}/ran'\n`)
		await chmod(join(hooks, 'post-checkout'), 0o755)
		await promisify(execFile)('git', ['-C', gitFs.repoDir('one'), 'config', 'core.fsmonitor', join(hooks, 'post-checkout')])
		expect(existsSync(await gitFs.addSessionWorktree('one', 'session'))).toBe(true)
		expect(existsSync(join(dataPath, 'ran'))).toBe(false)
	} finally {
		await rm(dataPath, { recursive: true, force: true })
	}
})
