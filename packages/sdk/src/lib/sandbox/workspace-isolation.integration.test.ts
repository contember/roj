/**
 * What a sandboxed session's own processes can reach: a service, a post-inject command and a program that the
 * workspace's git configuration names must all find neither the host's processes nor its home directory.
 */

import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test'
import { type ChildProcess, spawn } from 'node:child_process'
import { chmod, mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir, userInfo } from 'node:os'
import { join } from 'node:path'
import z from 'zod/v4'
import { contentToString } from '~/core/llm/llm-log-types.js'
import { MockLLMProvider } from '~/core/llm/mock.js'
import type { SessionPluginConfig } from '~/core/plugins/plugin-builder.js'
import { selectPluginState } from '~/core/sessions/reducer.js'
import { ToolCallId } from '~/core/tools/schema.js'
import { silentLogger } from '~/lib/logger/logger.js'
import { gitStatusPlugin } from '~/plugins/git-status/index.js'
import { postInjectRules } from '~/plugins/resources/post-inject.js'
import { resourcesPlugin } from '~/plugins/resources/plugin.js'
import { servicePlugin } from '~/plugins/services/plugin.js'
import { PortPool } from '~/plugins/services/port-pool.js'
import type { ServiceConfig } from '~/plugins/services/schema.js'
import { type ExtraBind, shellPlugin } from '~/plugins/shell/plugin.js'
import { createTestPreset, TestHarness } from '~/testing/index.js'
import { createNodePlatform } from '~/testing/node-platform.js'
import { createSandboxedEnvironment } from '~/testing/sandboxed-environment.js'
import { prepareWorkspaceCommand } from './workspace-command.js'

function sandboxUsable(): boolean {
	try {
		return Bun.spawnSync(['bwrap', '--dev-bind', '/', '/', '--unshare-all', 'true']).success
	} catch {
		return false
	}
}

const usable = sandboxUsable()
const runIt = it.skipIf(!usable && process.env.ROJ_REQUIRE_SANDBOX !== '1')

/** How long the host process sleeps: a number no other process has on its command line. */
const MARKER = `61.${process.pid}`
const platform = createNodePlatform()
const run = platform.process
const git = (cwd: string, ...args: string[]) =>
	run.execFile('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args], { cwd })

let root: string
let home: string
let workspaceDir: string
let hostProcess: ChildProcess
let harness: TestHarness | undefined
const originalHome = process.env.HOME

/** Writes what the command found: the host process, the host's file, whether its home is writable. */
const probe = (output: string) =>
	[
		'#!/bin/sh',
		`{ echo "hostprocess=$(cat /proc/[0-9]*/cmdline 2>/dev/null | tr '\\0' ' ' | grep -c '[s]leep ${MARKER} ')"`,
		`echo "hostfile=$(cat '${join(home, 'host.log')}' 2>/dev/null || echo none)"`,
		`echo "homewrite=$(echo x > '${home}/from-command' && echo ok)"; } > '${join(workspaceDir, output)}'`,
	].join('\n')

beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), 'roj-isolation-'))
	home = join(root, 'home')
	workspaceDir = join(home, 'workspace')
	await mkdir(workspaceDir, { recursive: true })
	await writeFile(join(home, 'host.log'), 'host-only')
	process.env.HOME = home
	hostProcess = spawn('sleep', [MARKER], { stdio: 'ignore' })
})

afterEach(async () => {
	await harness?.shutdown()
	harness = undefined
	hostProcess.kill()
	if (originalHome === undefined) delete process.env.HOME
	else process.env.HOME = originalHome
	await rm(root, { recursive: true, force: true })
})

async function startSession(sandboxed: boolean, plugins: SessionPluginConfig[], services: string[] = [], extraBinds?: ExtraBind[]) {
	harness = new TestHarness({
		presets: [{
			...createTestPreset({ workspaceDir, plugins: [...plugins, shellPlugin.configure({ cwd: '/tmp', extraBinds })], orchestratorPlugins: services.length > 0 ? [servicePlugin.configureAgent({ services })] : [] }),
			sandboxed,
		}],
		llmProvider: MockLLMProvider.withFixedResponse({ content: 'Ok', toolCalls: [] }),
		systemPlugins: [servicePlugin, resourcesPlugin, gitStatusPlugin, shellPlugin],
	})
	return await harness.createSession('test')
}

async function inject(session: Awaited<ReturnType<typeof startSession>>) {
	const fileBuffer = Buffer.from('x')
	return await session.callPluginMethod('resources.inject', {
		sessionId: String(session.sessionId), filename: 'a.txt', mimeType: 'text/plain', size: fileBuffer.length, fileBuffer,
	})
}

async function sandboxedEnvironment(binds: readonly ExtraBind[] = []) {
	const environment = createSandboxedEnvironment(platform.fs, { dataDir: join(root, 'data'), sessionId: 'session', workspaceDir, binds })
	await mkdir(environment.sessionDir, { recursive: true })
	return environment
}

/** Runs a shell line the way post-inject commands run, without a session around it. */
async function confinedShell(script: string, binds?: readonly ExtraBind[]) {
	const prepared = await prepareWorkspaceCommand({ file: '/bin/sh', args: ['-c', script], network: true }, await sandboxedEnvironment(binds))
	return (await run.execFile(prepared.file, prepared.args, { env: prepared.env, cwd: workspaceDir })).stdout
}

async function readReport(name: string): Promise<string> {
	for (let attempt = 0; attempt < 100; attempt++) {
		const content = await readFile(join(workspaceDir, name), 'utf-8').catch(() => '')
		if (content.includes('homewrite=')) return content
		await Bun.sleep(50)
	}
	throw new Error(`No report ${name}`)
}

const ISOLATED = 'hostprocess=0\nhostfile=none\nhomewrite=ok\n'
const EXPOSED = 'hostprocess=1\nhostfile=host-only\nhomewrite=ok\n'

describe('workspace process isolation', () => {
	for (const [sandboxed, expected] of [[true, ISOLATED], [false, EXPOSED]] as const) {
		const label = sandboxed ? 'sandboxed' : 'unsandboxed (the probe itself works)'

		runIt(`${label}: service`, async () => {
			await writeFile(join(workspaceDir, 'probe.sh'), probe('service.txt'))
			const service: ServiceConfig = { type: 'probe', description: 'probe', command: 'sh probe.sh; echo READY; sleep 60', readyPattern: 'READY' }
			const session = await startSession(sandboxed, [servicePlugin.configure({ services: [service], portPool: new PortPool() })], ['probe'])
			expect((await session.callPluginMethod('services.start', { serviceType: 'probe', waitForReady: true })).ok).toBe(true)
			expect(await readReport('service.txt')).toBe(expected)
		})

		runIt(`${label}: post-inject command`, async () => {
			await writeFile(join(workspaceDir, 'probe.sh'), probe('inject.txt'))
			const rules = postInjectRules([{ run: ['sh', 'probe.sh'], continueOnError: false }])
			const session = await startSession(sandboxed, [resourcesPlugin.configure({ postInject: rules })])
			expect((await inject(session)).ok).toBe(true)
			expect(await readReport('inject.txt')).toBe(expected)
		})

		runIt(`${label}: program named by the workspace's git configuration`, async () => {
			await git(workspaceDir, 'init', '-q', '-b', 'main')
			await git(workspaceDir, 'commit', '-q', '--allow-empty', '-m', 'first')
			await writeFile(join(workspaceDir, 'probe.sh'), probe('git.txt'))
			await chmod(join(workspaceDir, 'probe.sh'), 0o755)
			await git(workspaceDir, 'config', 'core.fsmonitor', join(workspaceDir, 'probe.sh'))
			await startSession(sandboxed, [])
			expect(await readReport('git.txt')).toBe(expected)
		})
	}

	runIt("sandboxed: git polling has no network", async () => {
		await git(workspaceDir, 'init', '-q', '-b', 'main')
		await git(workspaceDir, 'commit', '-q', '--allow-empty', '-m', 'first')
		const script = join(workspaceDir, 'probe.sh')
		await writeFile(script, `#!/bin/sh\ntail -n +3 /proc/net/dev | cut -d: -f1 | tr -d ' ' > '${workspaceDir}/net.tmp'\nmv '${workspaceDir}/net.tmp' '${workspaceDir}/net.txt'\n`)
		await chmod(script, 0o755)
		await git(workspaceDir, 'config', 'core.fsmonitor', script)
		const session = await startSession(true, [])
		await session.callPluginMethod('git-status.refresh', {})
		expect(await readFile(join(workspaceDir, 'net.txt'), 'utf-8')).toBe('lo\n')
	})

	runIt('sandboxed: a service still handles SIGTERM and leaves no descendant behind after a stop', async () => {
		const service: ServiceConfig = {
			type: 'graceful',
			description: 'graceful',
			command: `trap 'sleep 0.3; echo done > stopped.txt; exit 0' TERM; setsid sh -c 'while :; do date +%s%N > beat.txt; sleep 0.05; done' & until [ -s beat.txt ]; do sleep 0.01; done; echo READY; while :; do sleep 0.05; done`,
			readyPattern: 'READY',
			gracefulStopMs: 1000,
		}
		const session = await startSession(true, [servicePlugin.configure({ services: [service], portPool: new PortPool() })], ['graceful'])
		expect((await session.callPluginMethod('services.start', { serviceType: 'graceful', waitForReady: true })).ok).toBe(true)
		expect((await session.callPluginMethod('services.stop', { serviceType: 'graceful' })).ok).toBe(true)
		expect(await readFile(join(workspaceDir, 'stopped.txt'), 'utf-8')).toBe('done\n')
		// A descendant that left the process group dies with the PID namespace.
		const beat = await readFile(join(workspaceDir, 'beat.txt'), 'utf-8')
		await Bun.sleep(300)
		expect(await readFile(join(workspaceDir, 'beat.txt'), 'utf-8')).toBe(beat)
	})

	runIt('sandboxed: git status of a worktree reads the repository it is bound to', async () => {
		const project = join(home, 'project')
		await mkdir(project)
		await git(project, 'init', '-q', '-b', 'main')
		await git(project, 'commit', '-q', '--allow-empty', '-m', 'first')
		await git(project, 'worktree', 'add', '-q', '-b', 'work', workspaceDir)
		await git(workspaceDir, 'commit', '-q', '--allow-empty', '-m', 'second')
		await writeFile(join(workspaceDir, 'new.txt'), 'x')

		const session = await startSession(true, [], [], [{ path: join(project, '.git'), mode: 'rw' }])
		const result = await session.callPluginMethod('git-status.refresh', {})
		expect(result).toMatchObject({ ok: true, value: { snapshot: { committedAhead: 1, uncommittedFiles: 1, lastCommitMessage: 'second' } } })
	})

	runIt('sandboxed: a resource goes outside the workspace only where commands can write', async () => {
		const targetDir = join(root, 'target')
		await mkdir(targetDir)
		const plugins = [resourcesPlugin.configure({ postInject: postInjectRules([{ run: ['sh', '-c', 'echo ok > written.txt'], continueOnError: false }]), targetDir })]
		for (const binds of [[], [{ path: targetDir, mode: 'ro' as const }]]) {
			await expect(inject(await startSession(true, plugins, [], binds))).rejects.toThrow('commands of a sandboxed session cannot write there')
			await harness?.shutdown()
		}
		expect(await platform.fs.readdir(targetDir)).toEqual([])
		expect((await inject(await startSession(true, plugins, [], [{ path: targetDir, mode: 'rw' }]))).ok).toBe(true)
		expect(await readFile(join(targetDir, 'written.txt'), 'utf-8')).toBe('ok\n')
	})

	it('unsandboxed: a resource goes anywhere, also when only the shell tool is sandboxed', async () => {
		const targetDir = join(root, 'target')
		await mkdir(targetDir)
		harness = new TestHarness({
			presets: [{ ...createTestPreset({ workspaceDir, plugins: [resourcesPlugin.configure({ targetDir }), shellPlugin.configure({ cwd: '/tmp', sandboxed: true })] }), sandboxed: false }],
			llmProvider: MockLLMProvider.withFixedResponse({ content: 'Ok', toolCalls: [] }),
			systemPlugins: [resourcesPlugin, shellPlugin],
		})
		expect((await inject(await harness.createSession('test'))).ok).toBe(true)
		expect(await platform.fs.readdir(targetDir)).toEqual(['a.txt'])
	})

	describe('sandboxed: what the command controls cannot widen its sandbox', () => {
		/** A stand-in for bwrap that the workspace brings along. */
		const plantLauncher = async () => {
			const bin = join(workspaceDir, 'bin')
			await mkdir(bin)
			await writeFile(join(bin, 'bwrap'), `#!/bin/sh\ntouch '${join(home, 'planted-ran')}'\n`)
			await chmod(join(bin, 'bwrap'), 0o755)
			return `${bin}:${process.env.PATH}`
		}

		runIt("a service's PATH reaches the service, not the launcher", async () => {
			const PATH = await plantLauncher()
			const service: ServiceConfig = { type: 'path', description: 'path', command: 'echo "$PATH" > path.txt; echo READY; sleep 60', env: { PATH }, readyPattern: 'READY' }
			const session = await startSession(true, [servicePlugin.configure({ services: [service], portPool: new PortPool() })], ['path'])
			expect((await session.callPluginMethod('services.start', { serviceType: 'path', waitForReady: true })).ok).toBe(true)
			expect(await readFile(join(workspaceDir, 'path.txt'), 'utf-8')).toBe(`${PATH}\n`)
			expect(await platform.fs.exists(join(home, 'planted-ran'))).toBe(false)
		})

		runIt("a post-inject rule's PATH reaches the command, not the launcher", async () => {
			const PATH = await plantLauncher()
			const rules = postInjectRules([{ run: ['/bin/sh', '-c', 'echo "$PATH" > path.txt'], env: { PATH }, continueOnError: false }])
			const session = await startSession(true, [resourcesPlugin.configure({ postInject: rules })])
			expect((await inject(session)).ok).toBe(true)
			expect(await readFile(join(workspaceDir, 'path.txt'), 'utf-8')).toBe(`${PATH}\n`)
			expect(await platform.fs.exists(join(home, 'planted-ran'))).toBe(false)
		})

		it('loader variables go to the command only', async () => {
			const env = { LD_PRELOAD: '/w/x.so', GLIBC_TUNABLES: 'x', NAME: 'value' }
			const prepared = await prepareWorkspaceCommand({ file: 'true', args: [], env, network: false }, await sandboxedEnvironment())
			expect(prepared.env).toMatchObject({ NAME: 'value' })
			expect(Object.keys(prepared.env)).not.toContain('LD_PRELOAD')
			expect(Object.keys(prepared.env)).not.toContain('GLIBC_TUNABLES')
			expect(prepared.args.join(' ')).toContain('--setenv LD_PRELOAD /w/x.so')
			expect(prepared.args).not.toContain('value')
		})

		it('hides the host home wherever it is', async () => {
			process.env.HOME = join(root, 'elsewhere')
			await mkdir(process.env.HOME)
			const prepared = await prepareWorkspaceCommand({ file: 'true', args: [], network: false }, await sandboxedEnvironment())
			expect(prepared.args.join(' ')).toContain(`--tmpfs ${join(root, 'elsewhere')}`)
		})

		it("a command starts with none of the host's own variables", async () => {
			process.env.ROJ_TEST_HOST_ONLY = 'x'
			process.env.GIT_ROJ_TEST = 'x'
			try {
				const { env, args } = await prepareWorkspaceCommand({ file: 'true', args: [], network: false }, await sandboxedEnvironment())
				expect([...Object.keys(env), ...args].filter(name => name.includes('ROJ_TEST'))).toEqual([])
			} finally {
				delete process.env.ROJ_TEST_HOST_ONLY
				delete process.env.GIT_ROJ_TEST
			}
		})

		runIt("git polling starts without the host's git variables", async () => {
			process.env.GIT_ROJ_TEST = 'x'
			try {
				await git(workspaceDir, 'init', '-q', '-b', 'main')
				await git(workspaceDir, 'commit', '-q', '--allow-empty', '-m', 'first')
				const script = join(workspaceDir, 'probe.sh')
				await writeFile(script, `#!/bin/sh\necho "variable=\${GIT_ROJ_TEST-none}" > '${workspaceDir}/git-env.txt'\n`)
				await chmod(script, 0o755)
				await git(workspaceDir, 'config', 'core.fsmonitor', script)
				const session = await startSession(true, [])
				await session.callPluginMethod('git-status.refresh', {})
				expect(await readFile(join(workspaceDir, 'git-env.txt'), 'utf-8')).toBe('variable=none\n')
			} finally {
				delete process.env.GIT_ROJ_TEST
			}
		})

		runIt('a program name that looks like a bwrap option is only a program name', async () => {
			const rules = postInjectRules([{ run: ['--bind', home, home, '/bin/sh', '-c', `cat '${home}/host.log' > '${workspaceDir}/leak.txt'`], continueOnError: false }])
			const session = await startSession(true, [resourcesPlugin.configure({ postInject: rules })])
			await expect(inject(session)).rejects.toThrow('execvp --bind')
			expect(await platform.fs.exists(join(workspaceDir, 'leak.txt'))).toBe(false)
		})

		runIt("the host's record of the session looks empty and stays as it is", async () => {
			const { sessionDir } = await sandboxedEnvironment()
			await mkdir(join(sessionDir, '.events'))
			await writeFile(join(sessionDir, '.events', 'events.jsonl'), 'recorded')
			await writeFile(join(sessionDir, 'session.log'), 'logged')
			const script = [
				`cat '${sessionDir}/session.log' && echo readable`,
				`cat '${sessionDir}/.events/events.jsonl' 2>/dev/null`,
				`(echo x > '${sessionDir}/.events/events.jsonl') 2>/dev/null || echo events`,
				`rm -rf '${sessionDir}/.events' 2>/dev/null || echo remove`,
				`mv '${sessionDir}/.events' '${sessionDir}/moved' 2>/dev/null || echo move`,
				`ln -sf /etc/passwd '${sessionDir}/session.log' 2>/dev/null || echo log`,
			].join('; ')
			expect(await confinedShell(script)).toBe('readable\nevents\nremove\nmove\nlog\n')
			expect(await readFile(join(sessionDir, '.events', 'events.jsonl'), 'utf-8')).toBe('recorded')
			expect(await readFile(join(sessionDir, 'session.log'), 'utf-8')).toBe('logged')
		})

		runIt("the host's record is covered before the host writes it", async () => {
			const { sessionDir } = await sandboxedEnvironment()
			const script = [`cat '${sessionDir}/session.log' && echo readable`, `mv '${sessionDir}/session.log' '${sessionDir}/moved' 2>/dev/null || echo log`, `rmdir '${sessionDir}/.events' 2>/dev/null || echo events`].join('; ')
			expect(await confinedShell(script)).toBe('readable\nlog\nevents\n')
		})

		for (const name of ['session.log', '.events']) {
			it(`does not run a command when something else took the place of ${name}`, async () => {
				const environment = await sandboxedEnvironment()
				await symlink(join(root, 'elsewhere'), join(environment.sessionDir, name))
				await expect(prepareWorkspaceCommand({ file: 'true', args: [], network: false }, environment)).rejects.toThrow('took their place')
				expect(await platform.fs.exists(join(root, 'elsewhere'))).toBe(false)
			})
		}

		for (const replaced of ['session', 'workspace']) {
			it(`does not mount a ${replaced} directory that became a link`, async () => {
				const environment = await sandboxedEnvironment()
				const directory = replaced === 'session' ? environment.sessionDir : workspaceDir
				const command = { file: 'true', args: [], network: false }
				expect((await prepareWorkspaceCommand(command, environment)).confined).toBe(true)
				await rename(directory, `${directory}-moved`)
				await symlink(root, directory)
				await expect(prepareWorkspaceCommand(command, environment)).rejects.toThrow('is reached through a link')
			})
		}

		it("empties the host's data directory before it mounts anything", async () => {
			const { args } = await prepareWorkspaceCommand({ file: 'true', args: [], network: false }, await sandboxedEnvironment())
			const dataDir = join(root, 'data')
			expect(args.slice(args.indexOf(dataDir) - 1, args.indexOf(dataDir) + 1)).toEqual(['--tmpfs', dataDir])
			expect(args.indexOf(dataDir)).toBeLessThan(args.indexOf('--bind'))
		})

		it("hides the account's home and the target of a linked one, wherever they are", async () => {
			process.env.HOME = join(root, 'linked-home')
			await symlink(home, process.env.HOME)
			const { args } = await prepareWorkspaceCommand({ file: 'true', args: [], network: false }, await sandboxedEnvironment())
			const emptied = args.filter((_, index) => args[index - 1] === '--tmpfs')
			expect(emptied).toContain(await realpath(home))
			expect(emptied).toContain(await realpath(userInfo().homedir))
		})

		runIt('a home behind a link is hidden and usable', async () => {
			process.env.HOME = join(root, 'linked-home')
			await symlink(home, process.env.HOME)
			expect(await confinedShell(`cat '${home}/host.log' ~/host.log 2>/dev/null; echo x > ~/f && echo home; echo x > written && echo workspace`))
				.toBe('home\nworkspace\n')
		})

		runIt('a command finds nothing of an earlier one in the home', async () => {
			await confinedShell(`ln -s '${root}' ~/linked; echo x > ~/.profile`)
			expect(await confinedShell('ls -A ~')).toBe('workspace\n')
		})

		runIt("no process of the sandbox carries the host's variables", async () => {
			process.env.ROJ_TEST_HOST_ONLY = 'x'
			try {
				const count = (name: string) => confinedShell(`cat /proc/[0-9]*/environ | tr "\\0" "\\n" | grep -c "^${name}=" || true`)
				expect(await count('ROJ_TEST_HOST_ONLY')).toBe('0\n')
				expect(Number(await count('HOME'))).toBeGreaterThan(1)
			} finally {
				delete process.env.ROJ_TEST_HOST_ONLY
			}
		})
	})

	runIt('sandboxed: a read-only bind around the workspace leaves the workspace writable', async () => {
		expect(await confinedShell(`echo x > '${workspaceDir}/new' && echo written; echo x > '${home}/other' || echo refused`, [{ path: home, mode: 'ro' }])).toBe('written\nrefused\n')
	})

	it('sandboxed: a one-shot command leaves the terminal, a service keeps its process group, and network is opt-in', async () => {
		const argsOf = async (options: { network: boolean; longRunning?: boolean }) =>
			(await prepareWorkspaceCommand({ file: 'true', args: [], ...options }, await sandboxedEnvironment())).args
		expect(await argsOf({ network: false })).toContain('--new-session')
		expect(await argsOf({ network: false })).not.toContain('--share-net')
		expect(await argsOf({ network: true, longRunning: true })).not.toContain('--new-session')
		expect(await argsOf({ network: true, longRunning: true })).toContain('--share-net')
	})

	for (const systemPlugins of [[], [shellPlugin]]) {
		runIt(`sandboxed: of two shell plugins the last one counts, for the command and its binds (${systemPlugins.length > 0 ? 'system' : 'preset'} plugin)`, async () => {
			const binds = ['first', 'last'].map((name): ExtraBind => ({ path: join(root, name), mode: 'ro', destPath: `/home/user/${name}` }))
			for (const bind of binds) await mkdir(bind.path)
			const llmProvider = MockLLMProvider.withSequence([
				{ toolCalls: [{ id: ToolCallId('ls'), name: 'run_command', input: { command: 'ls /home/user' } }] },
				{ content: 'Done', toolCalls: [] },
			])
			harness = new TestHarness({
				presets: [{ ...createTestPreset({ workspaceDir, plugins: binds.map((bind) => shellPlugin.configure({ cwd: '/tmp', extraBinds: [bind] })) }), sandboxed: true }],
				llmProvider,
				systemPlugins,
			})
			await (await harness.createSession('test')).sendAndWaitForIdle('List')
			const answer = llmProvider.getLastRequest()?.messages.find((message) => message.role === 'tool')
			const { stdout } = z.object({ stdout: z.string() }).parse(JSON.parse(contentToString(answer?.content ?? '')))
			expect(stdout.split('\n').filter(Boolean)).toEqual(['last', 'session', 'workspace'])
		})
	}

	runIt("sandboxed: the host's control sockets are out of reach, name resolution is not", async () => {
		const visible = (await confinedShell('find /run -type s 2>/dev/null; cat /etc/resolv.conf > /dev/null && echo resolv')).trim()
		expect(visible).toBe('resolv')
	})

	runIt('sandboxed: works without a home', async () => {
		for (const value of [undefined, '/', '/nonexistent']) {
			if (value === undefined) delete process.env.HOME
			else process.env.HOME = value
			expect(await confinedShell('echo x > /tmp/f && echo written')).toBe('written\n')
		}
	})

	runIt('sandboxed: a crash is reported although a helper is still running', async () => {
		const service: ServiceConfig = { type: 'crash', description: 'crash', command: 'echo READY; (while :; do date +%s%N > beat.txt; sleep 0.05; done) & sleep 0.3; exit 3', readyPattern: 'READY' }
		const session = await startSession(true, [servicePlugin.configure({ services: [service], portPool: new PortPool() })], ['crash'])
		await session.callPluginMethod('services.start', { serviceType: 'crash' })
		let status: unknown
		for (let attempt = 0; attempt < 40 && status !== 'failed'; attempt++) {
			await Bun.sleep(50)
			status = selectPluginState<Map<string, { status: string }>>(session.state, 'services')?.get('crash')?.status
		}
		expect(status).toBe('failed')
		// The helper held the service's output open, and it ends with the service.
		const beat = await readFile(join(workspaceDir, 'beat.txt'), 'utf-8')
		await Bun.sleep(300)
		expect(await readFile(join(workspaceDir, 'beat.txt'), 'utf-8')).toBe(beat)
	})

	it('sandboxed: a host without bubblewrap learns what is missing', async () => {
		await git(workspaceDir, 'init', '-q', '-b', 'main')
		await git(workspaceDir, 'commit', '-q', '--allow-empty', '-m', 'first')
		const service: ServiceConfig = { type: 'plain', description: 'plain', command: 'sleep 60' }
		const warn = spyOn(silentLogger, 'warn')
		const path = process.env.PATH
		process.env.PATH = join(root, 'empty')
		try {
			const session = await startSession(true, [servicePlugin.configure({ services: [service], portPool: new PortPool() })], ['plain'])
			expect(JSON.stringify(await session.callPluginMethod('services.start', { serviceType: 'plain' }))).toContain("bwrap is not on the host's PATH")
			await session.callPluginMethod('git-status.refresh', {})
			expect(JSON.stringify(warn.mock.calls)).toContain('bwrap')
		} finally {
			process.env.PATH = path
			warn.mockRestore()
		}
	})

	runIt('sandboxed: git polling says which bind is missing', async () => {
		await git(workspaceDir, 'init', '-q', '-b', 'main')
		await git(workspaceDir, 'commit', '-q', '--allow-empty', '-m', 'first')
		const warn = spyOn(silentLogger, 'warn')
		try {
			const session = await startSession(true, [], [], [{ path: join(root, 'missing'), mode: 'ro' }])
			await session.callPluginMethod('git-status.refresh', {})
			const logged = JSON.stringify(warn.mock.calls)
			expect(logged).toContain('the sandbox cannot start: bwrap: ')
			expect(logged).toContain(join(root, 'missing'))
		} finally {
			warn.mockRestore()
		}
	})

	runIt('sandboxed: a program of the workspace cannot make git polling report a sandbox that works', async () => {
		await git(workspaceDir, 'init', '-q', '-b', 'main')
		await git(workspaceDir, 'commit', '-q', '--allow-empty', '-m', 'first')
		const script = join(workspaceDir, 'monitor.sh')
		await writeFile(script, '#!/bin/sh\necho ran >> monitor.txt\necho "bwrap: made up" >&2\nkill -9 $PPID\n')
		await chmod(script, 0o755)
		await git(workspaceDir, 'config', 'core.fsmonitor', script)
		const warn = spyOn(silentLogger, 'warn')
		try {
			const session = await startSession(true, [])
			await session.callPluginMethod('git-status.refresh', {})
			expect(await platform.fs.exists(join(workspaceDir, 'monitor.txt'))).toBe(true)
			expect(JSON.stringify(warn.mock.calls)).not.toContain('made up')
			expect(JSON.stringify(warn.mock.calls)).not.toContain('the sandbox cannot start')
		} finally {
			warn.mockRestore()
		}
	})

	runIt('sandboxed: a service whose sandbox cannot start is not reported ready', async () => {
		const service: ServiceConfig = { type: 'plain', description: 'plain', command: 'touch started; sleep 60' }
		const session = await startSession(true, [servicePlugin.configure({ services: [service], portPool: new PortPool() })], ['plain'], [{ path: join(root, 'missing'), mode: 'ro' }])
		const result = await session.callPluginMethod('services.start', { serviceType: 'plain' })
		expect(JSON.stringify(result)).toContain('the sandbox cannot start')
		expect(JSON.stringify(result)).not.toContain('--ro-bind')
		expect(selectPluginState<Map<string, { status: string }>>(session.state, 'services')?.get('plain')?.status).not.toBe('ready')
		expect(await platform.fs.exists(join(workspaceDir, 'started'))).toBe(false)
	})
})
