/**
 * What a sandboxed session's own processes can reach: a service, a post-inject command and a program that the
 * workspace's git configuration names must all find neither the host's processes nor its home directory.
 */

import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { type ChildProcess, spawn } from 'node:child_process'
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir, userInfo } from 'node:os'
import { join } from 'node:path'
import { MockLLMProvider } from '~/core/llm/mock.js'
import type { SessionEnvironment } from '~/core/sessions/session-environment.js'
import type { SessionPluginConfig } from '~/core/plugins/plugin-builder.js'
import { selectPluginState } from '~/core/sessions/reducer.js'
import { gitStatusPlugin } from '~/plugins/git-status/index.js'
import { postInjectRules } from '~/plugins/resources/post-inject.js'
import { resourcesPlugin } from '~/plugins/resources/plugin.js'
import { servicePlugin } from '~/plugins/services/plugin.js'
import { PortPool } from '~/plugins/services/port-pool.js'
import type { ServiceConfig } from '~/plugins/services/schema.js'
import type { ExtraBind } from '~/plugins/shell/plugin.js'
import { createTestPreset, TestHarness } from '~/testing/index.js'
import { createNodePlatform } from '~/testing/node-platform.js'
import { prepareWorkspaceCommand, removeWorkspaceScratch } from './workspace-command.js'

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
			...createTestPreset({ workspaceDir, plugins, orchestratorPlugins: services.length > 0 ? [servicePlugin.configureAgent({ services })] : [] }),
			sandboxed,
			extraBinds,
		}],
		llmProvider: MockLLMProvider.withFixedResponse({ content: 'Ok', toolCalls: [] }),
		systemPlugins: [servicePlugin, resourcesPlugin, gitStatusPlugin],
	})
	return await harness.createSession('test')
}

async function inject(session: Awaited<ReturnType<typeof startSession>>) {
	const fileBuffer = Buffer.from('x')
	return await session.callPluginMethod('resources.inject', {
		sessionId: String(session.sessionId), filename: 'a.txt', mimeType: 'text/plain', size: fileBuffer.length, fileBuffer,
	})
}

const execEnvironment = (overrides?: Partial<SessionEnvironment>): SessionEnvironment => ({ sessionDir: join(root, 'session'), workspaceDir, sandboxed: true, ...overrides })

/** Runs a shell line the way post-inject commands run, without a session around it. */
async function confinedShell(script: string, options: { environment?: Partial<SessionEnvironment>; env?: Record<string, string>; writable?: string[] } = {}) {
	const environment = execEnvironment(options.environment)
	await mkdir(environment.sessionDir, { recursive: true })
	const prepared = await prepareWorkspaceCommand(
		{ file: '/bin/sh', args: ['-c', script], env: options.env, writable: options.writable, network: true },
		environment,
		platform.fs,
	)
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
			command: `trap 'sleep 0.3; echo done > stopped.txt; exit 0' TERM; setsid sh -c 'while :; do date +%s%N > beat.txt; sleep 0.05; done' & echo READY; while :; do sleep 0.05; done`,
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

	runIt('sandboxed: a post-inject command writes to a target outside the workspace, and the next one finds its cache', async () => {
		const targetDir = join(root, 'target')
		const script = 'cat ~/.cache/f ~/.npm/f > seen.txt 2>/dev/null; echo a > ~/.cache/f; echo b > ~/.npm/f; echo c > ~/.gitconfig; echo ok > written.txt'
		const rules = postInjectRules([{ run: ['sh', '-c', script], continueOnError: false }])
		const session = await startSession(true, [resourcesPlugin.configure({ postInject: rules, targetDir })])
		for (const seen of ['', 'a\nb\n']) {
			expect((await inject(session)).ok).toBe(true)
			expect(await readFile(join(targetDir, 'seen.txt'), 'utf-8')).toBe(seen)
		}
		expect(await readFile(join(targetDir, 'written.txt'), 'utf-8')).toBe('ok\n')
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
			const prepared = await prepareWorkspaceCommand({ file: 'true', args: [], env, network: false }, execEnvironment(), platform.fs)
			expect(prepared.env).toMatchObject({ NAME: 'value' })
			expect(Object.keys(prepared.env)).not.toContain('LD_PRELOAD')
			expect(Object.keys(prepared.env)).not.toContain('GLIBC_TUNABLES')
			expect(prepared.args.join(' ')).toContain('--setenv LD_PRELOAD /w/x.so')
			expect(prepared.args).not.toContain('value')
		})

		it('keeps nothing for a command without network', async () => {
			await prepareWorkspaceCommand({ file: 'true', args: [], network: false }, execEnvironment(), platform.fs)
			expect(await platform.fs.exists(join(home, '.roj-workspace'))).toBe(false)
		})

		it('hides the host home wherever it is', async () => {
			process.env.HOME = join(root, 'elsewhere')
			const prepared = await prepareWorkspaceCommand({ file: 'true', args: [], network: false }, execEnvironment(), platform.fs)
			expect(prepared.args.join(' ')).toContain(`--tmpfs ${join(root, 'elsewhere')}`)
		})

		runIt('a link in place of a target directory inside the workspace leads nowhere', async () => {
			await symlink('..', join(workspaceDir, 'design'))
			const target = join(workspaceDir, 'design')
			expect(await confinedShell(`cat '${target}/host.log' 2>/dev/null || echo none`, { writable: [target] })).toBe('none\n')
		})

		runIt('a link in place of a workspace nested in the session directory leads nowhere', async () => {
			const sessionDir = join(root, 'session')
			await mkdir(sessionDir)
			await symlink(home, join(sessionDir, 'workspace'))
			const environment = { workspaceDir: join(sessionDir, 'workspace') }
			await expect(confinedShell('cat host.log', { environment })).rejects.toThrow()
		})

		it('a bind from inside a writable directory is refused, by name and through a link', async () => {
			await mkdir(join(workspaceDir, 'vendor'))
			await symlink(workspaceDir, join(root, 'alias'))
			for (const path of [join(workspaceDir, 'vendor'), join(root, 'alias', 'vendor')]) {
				await expect(confinedShell('true', { environment: { extraBinds: [{ path, mode: 'ro' }] } })).rejects.toThrow('Refusing to bind')
			}
		})

		runIt('a program name that looks like a bwrap option is only a program name', async () => {
			const rules = postInjectRules([{ run: ['--bind', home, home, '/bin/sh', '-c', `cat '${home}/host.log' > '${workspaceDir}/leak.txt'`], continueOnError: false }])
			const session = await startSession(true, [resourcesPlugin.configure({ postInject: rules })])
			await expect(inject(session)).rejects.toThrow('execvp --bind')
			expect(await platform.fs.exists(join(workspaceDir, 'leak.txt'))).toBe(false)
		})

		runIt("the host's record of the session is empty and read-only, wherever a grant shows it", async () => {
			const sessionDir = join(workspaceDir, 'session')
			await mkdir(join(sessionDir, '.events'), { recursive: true })
			await writeFile(join(sessionDir, '.events', 'events.jsonl'), 'recorded')
			await writeFile(join(sessionDir, 'session.log'), 'logged')
			const script = [
				`cat '${sessionDir}/.events/events.jsonl' '${sessionDir}/session.log' 2>/dev/null`,
				`(echo x > '${sessionDir}/.events/events.jsonl') 2>/dev/null || echo events`,
				`(echo x > '${sessionDir}/.events/other') 2>/dev/null || echo new`,
				`rm -rf '${sessionDir}/.events' 2>/dev/null || echo remove`,
				`mv '${sessionDir}/.events' '${sessionDir}/moved' 2>/dev/null || echo move`,
				`ln -sf /etc/passwd '${sessionDir}/session.log' 2>/dev/null || echo log`,
			].join('; ')
			expect(await confinedShell(script, { environment: { sessionDir } })).toBe('events\nnew\nremove\nmove\nlog\n')
			expect(await readFile(join(sessionDir, '.events', 'events.jsonl'), 'utf-8')).toBe('recorded')
			expect(await readFile(join(sessionDir, 'session.log'), 'utf-8')).toBe('logged')
		})

		runIt("the host's record stays hidden when a bind reaches the session under another name", async () => {
			const sessionDir = join(root, 'data', 'session')
			await mkdir(join(sessionDir, '.events'), { recursive: true })
			await writeFile(join(sessionDir, '.events', 'events.jsonl'), 'recorded')
			await symlink(join(root, 'data'), join(root, 'alias'))
			const extraBinds: ExtraBind[] = [{ path: join(root, 'alias'), destPath: '/mnt', mode: 'ro' }]
			expect(await confinedShell('ls /mnt/session; cat /mnt/session/.events/events.jsonl 2>/dev/null || echo hidden', { environment: { sessionDir, extraBinds } }))
				.toBe('session.log\nhidden\n')
		})

		it("hides the account's home and the target of a linked one, wherever they are", async () => {
			process.env.HOME = join(root, 'linked-home')
			await symlink(home, process.env.HOME)
			const { args } = await prepareWorkspaceCommand({ file: 'true', args: [], network: false }, execEnvironment(), platform.fs)
			const emptied = args.filter((_, index) => args[index - 1] === '--tmpfs')
			expect(emptied).toContain(await realpath(home))
			expect(emptied).toContain(await realpath(userInfo().homedir))
		})

		runIt('a home behind a link is hidden and usable, and so is a linked workspace', async () => {
			process.env.HOME = join(root, 'linked-home')
			await symlink(home, process.env.HOME)
			await symlink(workspaceDir, join(root, 'linked-workspace'))
			expect(await confinedShell(`cat '${home}/host.log' ~/host.log 2>/dev/null; echo x > ~/.cache/f && echo cache; echo x > written && echo workspace`, {
				environment: { workspaceDir: join(root, 'linked-workspace') },
			})).toBe('cache\nworkspace\n')
		})

		runIt('a link left in the home does not redirect the next mounts', async () => {
			await confinedShell(`ln -s '${root}' ~/.cache/link; ln -s '${root}' ~/linked`)
			expect(await confinedShell('ls -A ~ | tr "\\n" " "')).not.toContain('linked')
		})
	})

	runIt('sandboxed: a read-only bind around the workspace leaves the workspace writable', async () => {
		expect(await confinedShell(`echo x > '${workspaceDir}/new' && echo written; echo x > '${home}/other' || echo refused`, {
			environment: { extraBinds: [{ path: home, mode: 'ro' }] },
		})).toBe('written\nrefused\n')
	})

	runIt('sandboxed: sessions do not share caches, and a removed session leaves none', async () => {
		const first = { sessionDir: join(root, 'first', 'session') }
		await confinedShell('echo x > ~/.cache/mine', { environment: first })
		expect(await confinedShell('cat ~/.cache/mine', { environment: first })).toBe('x\n')
		expect(await confinedShell('ls ~/.cache', { environment: { sessionDir: join(root, 'second', 'session') } })).toBe('')
		await removeWorkspaceScratch(execEnvironment(first), platform.fs)
		expect(await confinedShell('ls ~/.cache', { environment: first })).toBe('')
	})

	runIt('sandboxed: closing a session deletes what its commands kept', async () => {
		const rules = postInjectRules([{ run: ['sh', '-c', 'echo x > ~/.npm/f'], continueOnError: false }])
		const session = await startSession(true, [resourcesPlugin.configure({ postInject: rules })])
		expect((await inject(session)).ok).toBe(true)
		const kept = () => platform.fs.readdir(join(home, '.roj-workspace'))
		expect(await kept()).toHaveLength(1)
		await session.close()
		expect(await kept()).toEqual([])
	})

	runIt('sandboxed: a restart of the host keeps what the commands kept', async () => {
		const rules = postInjectRules([{ run: ['sh', '-c', 'echo x > ~/.npm/f'], continueOnError: false }])
		const session = await startSession(true, [resourcesPlugin.configure({ postInject: rules })])
		expect((await inject(session)).ok).toBe(true)
		await harness?.shutdown()
		harness = undefined
		expect(await platform.fs.readdir(join(home, '.roj-workspace'))).toHaveLength(1)
	})

	it('sandboxed: a one-shot command leaves the terminal, a service keeps its process group, and network is opt-in', async () => {
		const argsOf = async (options: { network: boolean; longRunning?: boolean }) =>
			(await prepareWorkspaceCommand({ file: 'true', args: [], ...options }, execEnvironment(), platform.fs)).args
		expect(await argsOf({ network: false })).toContain('--new-session')
		expect(await argsOf({ network: false })).not.toContain('--share-net')
		expect(await argsOf({ network: true, longRunning: true })).not.toContain('--new-session')
		expect(await argsOf({ network: true, longRunning: true })).toContain('--share-net')
	})

	runIt("sandboxed: the host's control sockets are out of reach, name resolution is not", async () => {
		const visible = (await confinedShell('find /run -type s 2>/dev/null; cat /etc/resolv.conf > /dev/null && echo resolv')).trim()
		expect(visible).toBe('resolv')
	})

	runIt('sandboxed: works without a home', async () => {
		for (const value of [undefined, '/']) {
			if (value === undefined) delete process.env.HOME
			else process.env.HOME = value
			expect(await confinedShell('echo x > /tmp/f && echo written')).toBe('written\n')
		}
	})

	runIt('sandboxed: a crash is reported although a helper is still running', async () => {
		const service: ServiceConfig = { type: 'crash', description: 'crash', command: 'echo READY; sleep 60 >/dev/null 2>&1 & sleep 0.3; exit 3', readyPattern: 'READY' }
		const session = await startSession(true, [servicePlugin.configure({ services: [service], portPool: new PortPool() })], ['crash'])
		await session.callPluginMethod('services.start', { serviceType: 'crash' })
		let status: unknown
		for (let attempt = 0; attempt < 40 && status !== 'failed'; attempt++) {
			await Bun.sleep(50)
			status = selectPluginState<Map<string, { status: string }>>(session.state, 'services')?.get('crash')?.status
		}
		expect(status).toBe('failed')
	})
})
