/**
 * Platform adapter backed by a kompjutr workspace.
 *
 * Lets `@roj-ai/sdk` run against a filesystem and git runtime that are SQLite
 * rows rather than files on a disk — inside a Durable Object, or anywhere else
 * that can hand kompjutr a SQL storage.
 */

import type { Platform, Scheduler, ShellConfinement } from '@roj-ai/sdk/platform'
import { JsImageResizer } from '@roj-ai/sdk/image-resizer'
import { createTimerScheduler } from '@roj-ai/sdk/platform'
import type { Git, Workspace } from '@kompjutr/do'
import { KompjutrEventStore } from './event-store.js'
import { createKompjutrFileSystem } from './fs.js'
import { createKompjutrGitClient } from './git.js'
import { KompjutrLLMCallLog } from './llm-call-log.js'
import type { KompjutrLLMCallLogOptions } from './llm-call-log.js'
import { createUnsupportedProcessRunner } from './process.js'
import { KompjutrSessionLog } from './session-log.js'
import { createKompjutrShellRunner } from './shell.js'

export interface KompjutrPlatformOptions {
	/** Scratch directory, created if it is not there. Defaults to `/tmp`. */
	tmpDir?: string
	/**
	 * Drives the agent loop's re-entry. Defaults to timers, which is correct
	 * while the process lives and lost when it does not. A Durable Object passes
	 * an alarm-backed scheduler so a wake survives its isolate.
	 */
	scheduler?: Scheduler
	/** Retention and column ceiling for the LLM call log. */
	llmCallLog?: KompjutrLLMCallLogOptions
	/**
	 * How shell commands are confined. `paths` mounts each run's grants as its
	 * only filesystem; `host` means the workspace holds one session's files.
	 * Defaults to `none`.
	 */
	shellConfinement?: ShellConfinement
}

/**
 * Decode budget of the JS image resizer, a guess at what a Durable Object isolate's 128 MB leaves to it: an RGB PNG
 * up to ~3.8 MP (2560×1440) shrinks; a JPEG over the dimension limit does not, and reaches the model as a note.
 */
const ISOLATE_MAX_DECODE_BYTES = 48 * 1024 * 1024

export function createKompjutrPlatform(workspace: Workspace, options: KompjutrPlatformOptions = {}): Platform {
	const tmpDir = options.tmpDir ?? '/tmp'
	// A fresh workspace holds only `/`, and the port promises tmpDir is there.
	workspace.filesystem.mkdir(tmpDir, { recursive: true })

	const git = workspaceGit(workspace)
	const fs = createKompjutrFileSystem({
		compat: workspace.fs,
		filesystem: workspace.filesystem,
	})

	return {
		fs,
		process: createUnsupportedProcessRunner(),
		imageResizer: new JsImageResizer({ fs, tmpDir, maxDecodeBytes: ISOLATE_MAX_DECODE_BYTES }),
		shell: createKompjutrShellRunner({
			filesystem: workspace.filesystem,
			git,
			confinement: options.shellConfinement,
		}),
		git: git && createKompjutrGitClient(git),
		// Omit fsRevision: kompjutr 0.1.2 does not bump it for Git-only mutations.
		// Rows, not files: both logs live in the same database as the filesystem,
		// and an append there is one statement against a ranged write through it.
		sessionLog: new KompjutrSessionLog(workspace.db),
		llmCallLog: new KompjutrLLMCallLog(workspace.db, options.llmCallLog),
		scheduler: options.scheduler ?? createTimerScheduler(),
		tmpDir,
	}
}

/** The getter throws unless `WorkspaceOptions.git` was set — the only signal a workspace gives. */
function workspaceGit(workspace: Workspace): Git | undefined {
	try {
		return workspace.git
	} catch {
		return undefined
	}
}

export { KompjutrEventStore } from './event-store.js'
export { createKompjutrFileSystem } from './fs.js'
export type { KompjutrFileSystemOptions } from './fs.js'
export { createKompjutrGitClient } from './git.js'
export { KompjutrLLMCallLog } from './llm-call-log.js'
export type { KompjutrLLMCallLogOptions } from './llm-call-log.js'
export { createUnsupportedProcessRunner } from './process.js'
export { KompjutrSessionLog } from './session-log.js'
export { createKompjutrShellRunner } from './shell.js'
export type { KompjutrShellRunnerOptions } from './shell.js'
