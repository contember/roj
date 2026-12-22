import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { EVENTS_DIR, SESSION_LOG_FILE } from '~/core/events/session-record.js'
import { IMAGE_CACHE_DIR } from '~/core/image/resize-cache.js'
import { confineFs, type FileSystem } from '~/platform/fs.js'
import type { ProcessRunner } from '~/platform/process.js'
import type { Logger } from '../../lib/logger/logger.js'
import type { ForkSnapshotOptions, SnapshotRefs, Snapshotter } from './snapshotter.js'

/** The host's record of the session is not the agent's to read or restore. */
const HOST_RECORD = [EVENTS_DIR, SESSION_LOG_FILE].map((path) => `root:"${path}"`)
/** Passed with each command, because an ignore file or the repository's configuration is the agent's to change. */
const SESSION_CONFIG = [
	'--config',
	`snapshot.auto-track=~(${[...HOST_RECORD, 'root:".roj"', `root:"${IMAGE_CACHE_DIR}"`].join(' | ')})`,
	// A git repository shared with the agent would make jj track what the agent commits there; a fork copies only `.jj`.
	'--config',
	'git.colocate=false',
]

/**
 * Run a command and return stdout as string.
 * Returns undefined if the command fails.
 */
function runCommand(process: ProcessRunner, command: string, args: string[], cwd: string): Promise<string | undefined> {
	return new Promise((resolve) => {
		const child = process.spawn(command, args, { cwd })
		let stdout = ''
		let stderr = ''
		child.stdout?.on('data', (data: Buffer) => {
			stdout += data.toString()
		})
		child.stderr?.on('data', (data: Buffer) => {
			stderr += data.toString()
		})
		child.on('error', () => resolve(undefined))
		child.on('close', (code) => {
			if (code === 0) {
				resolve(stdout.trim())
			} else {
				resolve(undefined)
			}
		})
	})
}

export interface JjSnapshotterDeps {
	fs: FileSystem
	process: ProcessRunner
}

/**
 * JJ (Jujutsu VCS) based snapshotter.
 *
 * Creates JJ repositories in session and workspace directories
 * and takes snapshots by reading the current commit ID.
 */
export class JjSnapshotter implements Snapshotter {
	private readonly fs: FileSystem
	private readonly process: ProcessRunner

	constructor(
		private readonly sessionDir: string,
		private readonly workspaceDir: string | undefined,
		private readonly logger: Logger,
		deps: JjSnapshotterDeps,
	) {
		this.fs = deps.fs
		this.process = deps.process
	}

	/** Agent commands can write to these directories, so a link in one must not lead the host elsewhere. */
	private confinedFs(source?: ForkSnapshotOptions): FileSystem {
		const dirs = [this.sessionDir, this.workspaceDir, source?.sourceSessionDir, source?.sourceWorkspaceDir]
		return confineFs(this.fs, dirs.filter((dir) => dir !== undefined))
	}

	async init(): Promise<void> {
		const fs = this.confinedFs()
		await fs.mkdir(this.sessionDir, { recursive: true })
		await this.prepareRepo(this.sessionDir, async () => {
			const repo = join(this.sessionDir, '.jj')
			if (!(await fs.exists(repo))) await this.createSessionRepo(fs, repo)
			// jj writes this only for a shared repository. Without it, git commands of the agent would commit, stash or clean `.jj`.
			const ignore = join(repo, '.gitignore')
			if (!(await fs.exists(ignore))) await fs.writeFile(ignore, '/*\n')
			await this.untrackHostRecord()
		})

		const { workspaceDir } = this
		if (workspaceDir) {
			await fs.mkdir(workspaceDir, { recursive: true })
			await this.prepareRepo(workspaceDir, async () => {
				if (await fs.exists(join(workspaceDir, '.jj'))) return
				if ((await runCommand(this.process, 'jj', ['git', 'init'], workspaceDir)) === undefined) throw new Error('jj could not create a repository')
			})
		}
	}

	/** A session works without snapshots, and the agent can put anything at `.jj`, so a failure is only logged. */
	private async prepareRepo(dir: string, prepare: () => Promise<void>): Promise<void> {
		try {
			await prepare()
			this.logger.debug('JJ repo ready', { dir })
		} catch (error) {
			this.logger.warn('JJ repo could not be prepared', { dir, error: error instanceof Error ? error.message : String(error) })
		}
	}

	async initFromFork(options: ForkSnapshotOptions): Promise<void> {
		const fs = this.confinedFs(options)
		// Session dir: copy .jj/ from source, restore working copy
		await fs.mkdir(this.sessionDir, { recursive: true })
		await fs.cp(join(options.sourceSessionDir, '.jj'), join(this.sessionDir, '.jj'), { recursive: true })

		await this.untrackHostRecord()
		if (options.sessionRef) {
			// Not `edit`: it would bring the source's record along and replace the fork's own.
			await this.runInSession(['restore', '--from', options.sessionRef, `~(${HOST_RECORD.join(' | ')})`])
			this.logger.debug('JJ fork: session dir restored', { dir: this.sessionDir, ref: options.sessionRef })
		} else {
			this.logger.debug('JJ fork: session dir copied (no ref to restore)', { dir: this.sessionDir })
		}

		// Workspace dir: copy .jj/ from source workspace, restore working copy
		if (this.workspaceDir && options.sourceWorkspaceDir) {
			await fs.mkdir(this.workspaceDir, { recursive: true })
			await fs.cp(join(options.sourceWorkspaceDir, '.jj'), join(this.workspaceDir, '.jj'), { recursive: true })

			if (options.workspaceRef) {
				await runCommand(this.process, 'jj', ['edit', options.workspaceRef], this.workspaceDir)
				this.logger.debug('JJ fork: workspace dir restored', { dir: this.workspaceDir, ref: options.workspaceRef })
			} else {
				this.logger.debug('JJ fork: workspace dir copied (no ref to restore)', { dir: this.workspaceDir })
			}
		}
	}

	/** Created in a directory of its own, because jj refuses to start a separate repository beside the agent's `.git`. */
	private async createSessionRepo(fs: FileSystem, repo: string): Promise<void> {
		const create = async (dir: string): Promise<void> => {
			if ((await this.runInSession(['git', 'init'], dir)) === undefined) throw new Error('jj could not create a repository')
		}
		// Not a copy: an interrupted one would pass for a repository at the next start.
		if (!fs.rename) return await create(this.sessionDir)
		const staging = join(this.sessionDir, `.jj-init-${randomUUID()}`)
		await fs.mkdir(staging)
		try {
			await create(staging)
			await fs.rename(join(staging, '.jj'), repo)
		} finally {
			await fs.rm(staging, { recursive: true, force: true })
		}
	}

	private runInSession(args: string[], cwd = this.sessionDir): Promise<string | undefined> {
		return runCommand(this.process, 'jj', [...SESSION_CONFIG, ...args], cwd)
	}

	/** The configuration decides about new files only: jj goes on tracking what a repository already holds. */
	private async untrackHostRecord(): Promise<void> {
		await this.runInSession(['file', 'untrack', ...HOST_RECORD])
	}

	async snapshot(): Promise<SnapshotRefs> {
		const [sessionRef, workspaceRef] = await Promise.all([
			this.snapshotDir(this.sessionDir, SESSION_CONFIG),
			this.workspaceDir ? this.snapshotDir(this.workspaceDir) : Promise.resolve(undefined),
		])

		return { sessionRef, workspaceRef }
	}

	private async snapshotDir(dir: string, config: string[] = []): Promise<string | undefined> {
		const result = await runCommand(this.process, 'jj', [...config, 'log', '-r', '@', '--no-graph', '-T', 'commit_id'], dir)
		if (!result) {
			this.logger.warn('JJ snapshot failed', { dir })
		}
		return result
	}
}
