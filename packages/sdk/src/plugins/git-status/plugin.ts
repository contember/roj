/**
 * Git Status Plugin
 *
 * Reports the git state of a session's workspace — commits ahead of the default
 * branch, uncommitted files, last commit metadata — as a `git_status_changed`
 * notification whenever the snapshot moves. The worker DO persists the last one
 * into its session table so versions sidebars and publish bars render without
 * reaching into the sandbox on every page view.
 *
 * `platform.git` answers the four questions directly, which is how a host with no
 * process table takes part. Without the port the plugin shells out to `git`, as
 * it always has.
 *
 * *When* it reads is a host question too, because who may write the workspace is.
 * Where the scheduler delivers its own wakes the process outlives them, so roj is
 * not the only writer — an editor and dev servers touch the same directory, and
 * nothing but a clock sees those: the 2 s poll runs there exactly as before. A
 * host evicted between wakes has no such writer, and a repeating wake would keep
 * it awake replaying its event log every period. So there nothing is armed: the
 * plugin refreshes at the turn boundary that follows a tool call, and answers
 * `git-status.refresh` when a client pulls.
 *
 * Where `platform.fsRevision` exists, the answer already in hand is replayed while
 * that counter stands still. It covers the whole host filesystem, so a write in a
 * neighbouring session costs this one a recomputation it did not need — the only
 * direction a cache over a working tree may err.
 */

import { definePlugin } from '~/core/plugins/index.js'
import type { SessionId } from '~/core/sessions/schema.js'
import { sessionIdSchema } from '~/core/sessions/schema.js'
import type { SessionEnvironment } from '~/core/sessions/session-environment.js'
import type { Logger } from '~/lib/logger/logger.js'
import { SandboxError } from '~/lib/sandbox/layout.js'
import { prepareWorkspaceCommand, probeSandbox, stderrOf } from '~/lib/sandbox/workspace-command.js'
import { inheritHostEnv } from '~/lib/utils/host-env.js'
import { Ok } from '~/lib/utils/result.js'
import type { FileSystem } from '~/platform/fs.js'
import type { FsRevision } from '~/platform/fs-revision.js'
import type { GitClient } from '~/platform/git.js'
import type { ExecFileResult, ProcessRunner } from '~/platform/process.js'
import { isLiveScheduler } from '~/platform/scheduler.js'
import z from 'zod/v4'

const POLL_INTERVAL_MS = 2000
const GIT_TIMEOUT_MS = 5000
const DEFAULT_BRANCH_FALLBACK = 'main'
/** A read must not take `index.lock`, or the agent's own concurrent `git add` fails on it. */
const GIT_READ = ['--no-optional-locks']

const gitStatusSnapshotSchema = z.object({
	committedAhead: z.number(),
	uncommittedFiles: z.number(),
	lastCommitAt: z.number().nullable(),
	lastCommitMessage: z.string().nullable(),
})

const gitStatusChangedSchema = z.object({
	sessionId: sessionIdSchema,
	...gitStatusSnapshotSchema.shape,
	updatedAt: z.number(),
})

type GitStatusSnapshot = z.infer<typeof gitStatusSnapshotSchema>
type GitStatusChanged = z.infer<typeof gitStatusChangedSchema>

interface SessionGitStatus {
	/** Whether this host has a clock of its own; false means nothing may be armed. */
	polls: boolean
	/** The 2 s interval, on polling hosts only. */
	interval?: ReturnType<typeof setInterval>
	/** Last snapshot handed to clients — what a new one is compared against. */
	lastSnapshot?: GitStatusSnapshot
	/** Last snapshot and the filesystem revision it was read at, replayed while that revision stands. */
	gated?: { revision: number; snapshot: GitStatusSnapshot }
	defaultBranch?: string
	/** A tool wrote in this workspace since the last turn boundary. */
	touched: boolean
}

interface GitStatusPluginContext {
	sessions: Map<SessionId, SessionGitStatus>
	runtimeActivity: import('~/core/sessions/runtime-activity.js').SessionRuntimeActivity
	notify: import('~/core/sessions/context.js').SessionContext['notify']
}

export interface GitStatusPluginConfig {
	/** Compare against this ref instead of the detected local default branch, e.g. origin/main. */
	baseBranch?: string
	/** Treat a missing baseline as an unpublished branch; by default no snapshot is emitted. */
	missingBase?: 'all'
}

/**
 * The slice of a context a read needs. Session hooks, agent hooks and the method
 * handler all satisfy it, so all three share one code path.
 */
interface GitStatusCallContext {
	sessionId: SessionId
	sessionState: { workspaceDir?: string }
	environment: SessionEnvironment
	platform: { fs: FileSystem; git?: GitClient; process: ProcessRunner; fsRevision?: FsRevision }
	logger: Logger
	notify: (type: 'git_status_changed', payload: GitStatusChanged) => void
	pluginContext: GitStatusPluginContext
	pluginConfig?: GitStatusPluginConfig
}

export const gitStatusPlugin = definePlugin('git-status')
	.order(150)
	.pluginConfig<GitStatusPluginConfig>()
	.notification('git_status_changed', { schema: gitStatusChangedSchema })
	.context(async (ctx): Promise<GitStatusPluginContext> => ({ sessions: new Map(), runtimeActivity: ctx.runtimeActivity, notify: ctx.notify }))
	.method('refresh', {
		input: z.object({}),
		output: z.object({ snapshot: gitStatusSnapshotSchema.nullable() }),
		// The pull half of the contract: a client that just opened the session, or a
		// host with no clock, asks instead of waiting for a poll to notice.
		handler: async (ctx) => Ok({ snapshot: await refresh(ctx) }),
	})
	.sessionHook('onSessionReady', async (ctx) => {
		if (!ctx.sessionState.workspaceDir) return

		const polls = isLiveScheduler(ctx.platform.scheduler)
		const entry: SessionGitStatus = { polls, touched: false }
		ctx.pluginContext.sessions.set(ctx.sessionId, entry)
		if (!polls) return

		const poll = () => {
			const operation = ctx.pluginContext.runtimeActivity.tryOperation('git-status:poll')
			if (!operation) return
			void refresh({ ...ctx, notify: (type, payload) => ctx.pluginContext.notify(type, payload, operation.activity) }).finally(() => operation.release())
		}
		poll()
		entry.interval = setInterval(poll, POLL_INTERVAL_MS)
	})
	.hook('afterToolCall', async (ctx) => {
		// Only a mark: the read itself waits for the turn to end, and is skipped if no tool ran.
		const entry = ctx.pluginContext.sessions.get(ctx.sessionId)
		if (entry) entry.touched = true
		return null
	})
	.hook('onComplete', async (ctx) => {
		const entry = ctx.pluginContext.sessions.get(ctx.sessionId)
		// A polling host already has this covered; elsewhere the turn boundary is the
		// one moment the workspace demonstrably changed and nothing is armed.
		if (!entry || entry.polls || !entry.touched) return null
		entry.touched = false
		await refresh(ctx)
		return null
	})
	.sessionHook('onSessionClose', async (ctx) => {
		const entry = ctx.pluginContext.sessions.get(ctx.sessionId)
		if (entry?.interval) clearInterval(entry.interval)
		ctx.pluginContext.sessions.delete(ctx.sessionId)
	})
	.build()

/** Read the workspace's git state, notifying if it moved. Never rejects. */
async function refresh(ctx: GitStatusCallContext): Promise<GitStatusSnapshot | null> {
	const sessionId = ctx.sessionId
	const entry = ctx.pluginContext.sessions.get(sessionId)
	const workdir = ctx.sessionState.workspaceDir
	if (!entry || !workdir) return null

	try {
		// Read the revision before the git calls, never after: a write landing while
		// they run belongs to the next answer, and stamping the revision it produced
		// would bury it.
		const revision = await currentRevision(ctx)
		const gated = entry.gated
		if (revision !== undefined && gated?.revision === revision) return gated.snapshot

		const git = ctx.platform.git
		const gitRunner = workspaceGitRunner(ctx)

		let baseBranch = ctx.pluginConfig?.baseBranch ?? entry.defaultBranch
		if (!baseBranch) {
			const detected = git
				? await detectDefaultBranchOverPort(git, workdir)
				: await detectDefaultBranch(gitRunner)
			baseBranch = detected ?? DEFAULT_BRANCH_FALLBACK
			entry.defaultBranch = baseBranch
		}

		const snapshot = git
			? await computeGitStatusOverPort(git, workdir, baseBranch, ctx.pluginConfig?.missingBase)
			: await computeGitStatus(gitRunner, baseBranch, ctx.pluginConfig?.missingBase)
		if (!snapshot) {
			ctx.logger.warn('git-status: snapshot failed', { sessionId, workdir, baseBranch })
			return null
		}

		// The runtime may have been unloaded while the reads ran — onSessionClose drops
		// the entry — and a notification then lands on nobody.
		if (ctx.pluginContext.sessions.get(sessionId) !== entry) return null

		// Only a completed read is worth gating on; a failure is not the filesystem's doing.
		if (revision !== undefined) entry.gated = { revision, snapshot }

		const last = entry.lastSnapshot
		entry.lastSnapshot = snapshot
		if (!last || !snapshotsEqual(last, snapshot)) {
			ctx.notify('git_status_changed', { sessionId, ...snapshot, updatedAt: Date.now() })
		}
		return snapshot
	} catch (err) {
		ctx.logger.warn('git-status refresh failed', { sessionId, err: err instanceof Error ? err.message : String(err) })
		return null
	}
}

/**
 * The host's filesystem revision, or `undefined` when there is none to read.
 *
 * Defensive beyond the port's contract on purpose: this is an optimisation, and a
 * host that answers badly must lose the optimisation, not the feature.
 */
async function currentRevision(ctx: GitStatusCallContext): Promise<number | undefined> {
	try {
		return await ctx.platform.fsRevision?.current()
	} catch {
		return undefined
	}
}

function snapshotsEqual(a: GitStatusSnapshot, b: GitStatusSnapshot): boolean {
	return a.committedAhead === b.committedAhead
		&& a.uncommittedFiles === b.uncommittedFiles
		&& a.lastCommitAt === b.lastCommitAt
		&& a.lastCommitMessage === b.lastCommitMessage
}

async function computeGitStatusOverPort(git: GitClient, workdir: string, baseBranch: string, missingBase?: 'all'): Promise<GitStatusSnapshot | null> {
	try {
		const [committedAhead, commits, status] = await Promise.all([
			git.countAhead({ dir: workdir, base: baseBranch, missingBase }),
			git.log({ dir: workdir, depth: 1 }),
			git.status({ dir: workdir }),
		])

		const head = commits[0]
		return {
			committedAhead,
			uncommittedFiles: status.length,
			lastCommitAt: head?.committedAt ?? null,
			// The shell path reads `%s`, the subject — so take the same first line here.
			lastCommitMessage: head ? subjectOf(head.message) : null,
		}
	} catch {
		return null
	}
}

async function detectDefaultBranchOverPort(git: GitClient, workdir: string): Promise<string | null> {
	try {
		return await git.defaultBranch({ dir: workdir }) ?? null
	} catch {
		return null
	}
}

async function computeGitStatus(git: GitRunner, baseBranch: string, missingBase?: 'all'): Promise<GitStatusSnapshot | null> {
	let countOutput = await runGit(git, ['rev-list', '--count', `${baseBranch}..HEAD`])
	if (countOutput === null && missingBase === 'all' && await isMissingRef(git, baseBranch)) {
		countOutput = await runGit(git, ['rev-list', '--count', 'HEAD'])
	}
	if (countOutput === null) return null
	const committedAhead = Number.parseInt(countOutput.trim(), 10)
	if (!Number.isFinite(committedAhead)) return null

	const statusOutput = await runGit(git, ['status', '--porcelain'])
	if (statusOutput === null) return null
	const uncommittedFiles = countNonEmptyLines(statusOutput)

	const logOutput = await runGit(git, ['log', '-1', '--format=%ct|%s', 'HEAD'])
	if (logOutput === null) return null

	let lastCommitAt: number | null = null
	let lastCommitMessage: string | null = null
	const trimmed = logOutput.trim()
	if (trimmed.length > 0) {
		const [tsRaw, ...rest] = trimmed.split('|')
		const ts = Number.parseInt(tsRaw ?? '', 10)
		if (Number.isFinite(ts)) lastCommitAt = ts * 1000
		lastCommitMessage = rest.join('|').trim() || null
	}

	return { committedAhead, uncommittedFiles, lastCommitAt, lastCommitMessage }
}

/** `execFile` of git over the session's workspace, whose repository configuration can name programs for git to run. */
type GitRunner = (args: string[], options: { timeout: number; maxBuffer?: number }) => Promise<ExecFileResult>

function workspaceGitRunner(ctx: GitStatusCallContext): GitRunner {
	return async (args, options) => {
		const prepared = await prepareWorkspaceCommand(
			{
				file: 'git',
				args: [...GIT_READ, ...args],
				cwd: ctx.sessionState.workspaceDir,
				env: ctx.environment.sandboxed ? undefined : hostGitEnv(),
				network: false,
			},
			ctx.environment,
		)
		try {
			return await ctx.platform.process.execFile(prepared.file, prepared.args, { ...options, cwd: ctx.sessionState.workspaceDir, env: prepared.env })
		} catch (error) {
			// A program of the workspace can print the same, so only the probe, which runs none, says whether it is true.
			if (prepared.probe && stderrOf(error).startsWith('bwrap: ')) await probeSandbox(ctx.platform.process, prepared.probe, ctx.sessionState.workspaceDir)
			throw error
		}
	}
}

/** Where a host's own git looks for configuration, e.g. to switch off hooks; a confined one starts clean. */
function hostGitEnv(): Record<string, string> {
	return inheritHostEnv(['XDG_CONFIG_HOME', ...Object.keys(process.env).filter(name => name.startsWith('GIT_'))])
}

async function isMissingRef(git: GitRunner, ref: string): Promise<boolean> {
	try {
		await git(['rev-parse', '--verify', '--quiet', ref], { timeout: GIT_TIMEOUT_MS })
		return false
	} catch (error) {
		if (error instanceof Error && 'code' in error && error.code === 1) return true
		throwHostProblem(error)
		return false
	}
}

async function detectDefaultBranch(git: GitRunner): Promise<string | null> {
	const output = await runGit(git, ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'])
	if (output === null) return null
	const trimmed = output.trim()
	if (!trimmed.startsWith('origin/')) return null
	const branch = trimmed.slice('origin/'.length)
	return branch.length > 0 ? branch : null
}

async function runGit(git: GitRunner, args: string[]): Promise<string | null> {
	try {
		const { stdout } = await git(args, { timeout: GIT_TIMEOUT_MS, maxBuffer: 1024 * 1024 })
		return stdout
	} catch (error) {
		throwHostProblem(error)
		return null
	}
}

/**
 * Passes on what the host has to change, for the refresh to log. Any other failure is a matter of the repository, and
 * its message holds the whole command line and git's own output.
 */
function throwHostProblem(error: unknown): void {
	if (error instanceof SandboxError || isMissingProgram(error)) throw error
}

function isMissingProgram(error: unknown): boolean {
	return error instanceof Error && 'code' in error && error.code === 'ENOENT'
}

function subjectOf(message: string): string | null {
	return message.split('\n', 1)[0]?.trim() || null
}

function countNonEmptyLines(output: string): number {
	let count = 0
	for (const line of output.split('\n')) {
		if (line.length > 0) count += 1
	}
	return count
}
