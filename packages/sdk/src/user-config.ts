/**
 * User Configuration type + defineConfig helper.
 *
 * The runtime loader (`loadUserConfig`) lives in the Bun runtime package
 * since it performs dynamic imports that require a runtime context.
 */

import { isAbsolute, resolve } from 'node:path'
import type { SessionPluginConfig } from '~/core/plugins/plugin-builder.js'
import type { Preset } from '~/core/preset/index.js'
import type { ArchiveLimitOverrides } from '~/lib/archive/index.js'
import type { SandboxedPreset } from '~/lib/sandbox/layout.js'
import type { ExtraBind } from '~/plugins/shell/plugin.js'

/**
 * The config a host must hand to `bootstrap` for sessions to be built the way
 * the user declared them. Server option types extend it, so a new entry point
 * cannot quietly forward the presets alone.
 */
export interface SessionDefaults {
	/** Presets available in this configuration */
	presets: Preset[]
	/** Sandbox (bwrap) posture for presets that do not set their own `sandboxed` (default: false) */
	sandboxed?: boolean
	/**
	 * Extra paths to bind-mount inside the bwrap sandbox, for presets whose shell
	 * plugin declares none; services, post-inject commands and git polling get them too.
	 * `path` is on the host, `destPath` inside the sandbox.
	 */
	extraBinds?: ExtraBind[]
	/**
	 * The directory that holds the workspaces of sandboxed sessions, each directly in it, when the host names a
	 * workspace as it creates a session. A preset's own `workspaceDir` needs no entry here.
	 */
	workspacesDir?: string
	/**
	 * Upload limits of this agent, for one that takes larger attachments than the
	 * defaults (10 MB per file; 500 entries and 100 MiB unpacked per ZIP; 120 s of
	 * preprocessing). A limit the host sets itself (env, server config) wins.
	 */
	uploads?: UploadSettings
}

/**
 * User configuration for the agent server.
 */
export interface RojConfig extends SessionDefaults {
	/** Base directory for sessions (default: cwd) */
	sessionsDir?: string
	/** Enable snapshotter for tracking file changes (e.g. 'jj' for Jujutsu VCS) */
	snapshotter?: 'jj'
	/**
	 * Local resource registry — files (typically ZIPs) on disk addressable by slug,
	 * standing in for the platform's resource service. The standalone server reads
	 * these at startup and injects them into new sessions whose preset declares a
	 * matching `defaultResourceSlugs` entry, mirroring roj-platform's
	 * `inject-resources` step.
	 *
	 * `path` is resolved relative to the config file directory.
	 */
	localResources?: LocalResource[]
	/**
	 * Bundle runtime delivery mode. When `external: true`, `roj build` emits a
	 * bundle that imports `@roj-ai/*` from the sandbox's installed SDK at run
	 * time instead of inlining it. The platform resolves the actual SDK version
	 * from `rojVersion` (build-time) and the lock policy below; only `lockMinor`
	 * is user-controllable — major is always locked, patch always floats.
	 */
	runtime?: RuntimeConfig
}

export interface UploadSettings {
	/** Largest accepted attachment in bytes. */
	maxFileSize?: number
	/** Aggregate limits across every ZIP nested in one attachment. */
	archiveLimits?: ArchiveLimitOverrides
	/** Bound on one preprocessing run (extraction, image classification) in ms; default 120 s. */
	processingTimeoutMs?: number
}

export interface RuntimeConfig {
	/** Opt into externalized SDK loading. Default: false (self-contained bundle). */
	external?: boolean
	/** When true, only patch versions float; minor is pinned to build-time. Default: true. Ignored when external !== true. */
	lockMinor?: boolean
}

export interface LocalResource {
	/** Resource slug — matched against preset.defaultResourceSlugs */
	slug: string
	/** Filesystem path to the resource file (typically a .zip), relative to the config file */
	path: string
	/** Optional human-readable name surfaced in inject-resource metadata */
	name?: string
}

/**
 * Type sugar for defining configuration (like Vite, Vitest, etc.).
 * Provides better DX with type inference.
 */
export function defineConfig(config: RojConfig): RojConfig {
	return config
}

const SHELL_PLUGIN_NAME = 'shell'

/**
 * Fold the top-level sandbox settings into every preset, so a config that
 * declares them takes effect. A preset that sets its own value keeps it.
 *
 * `bootstrap` calls this, and every host goes through `bootstrap` — an entry
 * point should forward its `SessionDefaults` rather than fold them itself.
 */
export function applySandboxSettings(settings: SessionDefaults): Preset[] {
	return settings.presets.map(preset => {
		const plugins = settings.extraBinds !== undefined ? withExtraBinds(preset.plugins, settings.extraBinds) : preset.plugins
		return {
			...preset,
			sandboxed: preset.sandboxed ?? settings.sandboxed ?? false,
			plugins,
		}
	})
}

/** One-line summary of the resolved sandbox posture, for startup logging. */
export function describeSandboxPosture(presets: Preset[]): string {
	const on = presets.filter(p => p.sandboxed).map(p => p.id)
	const off = presets.filter(p => !p.sandboxed).map(p => p.id)
	if (on.length === 0) return 'off'
	if (off.length === 0) return 'on'
	return `on for ${on.join(', ')}; off for ${off.join(', ')}`
}

/**
 * Presets whose shell plugin sets `sandbox.enabled: true` while nothing makes the session sandboxed.
 * `sandbox` only tunes the confinement of a sandboxed session, so their commands run unconfined.
 */
export function findIneffectiveSandboxes(presets: Preset[]): string[] {
	return presets.filter(preset => {
		const config = shellConfigOf(preset.plugins)
		if (preset.sandboxed || !config || ('sandboxed' in config && config.sandboxed === true)) return false
		const sandbox = 'sandbox' in config ? config.sandbox : undefined
		return typeof sandbox === 'object' && sandbox !== null && 'enabled' in sandbox && sandbox.enabled === true
	}).map(preset => preset.id)
}

/** Read the `uploads` of a config file; `bootstrap` checks the values themselves. */
export function parseUploadSettings(raw: unknown, configPath: string): UploadSettings | undefined {
	if (raw === undefined) return undefined
	if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
		throw new Error(`'uploads' must be an object: ${configPath}`)
	}
	rejectUnknownKeys('uploads', raw, ['maxFileSize', 'archiveLimits', 'processingTimeoutMs'], configPath)
	const maxFileSize = 'maxFileSize' in raw ? raw.maxFileSize : undefined
	if (maxFileSize !== undefined && typeof maxFileSize !== 'number') {
		throw new Error(`'uploads.maxFileSize' must be a number: ${configPath}`)
	}
	const processingTimeoutMs = 'processingTimeoutMs' in raw ? raw.processingTimeoutMs : undefined
	if (processingTimeoutMs !== undefined && typeof processingTimeoutMs !== 'number') {
		throw new Error(`'uploads.processingTimeoutMs' must be a number: ${configPath}`)
	}
	const archiveLimits = 'archiveLimits' in raw ? raw.archiveLimits : undefined
	if (archiveLimits === undefined) return { maxFileSize, processingTimeoutMs }
	if (typeof archiveLimits !== 'object' || archiveLimits === null || Array.isArray(archiveLimits)) {
		throw new Error(`'uploads.archiveLimits' must be an object: ${configPath}`)
	}
	rejectUnknownKeys('uploads.archiveLimits', archiveLimits, ['maxEntries', 'maxTotalUncompressedSize'], configPath)
	const maxEntries = 'maxEntries' in archiveLimits ? archiveLimits.maxEntries : undefined
	const maxTotalUncompressedSize = 'maxTotalUncompressedSize' in archiveLimits ? archiveLimits.maxTotalUncompressedSize : undefined
	if (maxEntries !== undefined && typeof maxEntries !== 'number') {
		throw new Error(`'uploads.archiveLimits.maxEntries' must be a number: ${configPath}`)
	}
	if (maxTotalUncompressedSize !== undefined && typeof maxTotalUncompressedSize !== 'number') {
		throw new Error(`'uploads.archiveLimits.maxTotalUncompressedSize' must be a number: ${configPath}`)
	}
	return { maxFileSize, processingTimeoutMs, archiveLimits: { maxEntries, maxTotalUncompressedSize } }
}

/** A misspelt limit would otherwise leave the default in force without a word. */
function rejectUnknownKeys(name: string, value: object, known: readonly string[], configPath: string): void {
	const unknown = Object.keys(value).filter(key => !known.includes(key))
	if (unknown.length > 0) {
		throw new Error(`'${name}' has unknown keys ${unknown.join(', ')}: ${configPath}`)
	}
}

/**
 * Validate the `extraBinds` of a config file. A relative host `path` resolves
 * against the config directory, the way `localResources` does. `destPath` names
 * a location inside the sandbox, so it has nothing to resolve against and must
 * already be absolute.
 */
export function parseExtraBinds(raw: unknown, configDir: string, configPath: string): ExtraBind[] | undefined {
	if (raw === undefined) return undefined
	if (!Array.isArray(raw)) {
		throw new Error(`'extraBinds' must be an array: ${configPath}`)
	}

	const entries: unknown[] = raw
	return entries.map((entry, i) => {
		if (typeof entry !== 'object' || entry === null) {
			throw new Error(`extraBinds[${i}] must be an object: ${configPath}`)
		}
		const path = 'path' in entry ? entry.path : undefined
		const mode = 'mode' in entry ? entry.mode : undefined
		const destPath = 'destPath' in entry ? entry.destPath : undefined
		if (typeof path !== 'string' || !path) {
			throw new Error(`extraBinds[${i}] missing required 'path': ${configPath}`)
		}
		if (mode !== 'rw' && mode !== 'ro') {
			throw new Error(`extraBinds[${i}] 'mode' must be 'rw' or 'ro': ${configPath}`)
		}
		if (destPath !== undefined && (typeof destPath !== 'string' || !isAbsolute(destPath))) {
			throw new Error(`extraBinds[${i}] 'destPath' must be an absolute path inside the sandbox: ${configPath}`)
		}
		return { path: isAbsolute(path) ? path : resolve(configDir, path), mode, destPath }
	})
}

/** Validate the `workspacesDir` of a config file. A relative path resolves against the config directory. */
export function parseWorkspacesDir(raw: unknown, configDir: string, configPath: string): string | undefined {
	if (raw === undefined) return undefined
	if (typeof raw !== 'string' || !raw) throw new Error(`'workspacesDir' must be a path: ${configPath}`)
	return resolve(configDir, raw)
}

/** The presets whose sessions run confined commands, each with the one list of host paths that all of them reach. */
export function sandboxedPresets(presets: readonly Preset[], defaultBinds: readonly ExtraBind[] | undefined): SandboxedPreset[] {
	return presets.flatMap((preset) => {
		const binds = sandboxBinds(preset, defaultBinds)
		return binds ? [{ id: preset.id, workspaceDir: preset.workspaceDir, binds }] : []
	})
}

/**
 * The one list of host paths that every confined command of a preset's sessions reaches: the shell plugin's, else
 * the host's default. Undefined when neither the preset nor its shell plugin is sandboxed.
 */
export function sandboxBinds(preset: Preset, defaultBinds: readonly ExtraBind[] | undefined): readonly ExtraBind[] | undefined {
	const config = shellConfigOf(preset.plugins)
	const sandboxed = preset.sandboxed || (config && 'sandboxed' in config && config.sandboxed === true)
	if (!sandboxed) return undefined
	const sandbox = config && 'sandbox' in config ? config.sandbox : undefined
	const writable = typeof sandbox === 'object' && sandbox !== null && 'writablePaths' in sandbox ? sandbox.writablePaths : undefined
	return [
		// The shell resolves a relative path against the working directory when it runs, which not every host has.
		...((config && 'extraBinds' in config ? parseExtraBinds(config.extraBinds, '.', 'shell plugin config') : undefined) ?? defaultBinds ?? []),
		...parseWritablePaths(writable).map((path): ExtraBind => ({ path, mode: 'rw' })),
	]
}

function parseWritablePaths(raw: unknown): string[] {
	if (raw === undefined) return []
	const entries: unknown[] | undefined = Array.isArray(raw) ? raw : undefined
	if (!entries?.every(entry => typeof entry === 'string')) throw new Error(`'sandbox.writablePaths' must be an array of paths: shell plugin config`)
	return entries
}

/** The last entry counts, as it does for the session's plugins. */
function shellConfigOf(plugins: SessionPluginConfig[] | undefined): object | undefined {
	const config = plugins?.filter(plugin => plugin.pluginName === SHELL_PLUGIN_NAME).at(-1)?.config
	return typeof config === 'object' && config !== null ? config : undefined
}

function withExtraBinds(
	plugins: SessionPluginConfig[] | undefined,
	extraBinds: ExtraBind[],
): SessionPluginConfig[] | undefined {
	return plugins?.map(entry => {
		if (entry.pluginName !== SHELL_PLUGIN_NAME) return entry
		const current = entry.config
		if (typeof current !== 'object' || current === null) return entry
		if ('extraBinds' in current && current.extraBinds !== undefined) return entry
		return { ...entry, config: { ...current, extraBinds } }
	})
}
