/**
 * Bun/Node platform adapter factory.
 *
 * Provides concrete implementations of `@roj-ai/sdk`'s Platform interface
 * using `node:fs/promises`, `node:child_process`, and `node:os`.
 */

import { tmpdir } from 'node:os'
import { JsImageResizer } from '../core/image/js-resizer.js'
import { VipsImageResizer } from '../core/image/vips-resizer.js'
import { createTimerScheduler } from '../platform/index.js'
import type { Platform } from '../platform/index.js'
import { createBunFileSystem } from './fs.js'
import { createBunProcessRunner } from './process.js'
import { createBunShellRunner } from './shell.js'

export function createBunPlatform(): Platform {
	const fs = createBunFileSystem()
	const process = createBunProcessRunner()
	const tmpDir = tmpdir()
	return {
		fs,
		process,
		scheduler: createTimerScheduler(),
		shell: createBunShellRunner(),
		// The vips binaries resize; where they are missing, the JS resizer does.
		imageResizer: new VipsImageResizer({ fs, process, tmpDir, fallback: new JsImageResizer({ fs, tmpDir }) }),
		tmpDir,
	}
}

export { createBunFileSystem, createBunProcessRunner, createBunShellRunner }
export { buildBwrapArgs, type BwrapOptions } from './shell.js'
export {
	createServerLifecycle,
	runServerStartup,
	ServerCleanupError,
	shutdownFromSignal,
	StartupInterruptedError,
	type ServerLifecycle,
	type ServerLifecycleOptions,
	type ServerSignal,
	type SignalListenerRegistry,
	type StartupStage,
} from './server-lifecycle.js'
