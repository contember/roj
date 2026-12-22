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
		// Session dir: always init
		await fs.mkdir(this.sessionDir, { recursive: true })
		if (!(await fs.exists(join(this.sessionDir, '.jj')))) await this.createSessionRepo(fs)
		await this.untrackHostRecord()

		// Workspace dir: only init if .jj/ doesn't exist yet
		if (this.workspaceDir) {
			if (!(await fs.exists(join(this.workspaceDir, '.jj')))) {
				await fs.mkdir(this.workspaceDir, { recursive: true })
				await runCommand(this.process, 'jj', ['git', 'init'], this.workspaceDir)
				this.logger.debug('JJ repo initialized for workspace dir', { dir: this.workspaceDir })
			} else {
				this.logger.debug('JJ repo already exists for workspace dir', { dir: this.workspaceDir })
			}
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
	private async createSessionRepo(fs: FileSystem): Promise<void> {
		const staging = join(this.sessionDir, '.jj-init')
		await fs.rm(staging, { recursive: true, force: true })
		try {
			await fs.mkdir(staging)
			if ((await this.runInSession(['git', 'init'], staging)) === undefined) {
				this.logger.warn('JJ repo could not be created for session dir', { dir: this.sessionDir })
				return
			}
			// jj writes this only for a shared repository. Without it, git commands of the agent would commit, stash or clean `.jj`.
			await fs.writeFile(join(staging, '.jj', '.gitignore'), '/*\n')
			// At once where the platform can: a partial copy would pass for a repository at the next start.
			if (fs.rename) await fs.rename(join(staging, '.jj'), join(this.sessionDir, '.jj'))
			else await fs.cp(join(staging, '.jj'), join(this.sessionDir, '.jj'), { recursive: true })
			this.logger.debug('JJ repo initialized for session dir', { dir: this.sessionDir })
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
