/**
 * What the host itself writes into a session or workspace directory. Agent commands can write there too, so each case
 * first replaces a directory or file with a link and then expects the host to leave the link's target alone.
 */

import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { chmod, mkdir, mkdtemp, readdir, readFile, readlink, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import z from 'zod/v4'
import { createBunFileSystem, createBunPlatform } from '~/bun-platform/index.js'
import { AgentId } from '~/core/agents/schema.js'
import { FileEventStore } from '~/core/events/file.js'
import { withSessionId } from '~/core/events/test-helpers.js'
import { SessionFileStore } from '~/core/file-store/file-store.js'
import { DOCUMENTS_DIR } from '~/core/llm/document-content.js'
import { LLMLogger } from '~/core/llm/logger.js'
import { ModelId } from '~/core/llm/schema.js'
import { definePlugin } from '~/core/plugins/plugin-builder.js'
import { sessionEvents } from '~/core/sessions/state.js'
import { generateSessionId, type SessionId } from '~/core/sessions/schema.js'
import { flushFileLogs } from '~/lib/logger/file.js'
import { silentLogger } from '~/lib/logger/logger.js'
import { createSessionLogger } from '~/lib/logger/session-log.js'
import { Ok } from '~/lib/utils/result.js'
import { confineFs, type FileSystem } from '~/platform/fs.js'
import type { ProcessRunner } from '~/platform/process.js'
import { FileHistoryOffloader } from '~/plugins/context-compact/history-offloader.js'
import { discoverSkills, loadSkillContent, skillFileSystem } from '~/plugins/skills/discovery.js'
import { JjSnapshotter } from '~/plugins/snapshotting/jj-snapshotter.js'
import { PreprocessorRegistry } from '~/plugins/uploads/preprocessor.js'
import { withStaging } from '~/plugins/uploads/preprocessors/staging.js'
import { ZipPreprocessor } from '~/plugins/uploads/preprocessors/zip-preprocessor.js'
import { resourcesPlugin } from '~/plugins/resources/plugin.js'
import { skillsPlugin } from '~/plugins/skills/plugin.js'
import { uploadsPlugin } from '~/plugins/uploads/plugin.js'
import { fileUploadSource } from '~/plugins/uploads/source.js'
import { createTestPreset, TestHarness } from '~/testing/index.js'

describe.skipIf(process.platform !== 'linux')('host writes in a session directory', () => {
	const fs = createBunFileSystem()
	let base: string
	let outside: string
	let sessionId: SessionId
	let sessionDir: string

	beforeEach(async () => {
		base = await realpath(await mkdtemp(join(tmpdir(), 'roj-session-writes-')))
		outside = join(base, 'outside')
		sessionId = generateSessionId()
		sessionDir = join(base, 'data/sessions', sessionId)
		await mkdir(outside)
		await mkdir(sessionDir, { recursive: true })
		await writeFile(join(outside, 'kept.txt'), 'original')
	})

	afterEach(async () => {
		await rm(base, { recursive: true, force: true })
	})

	async function expectOutsideUntouched(): Promise<void> {
		expect(await readdir(outside)).toEqual(['kept.txt'])
		expect(await readFile(join(outside, 'kept.txt'), 'utf-8')).toBe('original')
	}

	describe('history offload', () => {
		const agentId = AgentId('agent_1')

		test('appends each section to the same file', async () => {
			const offloader = new FileHistoryOffloader(sessionDir, fs)
			await offloader.offload(agentId, 'first', '/session/.history/')
			await offloader.offload(agentId, 'second', '/session/.history/')
			const history = await readFile(join(sessionDir, '.history', agentId, 'history.md'), 'utf-8')
			expect(history).toContain('first')
			expect(history.indexOf('second')).toBeGreaterThan(history.indexOf('first'))
		})

		test('does not follow a link in place of the history file', async () => {
			await mkdir(join(sessionDir, '.history', agentId), { recursive: true })
			await symlink(join(outside, 'kept.txt'), join(sessionDir, '.history', agentId, 'history.md'))
			await expect(new FileHistoryOffloader(sessionDir, fs).offload(agentId, 'text', '/session/.history/')).rejects.toThrow()
			await expectOutsideUntouched()
		})

		test('does not follow a link in place of a history directory', async () => {
			await symlink(outside, join(sessionDir, '.history'))
			await expect(new FileHistoryOffloader(sessionDir, fs).offload(agentId, 'text', '/session/.history/')).rejects.toThrow()
			await expectOutsideUntouched()
		})

		test('does not follow a link to another file of the session', async () => {
			await writeFile(join(sessionDir, 'other.txt'), 'own')
			await mkdir(join(sessionDir, '.history', agentId), { recursive: true })
			await symlink('../../other.txt', join(sessionDir, '.history', agentId, 'history.md'))
			await expect(new FileHistoryOffloader(sessionDir, fs).offload(agentId, 'text', '/session/.history/')).rejects.toThrow()
			expect(await readFile(join(sessionDir, 'other.txt'), 'utf-8')).toBe('own')
		})
	})

	test('the AI call log does not follow a link in place of its directory', async () => {
		await symlink(outside, join(sessionDir, 'calls'))
		const llmLogger = new LLMLogger({ basePath: join(base, 'data'), enabled: true, fs })
		await expect(
			llmLogger.createCall(sessionId, AgentId('agent_1'), { model: ModelId('mock'), systemPrompt: '', messages: [], tools: [] }),
		).rejects.toThrow()
		await expectOutsideUntouched()
	})

	test('the session log does not follow a link, and logging goes on without it', async () => {
		const logPath = join(sessionDir, 'session.log')
		await symlink(join(outside, 'kept.txt'), logPath)
		createSessionLogger({ fs }, sessionId, logPath).info('line')
		await flushFileLogs(logPath)
		await expectOutsideUntouched()

		await rm(logPath)
		createSessionLogger({ fs }, sessionId, logPath).info('line')
		await flushFileLogs(logPath)
		expect(await readFile(logPath, 'utf-8')).toContain('line')
	})

	test('the event log does not follow a link in place of its directory', async () => {
		await symlink(outside, join(sessionDir, '.events'))
		const store = new FileEventStore(join(base, 'data'), fs)
		const event = withSessionId(sessionId, sessionEvents.create('session_created', { presetId: 'test' }))
		await expect(store.append(sessionId, event)).rejects.toThrow()
		await expectOutsideUntouched()
	})

	test('the file store does not follow a directory that turns into a link after its check', async () => {
		const dir = join(sessionDir, 'dir')
		await mkdir(dir)
		// Swaps right after the store resolved the path, the point a check before the write cannot cover.
		const swapping = {
			...fs,
			realpath: async (path: string) => {
				const real = await fs.realpath(path)
				if (path === dir) {
					await rm(dir, { recursive: true })
					await symlink(outside, dir)
				}
				return real
			},
		}
		const store = new SessionFileStore(sessionDir, undefined, false, swapping, 'session')
		expect((await store.write('dir/new.txt', 'x')).ok).toBe(false)
		expect((await readdir(sessionDir, { withFileTypes: true })).find((entry) => entry.name === 'dir')?.isSymbolicLink()).toBe(true)
		await expectOutsideUntouched()
	})

	test.skipIf(Bun.which('jj') === null)("a snapshot leaves out the host's record of the session, whatever the session's own ignore file says", async () => {
		const { process } = createBunPlatform()
		const jj = async (dir: string, ...args: string[]) => (await process.execFile('jj', args, { cwd: dir })).stdout.split('\n').filter(Boolean)
		await mkdir(join(sessionDir, '.events'))
		for (const file of ['.events/events.jsonl', 'session.log', 'notes.txt']) await writeFile(join(sessionDir, file), 'x')
		await writeFile(join(sessionDir, '.gitignore'), '!session.log\n!.events/\n')
		// A repository that already tracks the record.
		await jj(sessionDir, 'git', 'init', '--config', 'git.colocate=false')
		const [before] = await jj(sessionDir, 'log', '-r', '@', '--no-graph', '-T', 'commit_id')
		expect(await jj(sessionDir, 'file', 'list', '--ignore-working-copy')).toContain('session.log')

		const forkDir = join(base, 'data/sessions/fork')
		const fork = new JjSnapshotter(forkDir, undefined, silentLogger, { fs, process })
		await mkdir(join(forkDir, '.events'), { recursive: true })
		await writeFile(join(forkDir, '.events/events.jsonl'), 'fork')
		await fork.initFromFork({ sourceSessionDir: sessionDir, sessionRef: before })
		expect(await readFile(join(forkDir, 'notes.txt'), 'utf-8')).toBe('x')
		expect(await readFile(join(forkDir, '.events/events.jsonl'), 'utf-8')).toBe('fork')
		expect(await fs.exists(join(forkDir, 'session.log'))).toBe(false)
		const { sessionRef: forkRef } = await fork.snapshot()
		expect(await jj(forkDir, 'file', 'list', '--ignore-working-copy', '-r', forkRef ?? '')).toEqual(['.gitignore', 'notes.txt'])

		const snapshotter = new JjSnapshotter(sessionDir, undefined, silentLogger, { fs, process })
		await snapshotter.init()
		const { sessionRef } = await snapshotter.snapshot()
		expect(await jj(sessionDir, 'file', 'list', '--ignore-working-copy', '-r', sessionRef ?? '')).toEqual(['.gitignore', 'notes.txt'])
	})

	test.skipIf(Bun.which('jj') === null)('a commit that the agent makes with git does not add to the snapshots', async () => {
		const { process } = createBunPlatform()
		const run = async (command: string, ...args: string[]) => (await process.execFile(command, args, { cwd: sessionDir })).stdout
		const snapshotter = new JjSnapshotter(sessionDir, undefined, silentLogger, { fs, process })
		await snapshotter.init()
		await writeFile(join(sessionDir, 'session.log'), '')
		await run('git', 'init', '-q')
		await run('git', 'add', '-f', 'session.log')
		await run('git', '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'x')
		await writeFile(join(sessionDir, 'session.log'), 'logged')
		const { sessionRef } = await snapshotter.snapshot()
		expect(await run('jj', 'file', 'list', '--ignore-working-copy', '-r', sessionRef ?? '')).not.toContain('session.log')
	})

	test.skipIf(Bun.which('jj') === null)('git commands of the agent keep the snapshots, also in a repository that was there first', async () => {
		const { process } = createBunPlatform()
		const run = async (command: string, ...args: string[]) => (await process.execFile(command, args, { cwd: sessionDir })).stdout
		const git = (...args: string[]) => run('git', '-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'core.excludesFile=/dev/null', ...args)
		await git('init', '-q')
		await writeFile(join(sessionDir, 'notes.txt'), 'first')
		await git('add', '-A')
		await git('commit', '-qm', 'x')

		const snapshotter = new JjSnapshotter(sessionDir, undefined, silentLogger, { fs, process })
		await snapshotter.init()
		const { sessionRef: first } = await snapshotter.snapshot()
		await writeFile(join(sessionDir, 'notes.txt'), 'second')
		await git('add', '-A')
		expect(await git('ls-files')).toBe('notes.txt\n')
		await git('stash', '-u')
		await git('clean', '-fdq')
		await snapshotter.init()
		const { sessionRef: second } = await snapshotter.snapshot()
		expect(second).toMatch(/^[0-9a-f]+$/)
		expect(await run('jj', 'file', 'show', '--ignore-working-copy', '-r', first ?? '', 'notes.txt')).toBe('first')
	})

	test("every jj command in the session directory carries the exclusion of the host's record", async () => {
		const { process } = createBunPlatform()
		const commands: string[] = []
		const recorded: ProcessRunner = {
			...process,
			spawn: (_command, args, options) => {
				commands.push(args.join(' '))
				return args.includes('init') ? process.spawn('mkdir', ['.jj'], options) : process.spawn('true', [], options)
			},
		}
		const snapshotter = new JjSnapshotter(sessionDir, undefined, silentLogger, { fs, process: recorded })
		await snapshotter.init()
		await snapshotter.snapshot()
		expect(commands).toHaveLength(3)
		for (const command of commands) {
			expect(command).toStartWith('--config snapshot.auto-track=~(root:".events" | root:"session.log" | ')
			expect(command).toContain(' --config git.colocate=false ')
		}
		expect((await readdir(sessionDir)).filter((name) => name.startsWith('.jj'))).toEqual(['.jj'])
		// A repository from before gets the ignore file too.
		await rm(join(sessionDir, '.jj/.gitignore'))
		await snapshotter.init()
		expect(await readFile(join(sessionDir, '.jj/.gitignore'), 'utf-8')).toBe('/*\n')
	})

	test('a repository that cannot be prepared is logged and does not stop the session', async () => {
		const { process } = createBunPlatform()
		const warnings: unknown[] = []
		const logger = { ...silentLogger, warn: (_message: string, context?: Record<string, unknown>) => void warnings.push(context?.dir) }
		const workspaceDir = join(base, 'workspace')
		const init = (command: string, ...args: string[]) => {
			const spawn: ProcessRunner['spawn'] = (_command, _args, options) => process.spawn(command, args, options)
			return new JjSnapshotter(sessionDir, workspaceDir, logger, { fs, process: { ...process, spawn } }).init()
		}

		await init('false')
		expect(warnings).toEqual([sessionDir, workspaceDir])
		expect((await readdir(sessionDir)).filter((name) => name.startsWith('.jj'))).toEqual([])
		for (const target of [base, join(base, 'missing')]) {
			for (const dir of [sessionDir, workspaceDir]) await symlink(target, join(dir, '.jj'))
			warnings.length = 0
			await init('mkdir', '.jj')
			expect(warnings).toEqual([sessionDir, workspaceDir])
			for (const dir of [sessionDir, workspaceDir]) await rm(join(dir, '.jj'))
		}
	})

	test('an uploaded archive is extracted outside the session, and stored without following a link', async () => {
		const platform = createBunPlatform()
		const archive = join(sessionDir, 'upload.zip')
		await writeFile(join(base, 'inside.txt'), 'content')
		await writeFile(join(base, 'run.sh'), 'content')
		await chmod(join(base, 'run.sh'), 0o700)
		await platform.process.execFile('zip', ['-q', '-j', archive, join(base, 'inside.txt'), join(base, 'run.sh')])
		const preprocessor = new ZipPreprocessor({
			registry: new PreprocessorRegistry(),
			logger: silentLogger,
			fs,
			process: platform.process,
			tmpDir: base,
		})
		const files = new SessionFileStore(sessionDir, undefined, false, fs, 'session')
		const run = async () => {
			const source = await fileUploadSource(fs, archive)
			if (!source.ok) throw source.error
			return preprocessor.process(source.value, 'application/zip', { files, uploadId: 'u', sessionId, filename: 'upload.zip', attempt: 1 })
		}

		expect((await run()).ok).toBe(true)
		expect(await readFile(join(sessionDir, 'extracted/inside.txt'), 'utf-8')).toBe('content')
		expect((await stat(join(sessionDir, 'extracted/run.sh'))).mode & 0o777).toBe(0o700)

		await rm(join(sessionDir, 'extracted'), { recursive: true })
		await symlink(outside, join(sessionDir, 'extracted'))
		expect((await run()).ok).toBe(false)
		await expectOutsideUntouched()
		expect((await readdir(base)).filter((name) => name.startsWith('roj-upload-'))).toEqual([])
	})

	test('an upload is not read through a link that replaced it after it was stored', async () => {
		const dataPath = join(base, 'data')
		const swapping: FileSystem = {
			...fs,
			confine: (roots, options) => {
				const confined = confineFs(fs, roots, options)
				return {
					...confined,
					writeFile: async (path, data) => {
						await confined.writeFile(path, data)
						if (basename(path) !== 'a.txt') return
						await rm(path)
						await symlink(join(outside, 'kept.txt'), path)
					},
				}
			},
		}
		const read: string[] = []
		const preprocessorRegistry = new PreprocessorRegistry()
		preprocessorRegistry.register({
			name: 'reader',
			supportedMimeTypes: ['text/plain'],
			process: async (source) => {
				read.push(Buffer.from(await source.bytes()).toString())
				return Ok({})
			},
		})
		const harness = new TestHarness({
			presets: [createTestPreset({
				plugins: [uploadsPlugin.configure({ dataFileStore: new SessionFileStore(dataPath, undefined, false, swapping, 'session'), preprocessorRegistry })],
			})],
		})
		try {
			const session = await harness.createSession('test')
			await session.callPluginMethod('uploads.upload', {
				sessionId: String(session.sessionId),
				filename: 'a.txt',
				mimeType: 'text/plain',
				size: 1,
				fileBuffer: Buffer.from('a'),
			}).catch(() => undefined)
			const [uploadId] = await readdir(join(dataPath, 'sessions', String(session.sessionId), 'uploads'))
			expect(await readlink(join(dataPath, 'sessions', String(session.sessionId), 'uploads', uploadId, 'a.txt'))).toBe(join(outside, 'kept.txt'))
			expect(read).toEqual([])
		} finally {
			await harness.shutdown()
		}
	})

	test('a fork does not copy a link in place of the stored documents', async () => {
		let sourceDir = ''
		const locate = definePlugin('locate').method('sessionDir', {
			input: z.object({}),
			output: z.object({}),
			handler: async (ctx) => {
				sourceDir = ctx.environment.sessionDir
				return Ok({})
			},
		}).build()
		const harness = new TestHarness({ presets: [createTestPreset()], systemPlugins: [locate] })
		try {
			const source = await harness.createSession('test')
			await source.callPluginMethod('locate.sessionDir', {})
			await mkdir(sourceDir, { recursive: true })
			await symlink(outside, join(sourceDir, DOCUMENTS_DIR))
			await expect(harness.sessionManager.forkSession(source.sessionId, (await source.getEvents()).length - 1)).rejects.toThrow('EACCES')
			await expectOutsideUntouched()
		} finally {
			await harness.shutdown()
		}
	})

	test('tool files stay private while they are staged', async () => {
		await writeFile(join(sessionDir, 'upload.txt'), 'content')
		const source = await fileUploadSource(fs, join(sessionDir, 'upload.txt'))
		if (!source.ok) throw source.error
		const mode = await withStaging({ fs, process: createBunPlatform().process, tmpDir: base }, source.value, 'upload.txt', async ({ outputDir }) =>
			(await stat(dirname(outputDir))).mode & 0o777)
		expect(mode).toBe(0o700)
	})

	test('a skill in the session is not read through a link that leads out of it', async () => {
		const skill = '---\nname: linked\ndescription: d\n---\nbody'
		await writeFile(join(base, 'SKILL.md'), skill)
		const agentSkills = join(sessionDir, 'skills')
		const hostSkills = join(base, 'host-skills')
		for (const dir of [agentSkills, hostSkills]) {
			await mkdir(join(dir, 'linked'), { recursive: true })
			await symlink(join(base, 'SKILL.md'), join(dir, 'linked/SKILL.md'))
		}
		const discovered = async (source: string) => {
			const result = await discoverSkills(fs, [source], base, [sessionDir])
			return result.ok ? result.value.length : result.error
		}
		expect(await discovered(agentSkills)).toBe(0)
		expect(await discovered(hostSkills)).toBe(1)

		const skillPath = join(agentSkills, 'linked/SKILL.md')
		expect((await loadSkillContent(await skillFileSystem(fs, skillPath, [sessionDir]), skillPath)).ok).toBe(false)
	})

	test('a skill in the workspace is confined also when the source is the directory above it', async () => {
		const skill = (name: string) => `---\nname: ${name}\ndescription: d\n---\nbody`
		const workspace = join(base, 'projects/workspace')
		await mkdir(join(base, 'projects/shared'), { recursive: true })
		await mkdir(workspace)
		await writeFile(join(base, 'projects/shared/SKILL.md'), skill('shared'))
		await writeFile(join(outside, 'SKILL.md'), skill('linked'))
		await symlink(join(outside, 'SKILL.md'), join(workspace, 'SKILL.md'))
		await symlink(join(base, 'projects'), join(base, 'alias'))
		for (const source of ['projects', 'alias']) {
			const result = await discoverSkills(fs, [join(base, source)], base, [sessionDir, workspace])
			if (!result.ok) throw new Error(result.error.message)
			expect(result.value.map((found) => found.name)).toEqual(['shared'])
			const linked = join(base, source, 'workspace/SKILL.md')
			expect((await loadSkillContent(await skillFileSystem(fs, linked, [sessionDir, workspace]), linked)).ok).toBe(false)
		}
	})

	test('a skills directory that leads out of the workspace is skipped, and the session still opens', async () => {
		const workspaceDir = join(base, 'workspace')
		await mkdir(join(outside, 'linked'), { recursive: true })
		await writeFile(join(outside, 'linked/SKILL.md'), '---\nname: linked\ndescription: d\n---\nbody')
		await mkdir(join(workspaceDir, 'skills/own'), { recursive: true })
		await writeFile(join(workspaceDir, 'skills/own/SKILL.md'), '---\nname: own\ndescription: d\n---\nbody')
		const presets = [createTestPreset({ workspaceDir, plugins: [skillsPlugin.configure({ sources: ['{{workspaceDir}}/skills', '{{workspaceDir}}/linked'] })] })]
		const harness = new TestHarness({ presets, systemPlugins: [skillsPlugin] })
		const reopened = new TestHarness({ presets, systemPlugins: [skillsPlugin], eventStore: harness.eventStore })
		try {
			await symlink(outside, join(workspaceDir, 'linked'))
			const session = await harness.createSession('test')
			for (const opened of [session, await reopened.openSession(session.sessionId)]) {
				const listed = await opened.callPluginMethod('skills.list', { sessionId: String(session.sessionId), agentId: String(opened.getEntryAgentId()) })
				expect(JSON.stringify(listed)).toContain('own')
				expect(JSON.stringify(listed)).not.toContain('linked')
			}
		} finally {
			await reopened.shutdown()
			await harness.shutdown()
		}
	})

	test('a file in place of a skills directory in the workspace is skipped', async () => {
		const workspace = join(base, 'workspace')
		await mkdir(workspace)
		await writeFile(join(workspace, 'skills'), 'a file')
		expect(await discoverSkills(fs, ['skills'], workspace, [workspace])).toEqual({ ok: true, value: [] })
	})

	test('an injected resource is unpacked in private, keeps its permissions and leaves nothing behind', async () => {
		const platform = createBunPlatform()
		await mkdir(join(base, 'content/fixed'), { recursive: true })
		await writeFile(join(base, 'content/fixed/run.sh'), 'content')
		await chmod(join(base, 'content/fixed/run.sh'), 0o555)
		await chmod(join(base, 'content/fixed'), 0o555)
		await platform.process.execFile('zip', ['-q', '-r', join(base, 'resource.zip'), 'fixed'], { cwd: join(base, 'content') })
		await chmod(join(base, 'content/fixed'), 0o755)

		const workspaceDir = join(base, 'workspace')
		const harness = new TestHarness({ presets: [createTestPreset({ workspaceDir, plugins: [resourcesPlugin.configure({})] })] })
		let tempRoot = ''
		let tempMode = 0
		const { process } = harness.sessionManager.getPlatform()
		const execFile = process.execFile.bind(process)
		process.execFile = async (file, args, options) => {
			if (file === 'unzip' && args[0] === '-q') {
				tempRoot = dirname(args[2])
				tempMode = (await stat(tempRoot)).mode & 0o777
			}
			const result = await execFile(file, args, options)
			// As an archive can carry it: the owner alone may not read the file.
			if (file === 'unzip' && args[0] === '-q') await chmod(join(args[args.indexOf('-d') + 1], 'fixed/run.sh'), 0o055)
			return result
		}
		try {
			const session = await harness.createSession('test')
			const injected = await session.callPluginMethod('resources.inject', {
				sessionId: String(session.sessionId),
				filename: 'resource.zip',
				mimeType: 'application/zip',
				size: 1,
				fileBuffer: await readFile(join(base, 'resource.zip')),
			})
			expect(injected).toMatchObject({ ok: true })
			expect(tempMode).toBe(0o700)
			expect(await fs.exists(tempRoot)).toBe(false)
			expect((await stat(join(workspaceDir, 'fixed/run.sh'))).mode & 0o777).toBe(0o555)
		} finally {
			await chmod(join(workspaceDir, 'fixed'), 0o755).catch(() => {})
			await harness.shutdown()
		}
	})

	test('uploads of one session do not reach the uploads of another through a link', async () => {
		const dataPath = join(base, 'data')
		const dataFileStore = new SessionFileStore(dataPath, undefined, false, fs, 'session')
		const harness = new TestHarness({
			presets: [createTestPreset({ plugins: [uploadsPlugin.configure({ dataFileStore, preprocessorRegistry: new PreprocessorRegistry() })] })],
		})
		try {
			const other = join(dataPath, 'sessions/other/uploads')
			await mkdir(other, { recursive: true })
			const session = await harness.createSession('test')
			const own = join(dataPath, 'sessions', String(session.sessionId))
			await mkdir(own, { recursive: true })
			const upload = () => session.callPluginMethod('uploads.upload', {
				sessionId: String(session.sessionId),
				filename: 'a.txt',
				mimeType: 'text/plain',
				size: 1,
				fileBuffer: Buffer.from('a'),
			}).then((result) => result.ok, () => false)

			expect(await upload()).toBe(true)
			await rm(join(own, 'uploads'), { recursive: true })
			await symlink(other, join(own, 'uploads'))
			expect(await upload()).toBe(false)
			expect(await readdir(other)).toEqual([])
		} finally {
			await harness.shutdown()
		}
	})
})
