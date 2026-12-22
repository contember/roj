/**
 * What a sandboxed session's own processes can reach: a service, a post-inject command and a program that the
 * workspace's git configuration names must all find neither the host's processes nor its home directory.
 */

import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { type ChildProcess, spawn } from 'node:child_process'
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MockLLMProvider } from '~/core/llm/mock.js'
import type { SessionPluginConfig } from '~/core/plugins/plugin-builder.js'
import { gitStatusPlugin } from '~/plugins/git-status/index.js'
import { postInjectRules } from '~/plugins/resources/post-inject.js'
import { resourcesPlugin } from '~/plugins/resources/plugin.js'
import { servicePlugin } from '~/plugins/services/plugin.js'
import { PortPool } from '~/plugins/services/port-pool.js'
import type { ServiceConfig } from '~/plugins/services/schema.js'
import type { ExtraBind } from '~/plugins/shell/plugin.js'
import { createTestPreset, TestHarness } from '~/testing/index.js'
import { createNodeProcessRunner } from '~/testing/node-platform.js'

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
const run = createNodeProcessRunner()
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
			const fileBuffer = Buffer.from('x')
			const result = await session.callPluginMethod('resources.inject', {
				sessionId: String(session.sessionId), filename: 'a.txt', mimeType: 'text/plain', size: fileBuffer.length, fileBuffer,
			})
			expect(result.ok).toBe(true)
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
		const script = 'cat ~/.cache-file /tmp/cache-file > seen.txt 2>/dev/null; echo a > ~/.cache-file; echo b > /tmp/cache-file; echo ok > written.txt'
		const rules = postInjectRules([{ run: ['sh', '-c', script], continueOnError: false }])
		const session = await startSession(true, [resourcesPlugin.configure({ postInject: rules, targetDir })])
		for (const seen of ['', 'a\nb\n']) {
			const fileBuffer = Buffer.from('x')
			const result = await session.callPluginMethod('resources.inject', {
				sessionId: String(session.sessionId), filename: 'a.txt', mimeType: 'text/plain', size: fileBuffer.length, fileBuffer,
			})
			expect(result.ok).toBe(true)
			expect(await readFile(join(targetDir, 'seen.txt'), 'utf-8')).toBe(seen)
		}
		expect(await readFile(join(targetDir, 'written.txt'), 'utf-8')).toBe('ok\n')
	})
})
