/**
 * SessionManager - Session lifecycle and cache management.
 *
 * Responsibilities:
 * - Create and cache sessions
 * - Load sessions from event store
 * - Shutdown and cleanup
 */

import { join } from 'node:path'
import z4 from 'zod/v4'
import { hasWork } from '~/core/agents/agent.js'
import { COMMUNICATOR_ROLE, ORCHESTRATOR_ROLE } from '~/core/agents/agent-roles.js'
import { parseAgentWakeKey, parsePluginWakeKey } from '~/core/wake-key.js'
import { AgentId, generateAgentId } from '~/core/agents/schema.js'
import { agentEvents } from '~/core/agents/state.js'
import { type DomainError, PresetErrors, SessionErrors, ValidationErrors } from '~/core/errors.js'
import { withSessionId } from '~/core/events/test-helpers.js'
import type { DomainEvent } from '~/core/events/types.js'
import type { FileStore } from '~/core/file-store/types.js'
import { DOCUMENTS_DIR, IMAGES_DIR } from '~/core/llm/document-content.js'
import type { LLMLogger } from '~/core/llm/logger.js'
import type { LLMProvider } from '~/core/llm/provider.js'
import { DEFAULT_PLUGIN_ORDER } from '~/core/plugins/plugin-builder.js'
import type { CallerContext, ConfiguredPlugin, ManagerMethodContext, PluginDefinition, SessionCloseReason } from '~/core/plugins/plugin-builder.js'
import { AGENT_CALLER } from '~/core/plugins/plugin-builder.js'
import type { Preset } from '~/core/preset/index.js'
import { knownDefinitionNames, unknownOverrideTargets } from '~/core/preset/overrides.js'
import type { SessionMetadata } from '~/core/sessions/schema.js'
import { generateSessionId, isValidSessionId, SessionId } from '~/core/sessions/schema.js'
import type { SessionCreatedEvent, SessionOverridesPatch } from '~/core/sessions/state.js'
import { checkRecoveryNeeded, isSessionCreatedEvent, reconstructSessionState, sessionEvents } from '~/core/sessions/state.js'
import type { ToolExecutor } from '~/core/tools'
import type { ArchiveLimitOverrides } from '~/lib/archive/index.js'
import { SESSION_LOG_FILE } from '~/core/events/session-record.js'
import type { Logger } from '~/lib/logger/logger.js'
import { createSessionLogger } from '~/lib/logger/session-log.js'
import { SandboxLayout, SandboxError } from '~/lib/sandbox/layout.js'
import { copyUnlessRefused } from '~/lib/utils/fs-copy.js'
import { withDeadline } from '~/lib/utils/concurrency.js'
import { TeeLogger } from '~/lib/logger/tee.js'
import { confineFs } from '~/platform/fs.js'
import type { Platform } from '~/platform/index.js'
import { isLiveScheduler } from '~/platform/scheduler.js'
import type { Result } from '~/lib/utils/result.js'
import { Err, Ok } from '~/lib/utils/result.js'
import type { SpawnableAgentInfo } from '~/plugins/agents/index.js'
import { HISTORY_DIR } from '~/plugins/context-compact/context-compactor.js'
import { getAgentUnconsumedMailbox, selectMailboxState } from '~/plugins/mailbox/query.js'
import type { ServicePidRegistry } from '~/plugins/services/pid-registry.js'
import type { PortPool } from '~/plugins/services/port-pool.js'
import type { ServiceConfig } from '~/plugins/services/schema.js'
import type { ExtraBind } from '~/plugins/shell/plugin.js'
import { RESULTS_DIR } from '~/plugins/result-eviction/plugin.js'
import { selectSessionStats, type SessionStatsState } from '~/plugins/session-stats/index.js'
import { copyInjectedResources, type ForkedDirectories, moveInjectedResource } from '~/plugins/resources/fork.js'
import { copyUploads, markUploadInherited } from '~/plugins/uploads/fork.js'
import type { PreprocessorRegistry } from '~/plugins/uploads/preprocessor.js'
import type { UploadBlobStore } from '~/plugins/uploads/source.js'
import { USER_MESSAGES_DIR } from '~/plugins/user-chat/schema.js'
import { sandboxedPresets } from '~/user-config.js'
import { EventStore, SessionOwnershipLostError } from '../events/event-store.js'
import { createApplyEvent } from './apply-event.js'
import { rewriteEventsForFork } from './fork-utils.js'
import { isValidWriteQueueTimeoutMs, SessionStore } from './session-store.js'
import type { SessionStoreOptions } from './session-store.js'
import type { SessionEnvironment } from './session-environment.js'
import { Session, type SessionReopenRegistration, type UserOutputCallback } from './session.js'
import { SessionRuntimeActivityController, SessionRuntimeUnavailableError } from './runtime-activity.js'

/** Full texts of what the history of a session shows only in part. */
const FULL_TEXT_DIRS = [USER_MESSAGES_DIR, RESULTS_DIR, HISTORY_DIR]

const NOT_RESUMED_MESSAGE = 'Not resumed: the session holds its interrupted work until a new message or an explicit resume'

// ============================================================================
// Errors
// ============================================================================

/** How soon a wake whose guard failed is tried again by a live scheduler. */
const WAKE_GUARD_RETRY_MS = 30_000

/** A plugin's `beforeMethod` hook failed, so the method of a wake was neither called nor refused. */
class WakeGuardFailedError extends Error {}

/**
 * Internal error for session loading failures.
 * Wraps DomainError for proper error handling in async loading.
 */
class SessionLoadError extends Error {
	constructor(public readonly domainError: DomainError) {
		super(`Session load error: ${domainError.type}`)
		this.name = 'SessionLoadError'
	}
}

// ============================================================================
// SessionManager
// ============================================================================

export interface SessionManagerOptions {
	eventStore: EventStore
	llmProvider: LLMProvider
	/** Named provider instances for middleware routing */
	llmProviders?: ReadonlyMap<string, LLMProvider>
	toolExecutor: ToolExecutor
	presets: Map<string, Preset>
	logger: Logger
	basePath: string
	dataFileStore: FileStore
	onUserOutput?: UserOutputCallback
	preprocessorRegistry?: PreprocessorRegistry
	uploadBlobStore?: UploadBlobStore
	uploadProcessingTimeoutMs?: number
	uploadArchiveLimits?: ArchiveLimitOverrides
	uploadMaxFileSize?: number
	resourceArchiveLimits?: ArchiveLimitOverrides
	llmLogger?: LLMLogger
	portPool?: PortPool
	pidRegistry?: ServicePidRegistry
	/** Host-environment adapters (filesystem, process). */
	platform: Platform
	/** Host paths that confined commands reach in a sandboxed preset whose shell plugin lists none. */
	extraBinds?: readonly ExtraBind[]
	/** Holds the workspaces that callers name when they create a session of a sandboxed preset. */
	workspacesDir?: string
	systemPlugins?: readonly PluginDefinition<string, any, any, any, any>[]
	/** Evict resident runtimes after this idle period. Absent or zero disables eviction. */
	sessionIdleTimeoutMs?: number
	/**
	 * Bound on one append once it reaches the head of a session's ordered write queue.
	 *
	 * An append that does not settle in time has an unknown outcome: the store
	 * fences and the runtime stops. A host that drains on a deadline (a pod on
	 * SIGTERM) should keep this under its own budget, so a stalled store fails the
	 * close instead of outliving it.
	 */
	writeQueueTimeoutMs?: number
	/** Which sessions this manager loads without resuming their interrupted work. Absent resumes every one. */
	holdInterruptedWork?: InterruptedWorkHold
}

/**
 * Sessions whose interrupted work waits for their user instead of resuming as they load, held the way
 * `loadAllSessions({ resume: false })` holds it. A user message or answer releases the hold.
 */
export interface InterruptedWorkHold {
	/**
	 * Every session's log came from somewhere else: each is held at its first load by this manager.
	 * Set at construction, so no request can load one unheld before `loadAllSessions` runs. A session
	 * this manager built (created, forked or held) is not held again for the rest of its life, eviction included.
	 */
	restored?: boolean
	/**
	 * A session whose last event is at least this old when it loads has slept too long to continue on its own.
	 * The hold's own events make the log fresh again; the work stays held by them, not by this clock.
	 */
	idleForMs?: number
}

interface SessionCacheEntry {
	tenure: SessionTenure
	runtime?: Session
	settled?: boolean
	disposalCause?: RuntimeDisposalCause
	state: 'loading' | 'ready' | 'evicting'
	promise: Promise<Session>
	activity: SessionRuntimeActivityController
	lastAccessAt: number
	unloadPromise?: Promise<void>
	listenerCleanup?: () => void
	/** Set once a load built its store, so a write the load started still blocks a reload after the load failed. */
	store?: SessionStore
}

export interface SessionActivation {
	readonly sessionId: SessionId
}

export interface ParkOptions {
	/** Bound on waiting for the drain. The park itself keeps running past it. */
	timeoutMs?: number
}

/** The park outlived the caller's budget; it is still draining in the background. */
export class SessionParkTimeoutError extends Error {
	constructor(readonly sessionId: SessionId, readonly timeoutMs: number) {
		super(`Session '${sessionId}' did not park within ${timeoutMs}ms`)
		this.name = 'SessionParkTimeoutError'
	}
}

interface SessionTenure {
	readonly handle: SessionActivation
	/** `lost` once a write found another host owning the log; only activateSession clears it. */
	state: 'active' | 'parking' | 'released' | 'revoked' | 'lost'
	/** Created by first access rather than by a host's activateSession — nobody holds its handle. */
	readonly implicit: boolean
	parkPromise?: Promise<void>
	entry?: SessionCacheEntry
	readonly entries: Set<SessionCacheEntry>
	/** A load under this activation decided to hold the work and failed before it held it; the retry holds too. */
	holdOnRetry?: boolean
}

/** Why the manager is dropping a resident runtime — finer-grained than what plugins see. */
type RuntimeDisposalCause = 'idle' | 'closed' | 'disposed' | 'shutdown'

// `idle` and `disposed` both map to `evicted`: the session survives and the next access rebuilds its runtime.
const RUNTIME_DISPOSAL_CLOSE_REASON: Record<RuntimeDisposalCause, SessionCloseReason> = {
	idle: 'evicted',
	disposed: 'evicted',
	closed: 'closed',
	shutdown: 'shutdown',
}

export interface AcquiredSessionLease {
	session: Session
	release: () => void
}

/**
 * SessionManager manages session lifecycle and caching.
 */
export class SessionManager {
	private readonly storeOptions: SessionStoreOptions
	private readonly sessions = new Map<SessionId, SessionCacheEntry>()
	private readonly tenures = new Map<SessionId, SessionTenure>()
	private readonly activations = new WeakMap<SessionActivation, SessionTenure>()

	activateSession(sessionId: SessionId): Result<SessionActivation, DomainError> {
		return this.activate(sessionId, false)
	}

	private activate(sessionId: SessionId, implicit: boolean): Result<SessionActivation, DomainError> {
		if (!isValidSessionId(sessionId)) return Err(ValidationErrors.invalid(`Invalid session id: ${sessionId}`))
		if (this.shuttingDown) return Err(SessionErrors.runtimeUnavailable(String(sessionId), 'shutdown'))
		const old = this.tenures.get(sessionId)
		if (old?.state === 'active') return Ok(old.handle)
		if (old?.state === 'parking' || (old && [...old.entries].some((entry) => !entry.settled || entry.runtime?.hasUnsafeResources()))) {
			return Err(SessionErrors.runtimeUnavailable(String(sessionId), old.state))
		}
		if (old) { old.entries.clear(); old.entry = undefined }
		const handle: SessionActivation = Object.freeze({ sessionId })
		const tenure: SessionTenure = { handle, state: 'active', implicit, entries: new Set() }
		this.tenures.set(sessionId, tenure)
		this.activations.set(handle, tenure)
		return Ok(handle)
	}

	/**
	 * Drain the session and release residency, so another host can reopen it.
	 *
	 * `timeoutMs` bounds the wait, not the drain: the park keeps running and a
	 * later call races the same one. A host that runs out of budget should revoke
	 * and fall back to whatever fencing it uses to admit the replacement.
	 */
	parkSession(handle: SessionActivation, options: ParkOptions = {}): Promise<void> {
		const park = this.beginPark(handle)
		const { timeoutMs } = options
		if (timeoutMs === undefined) return park
		return withDeadline(park, timeoutMs, () => new SessionParkTimeoutError(handle.sessionId, timeoutMs))
	}

	private beginPark(handle: SessionActivation): Promise<void> {
		const tenure = this.activations.get(handle)
		if (!tenure) return Promise.reject(new SessionRuntimeUnavailableError(handle.sessionId, 'revoked'))
		if (tenure.state === 'lost') return Promise.reject(new SessionOwnershipLostError(handle.sessionId))
		if (tenure.parkPromise) return tenure.parkPromise
		if ([...tenure.entries].some((entry) => (entry.activity.getSnapshot().state === 'disposed' || tenure.state === 'revoked') && entry.runtime?.hasUnsafeResources())) {
			if (tenure.state === 'active') tenure.state = 'parking'
			tenure.parkPromise = Promise.reject(new SessionRuntimeUnavailableError(handle.sessionId, 'unloading'))
			return tenure.parkPromise
		}
		if (this.tenures.get(handle.sessionId) !== tenure || tenure.state === 'released' || tenure.state === 'revoked') return Promise.resolve()
		tenure.state = 'parking'
		const entries = [...tenure.entries].filter((entry) => entry.activity.getSnapshot().state !== 'disposed')
		if (entries.length === 0) {
			tenure.state = 'released'
			tenure.entries.clear()
			tenure.entry = undefined
			return Promise.resolve()
		}
		for (const entry of entries) {
			if (entry.activity.getSnapshot().state === 'ready') entry.activity.beginParking()
		}
		const parking: Promise<void> = Promise.all(entries.map((entry) => this.parkEntry(entry))).then(() => {
			if (tenure.state === 'lost') throw new SessionOwnershipLostError(handle.sessionId)
			if (tenure.state === 'revoked') throw new SessionRuntimeUnavailableError(handle.sessionId, 'revoked')
			if ([...tenure.entries].some((entry) => entry.runtime?.hasUnsafeResources())) throw new SessionRuntimeUnavailableError(handle.sessionId, 'unloading')
			tenure.state = 'released'
			tenure.entries.clear()
			tenure.entry = undefined
		}).catch((error: unknown) => {
			// A write that found another owner stopped the runtime mid-drain; only activateSession recovers.
			if (tenure.state === 'lost') {
				if (tenure.parkPromise === parking) tenure.parkPromise = undefined
				throw new SessionOwnershipLostError(handle.sessionId)
			}
			// A drain that reported a failure stays retryable; one that found the runtime
			// gone is terminal, and the host has to revoke instead.
			const terminal = error instanceof SessionRuntimeUnavailableError
			if (tenure.parkPromise === parking && tenure.state === 'parking' && !terminal) tenure.parkPromise = undefined
			throw error
		})
		tenure.parkPromise = parking
		return parking
	}

	private parkEntry(entry: SessionCacheEntry): Promise<void> {
		return entry.activity.untilRevoked((async () => {
			if (entry.state === 'evicting') {
				if (entry.disposalCause !== 'idle') throw new SessionRuntimeUnavailableError(entry.tenure.handle.sessionId, 'unloading')
				await entry.unloadPromise
				return
			}
			let session: Session | undefined
			try {
				session = await entry.promise
			} catch (error) {
				const unavailable = error instanceof SessionRuntimeUnavailableError
					|| (error instanceof SessionLoadError && error.domainError.type === 'session_runtime_unavailable')
				if (!unavailable) throw error
				session = entry.runtime
			}
			await session?.park()
			const sessionId = entry.tenure.handle.sessionId
			if (this.sessions.get(sessionId) === entry) this.sessions.delete(sessionId)
			entry.listenerCleanup?.()
		})())
	}

	revokeSession(handle: SessionActivation): void {
		const tenure = this.activations.get(handle)
		if (!tenure) throw new SessionRuntimeUnavailableError(handle.sessionId, 'revoked')
		if (this.tenures.get(handle.sessionId) !== tenure || tenure.state === 'released' || tenure.state === 'revoked') return
		tenure.state = 'revoked'
		for (const entry of [...tenure.entries]) {
			entry.activity.revoke()
			entry.runtime?.revoke()
			entry.listenerCleanup?.()
			if (this.sessions.get(handle.sessionId) === entry) this.sessions.delete(handle.sessionId)
			if (entry.runtime) this.forgetEntry(entry, entry.runtime)
		}
	}

	private refusal(tenure: SessionTenure): DomainError {
		const sessionId = String(tenure.handle.sessionId)
		return tenure.state === 'lost' ? SessionErrors.ownershipLost(sessionId) : SessionErrors.runtimeUnavailable(sessionId, tenure.state)
	}

	private admission(sessionId: SessionId): Result<SessionTenure, DomainError> {
		let tenure = this.tenures.get(sessionId)
		if (!tenure) {
			const activation = this.activate(sessionId, true)
			if (!activation.ok) return activation
			tenure = this.activations.get(activation.value)
		}
		if (!tenure) return Err(SessionErrors.runtimeUnavailable(String(sessionId), 'revoked'))
		if (tenure.state !== 'active') return Err(this.refusal(tenure))
		if (!this.sessions.has(sessionId) && tenure.entry && this.isUnsafe(tenure.entry)) return Err(SessionErrors.runtimeUnavailable(String(sessionId), 'unloading'))
		return Ok(tenure)
	}

	private assertAdmission(tenure: SessionTenure): void {
		if (this.shuttingDown || tenure.state !== 'active' || this.tenures.get(tenure.handle.sessionId) !== tenure) {
			throw new SessionLoadError(this.refusal(tenure))
		}
	}
	/** Manager-level methods collected from plugin definitions across all presets */
	private readonly managerMethods: Map<string, {
		input: z4.ZodType
		output: z4.ZodType
		handler: (ctx: ManagerMethodContext, input: unknown) => Promise<Result<unknown, DomainError>>
	}>

	private readonly eventStore: EventStore
	private readonly llmProvider: LLMProvider
	private readonly llmProviders: ReadonlyMap<string, LLMProvider>
	private readonly toolExecutor: ToolExecutor
	private readonly presets: Map<string, Preset>
	private readonly logger: Logger
	private readonly basePath: string
	/** Absent where the platform's shell confines commands without mounts, or cannot. */
	private readonly sandboxLayout?: SandboxLayout
	private readonly dataFileStore: FileStore
	private readonly onUserOutput?: UserOutputCallback
	private readonly preprocessorRegistry?: PreprocessorRegistry
	private readonly uploadBlobStore?: UploadBlobStore
	private readonly uploadProcessingTimeoutMs?: number
	private readonly uploadArchiveLimits?: ArchiveLimitOverrides
	private readonly uploadMaxFileSize?: number
	private readonly resourceArchiveLimits?: ArchiveLimitOverrides
	private readonly llmLogger?: LLMLogger
	private readonly portPool?: PortPool
	private readonly pidRegistry?: ServicePidRegistry
	private readonly platform: Platform
	private readonly systemPlugins: readonly PluginDefinition<string, any, any, any, any>[]
	private readonly sessionIdleTimeoutMs: number
	private readonly evictionSweepTimer?: ReturnType<typeof setInterval>
	private cacheHits = 0
	private cacheMisses = 0
	private cacheEvictions = 0
	/** Set by shutdown(). Also fences wakes: one armed before it must not reload a session after it. */
	private shuttingDown = false
	/** Marked by `loadAllSessions({ resume: false })` until their first load, which pauses their agents before they continue. */
	private readonly loadingWithoutResume = new Set<SessionId>()
	private readonly interruptedWorkHold: InterruptedWorkHold
	/** Sessions whose runtime this manager built; with `restored`, the others are still to be held. */
	private readonly builtHere = new Set<SessionId>()

	constructor(options: SessionManagerOptions) {
		if (options.sessionIdleTimeoutMs !== undefined && (!Number.isSafeInteger(options.sessionIdleTimeoutMs) || options.sessionIdleTimeoutMs < 0)) {
			throw new Error(`Invalid sessionIdleTimeoutMs: ${options.sessionIdleTimeoutMs}`)
		}
		if (options.writeQueueTimeoutMs !== undefined && !isValidWriteQueueTimeoutMs(options.writeQueueTimeoutMs)) {
			throw new Error(`Invalid writeQueueTimeoutMs: ${options.writeQueueTimeoutMs}`)
		}
		const idleForMs = options.holdInterruptedWork?.idleForMs
		if (idleForMs !== undefined && (!Number.isSafeInteger(idleForMs) || idleForMs <= 0)) {
			throw new Error(`Invalid holdInterruptedWork.idleForMs: ${idleForMs}`)
		}
		this.interruptedWorkHold = options.holdInterruptedWork ?? {}
		this.eventStore = options.eventStore
		this.llmProvider = options.llmProvider
		this.llmProviders = options.llmProviders ?? new Map()
		this.toolExecutor = options.toolExecutor
		this.presets = options.presets
		this.logger = options.logger
		this.basePath = options.basePath
		this.dataFileStore = options.dataFileStore
		this.onUserOutput = options.onUserOutput
		this.preprocessorRegistry = options.preprocessorRegistry
		this.uploadBlobStore = options.uploadBlobStore
		this.uploadProcessingTimeoutMs = options.uploadProcessingTimeoutMs
		this.uploadArchiveLimits = options.uploadArchiveLimits
		this.uploadMaxFileSize = options.uploadMaxFileSize
		this.resourceArchiveLimits = options.resourceArchiveLimits
		this.llmLogger = options.llmLogger
		this.portPool = options.portPool
		this.pidRegistry = options.pidRegistry
		this.platform = options.platform
		if (this.platform.shell?.confinement === 'paths') {
			this.sandboxLayout = new SandboxLayout(this.platform.fs, {
				dataDir: this.basePath,
				workspacesDir: options.workspacesDir,
				presets: sandboxedPresets([...this.presets.values()], options.extraBinds),
			})
		}
		this.systemPlugins = options.systemPlugins ?? []
		this.sessionIdleTimeoutMs = options.sessionIdleTimeoutMs ?? 0
		this.storeOptions = { queueTimeoutMs: options.writeQueueTimeoutMs }
		this.managerMethods = this.collectManagerMethods()
		if (this.sessionIdleTimeoutMs > 0) {
			const sweepIntervalMs = Math.min(this.sessionIdleTimeoutMs, 60_000)
			this.evictionSweepTimer = setInterval(() => {
				void this.evictIdleSessions()
			}, sweepIntervalMs)
			this.evictionSweepTimer.unref?.()
		}

		// A live scheduler has nowhere else to deliver. Hosts that wake out-of-band
		// (a Durable Object alarm) call dispatchWake() from their own handler.
		const scheduler = this.platform.scheduler
		if (isLiveScheduler(scheduler)) {
			scheduler.onWake(async (key) => {
				try {
					await this.dispatchWake(key)
				} catch (error) {
					this.logger.error('Scheduler wake dispatch failed', error instanceof Error ? error : new Error(String(error)), { key })
					// The timer is gone, and what armed it may do so only in the method that did not run.
					if (error instanceof WakeGuardFailedError && !this.shuttingDown) await scheduler.wake(key, WAKE_GUARD_RETRY_MS)
				}
			})
		}
	}

	/** Expose platform adapters (used by Session for building contexts). */
	getPlatform(): Platform {
		return this.platform
	}

	/** Missing targets are ignored; unavailable runtimes reject so hosts do not acknowledge refused delivery. */
	async dispatchWake(key: string): Promise<void> {
		const agentWake = parseAgentWakeKey(key)
		if (agentWake) {
			await this.withWakeTarget(key, agentWake.sessionId, async (session) => {
				await session.getAgent(agentWake.agentId)?.deliverWake(agentWake.kind)
			})
			return
		}

		const pluginWake = parsePluginWakeKey(key)
		if (pluginWake) {
			await this.withWakeTarget(key, pluginWake.sessionId, async (session) => {
				const result = await session.callPluginMethod(
					`${pluginWake.pluginName}.${pluginWake.method}`,
					pluginWake.agentId === undefined ? {} : { agentId: pluginWake.agentId },
					pluginWake.agentId,
					AGENT_CALLER,
				)
				// A preset that no longer registers the plugin lands here, same as a
				// missing agent does: the wake points at something that is gone.
				if (!result.ok) {
					if (result.error.type === 'session_runtime_unavailable') throw new SessionRuntimeUnavailableError(pluginWake.sessionId, 'parking')
					// Not refused, only not decided: a host that keeps undelivered wakes brings it again.
					if (result.error.type === 'method_guard_failed') throw new WakeGuardFailedError(result.error.message)
					this.logger.debug('Scheduler wake method rejected', { key, error: result.error.type })
				}
			})
			return
		}

		this.logger.debug('Ignoring unrecognized scheduler wake key', { key })
	}

	/** Run `deliver` against the session a due wake names, under a runtime lease. */
	private async withWakeTarget(key: string, sessionId: SessionId, deliver: (session: Session) => Promise<void>): Promise<void> {
		const admission = this.admission(sessionId)
		if (!admission.ok) throw new SessionRuntimeUnavailableError(sessionId, 'revoked')
		// Nothing armed before shutdown may load a session back in afterwards.
		if (this.shuttingDown) throw new SessionRuntimeUnavailableError(sessionId, 'unloading')
		// Nor may a wake that lands mid-teardown rebuild what is being torn down —
		// getSession() would wait out the unload and reload. onSessionReady re-arms.
		const resident = this.sessions.get(sessionId)
		if (resident && (resident.state === 'evicting' || resident.activity.getSnapshot().state !== 'ready')) {
			throw new SessionRuntimeUnavailableError(sessionId, resident.activity.getSnapshot().state)
		}

		const sessionResult = await this.getSession(sessionId)
		if (!sessionResult.ok) {
			if (sessionResult.error.type === 'session_runtime_unavailable') throw new SessionRuntimeUnavailableError(sessionId, 'revoked')
			this.logger.debug('Scheduler wake for a session that no longer loads', { key, error: sessionResult.error.type })
			return
		}
		const session = sessionResult.value
		this.assertAdmission(admission.value)
		if (session.state.status === 'closed') return
		const current = this.sessions.get(sessionId)
		if (current?.runtime !== session || current.activity.getSnapshot().state !== 'ready') {
			throw new SessionRuntimeUnavailableError(sessionId, current?.activity.getSnapshot().state ?? 'disposed')
		}

		// Lease the delivery, not the delay before it — an idle session stays evictable while it waits.
		const release = session.tryAcquireRuntimeLease(`wake:${key}`)
		if (!release) throw new SessionRuntimeUnavailableError(sessionId, 'parking')
		try {
			await deliver(session)
			await session.waitForScheduler()
		} finally {
			release()
		}
	}

	/**
	 * Create a new session with the given preset.
	 */
	async createSession(
		presetId: string,
		options?: { workspaceDir?: string; sessionId?: string; overrides?: SessionOverridesPatch },
	): Promise<Result<Session, DomainError>> {
		if (this.shuttingDown) return Err(ValidationErrors.invalid('Session manager is shutting down'))
		const preset = this.presets.get(presetId)
		if (!preset) {
			return Err(PresetErrors.notFound(presetId))
		}

		if (options?.overrides) {
			const unknown = unknownOverrideTargets(preset, options.overrides)
			if (unknown.length > 0) {
				return Err(ValidationErrors.invalid(
					`Unknown agent definitions in overrides: ${unknown.join(', ')}. Preset '${presetId}' defines: ${knownDefinitionNames(preset).join(', ')}`,
				))
			}
		}

		// Validate before anything derives a path from it — the id reaches join() for the
		// session dir, the event log and the file logger, and path.join collapses `..`.
		if (options?.sessionId !== undefined && !isValidSessionId(options.sessionId)) {
			return Err(ValidationErrors.invalid(`Invalid session id: ${JSON.stringify(options.sessionId)}`))
		}
		const sessionId = options?.sessionId ? SessionId(options.sessionId) : generateSessionId()
		const admission = this.admission(sessionId)
		if (!admission.ok) return admission
		const tenure = admission.value
		// First orchestrator gets seq 1
		const orchestratorId = generateAgentId(ORCHESTRATOR_ROLE, 1)

		// Resolve workspaceDir: API input overrides preset default
		// Interpolate {sessionId} placeholder if present
		const rawWorkspaceDir = options?.workspaceDir ?? preset.workspaceDir
		const workspaceDir = rawWorkspaceDir?.replace('{sessionId}', String(sessionId))

		this.logger.info('Creating session', {
			sessionId,
			presetId,
			optionsWorkspaceDir: options?.workspaceDir ?? null,
			presetWorkspaceDir: preset.workspaceDir ?? null,
			resolvedWorkspaceDir: workspaceDir ?? null,
		})

		const events: DomainEvent[] = [
			withSessionId(
				sessionId,
				sessionEvents.create('session_created', {
					presetId,
					...(workspaceDir ? { workspaceDir } : {}),
				}),
			),
		]

		// Seeded through the same event a runtime change uses, so there is one code
		// path and a forked/replayed session reconstructs the overrides for free.
		if (options?.overrides) {
			events.push(withSessionId(sessionId, sessionEvents.create('session_overrides_set', options.overrides)))
		}

		events.push(
			withSessionId(
				sessionId,
				agentEvents.create('agent_spawned', {
					agentId: orchestratorId,
					definitionName: ORCHESTRATOR_ROLE,
					parentId: null,
				}),
			),
		)

		// Spawn communicator if configured
		const hasCommunicator = !!preset.communicator

		if (hasCommunicator) {
			// First communicator gets seq 1
			const communicatorId = generateAgentId(COMMUNICATOR_ROLE, 1)
			events.push(withSessionId(
				sessionId,
				agentEvents.create('agent_spawned', {
					agentId: communicatorId,
					definitionName: COMMUNICATOR_ROLE,
					parentId: null,
				}),
			))

			// Link communicator to orchestrator
			events.push(withSessionId(
				sessionId,
				agentEvents.create('communicator_linked', {
					communicatorId,
					orchestratorId,
				}),
			))
		}

		if (this.sessions.has(sessionId)) return Err(SessionErrors.alreadyExists(String(sessionId)))
		const activity = new SessionRuntimeActivityController(sessionId)
		let entry: SessionCacheEntry
		const creationPromise = Promise.resolve().then(async () => {
			this.assertAdmission(tenure)
			if (await this.eventStore.exists(sessionId)) throw new SessionLoadError(SessionErrors.alreadyExists(String(sessionId)))
			// Before the log exists, so that a refused session leaves nothing behind.
			await this.assertSandboxUsable(sessionId, preset, workspaceDir)
			this.assertAdmission(tenure)
			await this.eventStore.appendBatch(sessionId, events)
			this.assertAdmission(tenure)
			const plugins = this.buildPlugins(preset)
			const composedReducer = createApplyEvent(plugins)
			const state = reconstructSessionState(events, composedReducer)
			if (!state) throw new SessionLoadError(ValidationErrors.invalid('Failed to reconstruct session'))
			const store = new SessionStore(sessionId, this.eventStore, state, composedReducer, this.storeOptions)
			return this.createSessionInstance(store, preset, plugins, entry)
		})
		entry = {
			tenure,
			state: 'loading',
			promise: creationPromise,
			activity,
			lastAccessAt: performance.now(),
		}
		this.sessions.set(sessionId, entry)
		tenure.entry = entry
		tenure.entries.add(entry)
		void creationPromise.then(() => { entry.settled = true }, () => { entry.settled = true })

		let session: Session
		try {
			session = await creationPromise
			this.assertAdmission(tenure)
			if (this.sessions.get(sessionId) === entry && entry.state === 'loading') {
				entry.state = 'ready'
				entry.lastAccessAt = performance.now()
			}
		} catch (error) {
			if (this.sessions.get(sessionId) === entry) this.sessions.delete(sessionId)
			entry.listenerCleanup?.()
			this.forgetEntry(entry, entry.runtime)
			if (tenure.state !== 'active') return Err(this.refusal(tenure))
			if (error instanceof SessionLoadError) return Err(error.domainError)
			throw error
		}

		this.logger.info('Session created', {
			sessionId,
			presetId,
			hasCommunicator,
		})

		return Ok(session)
	}

	/**
	 * Fork a session from a specific event index into a new independent session.
	 * The forked session gets a copy of all events up to the fork point.
	 */
	async forkSession(
		sourceSessionId: SessionId,
		eventIndex: number,
	): Promise<Result<Session, DomainError>> {
		if (this.shuttingDown) return Err(ValidationErrors.invalid('Session manager is shutting down'))
		// Load source events
		const sourceEvents = await this.eventStore.load(sourceSessionId)
		if (this.shuttingDown) return Err(ValidationErrors.invalid('Session manager is shutting down'))
		if (sourceEvents.length === 0) {
			return Err(SessionErrors.notFound(String(sourceSessionId)))
		}

		// Validate eventIndex range
		if (eventIndex < 0 || eventIndex >= sourceEvents.length) {
			return Err(ValidationErrors.invalid(`eventIndex ${eventIndex} out of range [0, ${sourceEvents.length - 1}]`))
		}

		// Get source preset
		const firstEvent = sourceEvents[0]
		if (!isSessionCreatedEvent(firstEvent)) {
			return Err(ValidationErrors.invalid('First event must be session_created'))
		}
		const preset = this.presets.get(firstEvent.presetId)
		if (!preset) {
			return Err(PresetErrors.notFound(firstEvent.presetId))
		}

		// Generate new session ID
		const newSessionId = generateSessionId()
		const admission = this.admission(newSessionId)
		if (!admission.ok) return admission
		const tenure = admission.value

		// Resolve workspace dir for the new session
		const rawWorkspaceDir = preset.workspaceDir
		const sourceWorkspaceDir = firstEvent.workspaceDir

		if (sourceWorkspaceDir && rawWorkspaceDir && !rawWorkspaceDir.includes('{sessionId}')) {
			return Err(
				ValidationErrors.invalid(
					'Cannot fork: preset workspaceDir has no {sessionId} placeholder, forked session would share the same workspace directory',
				),
			)
		}

		const newWorkspaceDir = rawWorkspaceDir?.replace('{sessionId}', String(newSessionId))

		// Rewrite events for the fork
		const newSessionDir = this.getSessionDir(newSessionId)
		const directories: ForkedDirectories = {
			source: { sessionId: sourceSessionId, sessionDir: this.getSessionDir(sourceSessionId), workspaceDir: sourceWorkspaceDir },
			target: { sessionId: newSessionId, sessionDir: newSessionDir, workspaceDir: newWorkspaceDir },
		}
		let forkedEvents = rewriteEventsForFork(sourceEvents, eventIndex, newSessionId, sourceSessionId)
			.map((event) => moveInjectedResource(markUploadInherited(event), directories))

		// Update workspaceDir in session_created if it changed
		if (newWorkspaceDir !== sourceWorkspaceDir) {
			forkedEvents = forkedEvents.map((event) => {
				if (event.type === 'session_created') {
					return { ...event, workspaceDir: newWorkspaceDir }
				}
				return event
			})
		}

		const activity = new SessionRuntimeActivityController(newSessionId)
		let entry: SessionCacheEntry
		const forkPromise = Promise.resolve().then(async () => {
			await this.assertSandboxUsable(newSessionId, preset, newWorkspaceDir)
			this.assertAdmission(tenure)
			try {
				// Before the events: a fork whose files could not be copied must not stay as a session.
				await this.copyStoredContent(sourceSessionId, newSessionId, forkedEvents)
				await copyInjectedResources({ fs: this.platform.fs, events: sourceEvents.slice(0, eventIndex + 1), directories, logger: this.logger })
				await this.eventStore.appendBatch(newSessionId, forkedEvents)
			} catch (error) {
				await this.platform.fs.rm(newSessionDir, { recursive: true, force: true }).catch(() => {})
				throw error
			}
			this.assertAdmission(tenure)
			const plugins = this.buildPlugins(preset)
			const composedReducer = createApplyEvent(plugins)
			const state = reconstructSessionState(forkedEvents, composedReducer)
			if (!state) throw new SessionLoadError(ValidationErrors.invalid('Failed to reconstruct forked session'))
			const store = new SessionStore(newSessionId, this.eventStore, state, composedReducer, this.storeOptions)
			entry.store = store
			await this.recoverInterruptedAgents(store)
			return this.createSessionInstance(store, preset, plugins, entry)
		})
		entry = {
			tenure,
			state: 'loading',
			promise: forkPromise,
			activity,
			lastAccessAt: performance.now(),
		}
		this.sessions.set(newSessionId, entry)
		tenure.entry = entry
		tenure.entries.add(entry)
		void forkPromise.then(() => { entry.settled = true }, () => { entry.settled = true })

		let session: Session
		try {
			session = await forkPromise
			this.assertAdmission(tenure)
			if (this.sessions.get(newSessionId) === entry && entry.state === 'loading') entry.state = 'ready'
		} catch (error) {
			if (this.sessions.get(newSessionId) === entry) this.sessions.delete(newSessionId)
			entry.listenerCleanup?.()
			if (error instanceof SessionOwnershipLostError) this.markOwnershipLost(tenure)
			this.forgetEntry(entry, entry.runtime)
			if (tenure.state !== 'active') return Err(this.refusal(tenure))
			if (error instanceof SessionLoadError) return Err(error.domainError)
			throw error
		}

		// Check for pending agents
		session.checkPendingAgents()

		this.logger.info('Session forked', {
			sourceSessionId,
			newSessionId,
			eventIndex,
		})

		return Ok(session)
	}

	/**
	 * Get a session by ID - from cache or load from event store.
	 */
	async getSession(
		sessionId: SessionId,
	): Promise<Result<Session, DomainError>> {
		const admission = this.admission(sessionId)
		if (!admission.ok) return admission
		const tenure = admission.value
		while (true) {
			if (tenure.state !== 'active' || this.tenures.get(sessionId) !== tenure) return Err(this.refusal(tenure))
			if (this.shuttingDown) return Err(ValidationErrors.invalid('Session manager is shutting down'))
			const currentAdmission = this.admission(sessionId)
			if (!currentAdmission.ok) return currentAdmission
			let entry = this.sessions.get(sessionId)
			if (entry?.state === 'evicting') {
				await entry.unloadPromise
				continue
			}
			if (entry?.state === 'ready' && entry.activity.getSnapshot().state !== 'ready') {
				const session = await entry.promise
				await this.beginCacheEntryDisposal(sessionId, entry, session, 'disposed')
				continue
			}

			if (entry) {
				this.cacheHits++
				entry.lastAccessAt = performance.now()
			} else {
				this.cacheMisses++
				const activity = new SessionRuntimeActivityController(sessionId)
				let loadingEntry: SessionCacheEntry
				const promise = Promise.resolve().then(() => this.loadSession(sessionId, loadingEntry))
				loadingEntry = {
					tenure,
					state: 'loading',
					activity,
					lastAccessAt: performance.now(),
					promise,
				}
				entry = loadingEntry
				this.sessions.set(sessionId, entry)
				tenure.entry = entry
				tenure.entries.add(entry)
				void promise.then(() => { loadingEntry.settled = true }, () => { loadingEntry.settled = true })
			}

			try {
				const session = await entry.promise
				this.assertAdmission(tenure)
				if (this.sessions.get(sessionId) !== entry || entry.activity.getSnapshot().state !== 'ready') continue
				if (this.sessions.get(sessionId) === entry && entry.state === 'loading') {
					entry.state = 'ready'
					entry.lastAccessAt = performance.now()
				}
				return Ok(session)
			} catch (error) {
				if (this.sessions.get(sessionId) === entry) this.sessions.delete(sessionId)
				// A recovery write can lose ownership before the runtime exists to report it.
				if (error instanceof SessionOwnershipLostError) this.markOwnershipLost(tenure)
				this.forgetEntry(entry, entry.runtime)
				if (tenure.state !== 'active') return Err(this.refusal(tenure))
				if (error instanceof SessionLoadError) {
					if (error.domainError.type === 'session_not_found') this.forgetUnknownSession(tenure)
					return Err(error.domainError)
				}
				throw error
			}
		}
	}

	/** Drop the tenure a lookup of a nonexistent id created, so unknown ids cannot grow the map. */
	private forgetUnknownSession(tenure: SessionTenure): void {
		const { sessionId } = tenure.handle
		if (!tenure.implicit || tenure.state !== 'active' || tenure.entries.size > 0) return
		if (this.tenures.get(sessionId) === tenure) this.tenures.delete(sessionId)
	}

	/**
	 * Internal session loading - throws SessionLoadError on domain errors.
	 */
	private async loadSession(sessionId: SessionId, entry: SessionCacheEntry): Promise<Session> {
		this.assertAdmission(entry.tenure)
		// We need to peek at events first to determine the preset, so we can build plugins
		// and compose the reducer before loading the store
		const events = await this.eventStore.load(sessionId)
		this.assertAdmission(entry.tenure)
		if (events.length === 0) {
			throw new SessionLoadError(SessionErrors.notFound(String(sessionId)))
		}

		const firstEvent = events[0]
		if (!isSessionCreatedEvent(firstEvent)) {
			throw new SessionLoadError(SessionErrors.notFound(String(sessionId)))
		}

		const preset = this.presets.get(firstEvent.presetId)
		if (!preset) {
			throw new SessionLoadError(PresetErrors.notFound(firstEvent.presetId))
		}

		// Build plugins and composed reducer so plugin state slices are applied
		const plugins = this.buildPlugins(preset)
		const composedReducer = createApplyEvent(plugins)

		// Load store with composed reducer
		const store = await SessionStore.fromEvents(sessionId, this.eventStore, events, composedReducer, this.storeOptions)
		this.assertAdmission(entry.tenure)
		if (!store) {
			throw new SessionLoadError(SessionErrors.notFound(String(sessionId)))
		}
		entry.store = store

		const state = store.getState()

		if (state.status === 'closed') {
			// Skip onSessionReady hooks — closed sessions are immutable, firing hooks
			// would emit events to a sealed event log on every read / restart.
			return await this.createSessionInstance(store, preset, plugins, entry, { skipReadyHooks: true })
		}

		const holdsInterruptedWork = entry.tenure.holdOnRetry === true || this.holdsInterruptedWork(sessionId, events)
		// Until the load holds the work durably: a retry under this activation holds it too, though the recovery below makes the log look fresh.
		if (holdsInterruptedWork) entry.tenure.holdOnRetry = true

		const recoveryData = await this.recoverInterruptedAgents(store)
		if (recoveryData) {
			this.logger.info('Session recovered after restart', {
				sessionId,
				resetAgents: recoveryData.resetAgentIds.length,
				clearedToolAgents: recoveryData.clearedToolAgentIds.length,
			})
		}

		// Create session (auto-start services run via onSessionReady)
		const session = await this.createSessionInstance(store, preset, plugins, entry, { holdInterruptedWork: holdsInterruptedWork })
		// Only once held: a load that failed leaves the marks, so the next load holds the work too.
		this.loadingWithoutResume.delete(sessionId)
		entry.tenure.holdOnRetry = false

		// Check for pending agents
		session.checkPendingAgents()

		return session
	}

	/** Agents whose call or tool no longer runs go back to pending; returns which, or null when there are none. */
	private async recoverInterruptedAgents(store: SessionStore): Promise<ReturnType<typeof checkRecoveryNeeded>> {
		const recoveryData = checkRecoveryNeeded(store.getState())
		if (recoveryData) await store.emit(withSessionId(store.sessionId, sessionEvents.create('session_restarted', recoveryData)))
		return recoveryData
	}

	/** Whether this load holds the session's interrupted work: marked by `loadAllSessions`, or by `InterruptedWorkHold`. */
	private holdsInterruptedWork(sessionId: SessionId, events: readonly DomainEvent[]): boolean {
		if (this.loadingWithoutResume.has(sessionId)) return true
		if (this.interruptedWorkHold.restored === true && !this.builtHere.has(sessionId)) return true
		const { idleForMs } = this.interruptedWorkHold
		if (idleForMs === undefined) return false
		// A load that failed before it held the work leaves its recovery as the last event; the session slept since the one before.
		for (let i = events.length - 1; i >= 0; i--) {
			if (events[i].type !== 'session_restarted') return Date.now() - events[i].timestamp >= idleForMs
		}
		return false
	}

	private async pauseUnresumedAgents(session: Session): Promise<void> {
		const paused = await session.pauseAgentsWithWork(NOT_RESUMED_MESSAGE)
		if (!paused.ok) throw new SessionLoadError(paused.error)
		if (paused.value.length > 0) this.logger.info('Session loaded without resuming its agents', { sessionId: session.id, pausedAgents: paused.value })
	}

	/**
	 * Call a plugin method on a session.
	 * @param sessionId - Session ID
	 * @param method - Full method name (e.g., "services.start")
	 * @param input - Method input (must include sessionId field)
	 * @param agentId - Agent ID (optional — some methods don't operate on a specific agent)
	 */
	async callPluginMethod(
		sessionId: SessionId,
		method: string,
		input: unknown,
		agentId?: AgentId,
		caller?: CallerContext,
	): Promise<Result<unknown, DomainError>> {
		return this.withSessionLease(sessionId, `request:${method}`, (session) => (
			session.callPluginMethod(method, input, agentId, caller)
		))
	}

	/** Run an operation while atomically keeping the selected runtime resident. */
	async withSessionLease<T>(
		sessionId: SessionId,
		reason: string,
		operation: (session: Session) => Promise<Result<T, DomainError>>,
	): Promise<Result<T, DomainError>> {
		const acquired = await this.acquireSessionLease(sessionId, reason)
		if (!acquired.ok) return acquired
		try {
			return await operation(acquired.value.session)
		} finally {
			acquired.value.release()
		}
	}

	/** Atomically look up a runtime and acquire a caller-managed lease on it. */
	async acquireSessionLease(
		sessionId: SessionId,
		reason: string,
	): Promise<Result<AcquiredSessionLease, DomainError>> {
		const admission = this.admission(sessionId)
		if (!admission.ok) return admission
		const tenure = admission.value
		while (true) {
			const sessionResult = await this.getSession(sessionId)
			if (!sessionResult.ok) return sessionResult
			if (tenure.state !== 'active' || this.tenures.get(sessionId) !== tenure) return Err(this.refusal(tenure))

			const entry = this.sessions.get(sessionId)
			if (!entry) return Ok({ session: sessionResult.value, release: () => {} })
			if (entry.runtime !== sessionResult.value) continue
			const release = entry.activity.tryAcquire(reason)
			if (!release) {
				if (entry.unloadPromise) await entry.unloadPromise
				continue
			}

			entry.lastAccessAt = performance.now()
			let released = false
			return Ok({
				session: sessionResult.value,
				release: () => {
					if (released) return
					released = true
					entry.lastAccessAt = performance.now()
					release()
				},
			})
		}
	}

	/**
	 * Call a manager-level plugin method.
	 * These methods operate outside session context (e.g., session creation, listing).
	 */
	async callManagerMethod(
		method: string,
		input: unknown,
	): Promise<Result<unknown, DomainError>> {
		const methodDef = this.managerMethods.get(method)
		if (!methodDef) {
			return Err(ValidationErrors.invalid(`Unknown manager method: ${method}`))
		}

		const parsed = methodDef.input.safeParse(input)
		if (!parsed.success) {
			return Err(ValidationErrors.invalid(`Invalid input for ${method}: ${parsed.error.message}`))
		}

		const ctx: ManagerMethodContext = {
			sessionManager: this,
			eventStore: this.eventStore,
			presets: this.presets,
			logger: this.logger.child({ method }),
			llmLogger: this.llmLogger,
			platform: this.platform,
		}

		return await methodDef.handler(ctx, parsed.data)
	}

	/**
	 * Get all registered manager methods.
	 */
	getManagerMethods(): Map<string, { input: z4.ZodType; output: z4.ZodType }> {
		const result = new Map<string, { input: z4.ZodType; output: z4.ZodType }>()
		for (const [name, def] of this.managerMethods) {
			result.set(name, { input: def.input, output: def.output })
		}
		return result
	}

	/**
	 * Load all active sessions from event store (for restart recovery).
	 *
	 * Closed sessions are skipped — they have no runtime to restore. Loading them
	 * would trigger callSessionReadyHooks and emit events to an immutable session log,
	 * causing write amplification on every agent startup.
	 *
	 * `resume: false` is for sessions restored somewhere new, whose interrupted work must not run
	 * unattended: every agent that would continue is paused before it does, durably, so a later
	 * load does not restart it either, and the pause wakes no parent. Session-ready hooks see
	 * `resumeInterruptedWork: false`, so running workers are parked instead of relaunched. The hold
	 * is session-wide: a user message or answer to any agent releases it, resuming every held agent
	 * and relaunching every parked worker; a message sent with `keepHold` does not. An agent only
	 * waiting for input still takes new messages.
	 * A load another caller starts meanwhile pauses the same way; one finished before this call
	 * already resumed, so call it before the manager serves requests.
	 *
	 * Returns the sessions that failed to load. Their work may not be held yet; a later load in this
	 * process, or the next `loadAllSessions({ resume: false })`, holds it. A session that cannot load
	 * at all is reported on every call.
	 */
	async loadAllSessions({ resume = true }: { resume?: boolean } = {}): Promise<{ failed: SessionId[] }> {
		const sessionIds = await this.eventStore.listSessions()
		if (!resume) for (const sessionId of sessionIds) this.loadingWithoutResume.add(sessionId)

		let loaded = 0
		let skipped = 0
		const failed: SessionId[] = []
		for (const sessionId of sessionIds) {
			try {
				const metadata = await this.eventStore.getMetadata(sessionId)
				if (metadata?.status === 'closed') {
					this.loadingWithoutResume.delete(sessionId)
					skipped++
					continue
				}
				const session = await this.getSession(sessionId)
				// A resident session was not loaded here, so its mark would wait for an unrelated later load.
				// A failed load keeps it, so the next load holds the work.
				if (session.ok) {
					this.loadingWithoutResume.delete(sessionId)
					loaded++
				} else {
					this.logger.error('Failed to load session', undefined, { sessionId, error: session.error.message })
					failed.push(sessionId)
				}
			} catch (error) {
				this.logger.error(
					'Failed to load session',
					error instanceof Error ? error : new Error(String(error)),
					{ sessionId },
				)
				failed.push(sessionId)
			}
		}

		this.logger.info('Loaded sessions', { loaded, skipped, failed: failed.length, total: sessionIds.length })
		return { failed }
	}

	/**
	 * Get runtime stats including last activity timestamp and per-session metrics.
	 *
	 * Only open (non-closed) sessions contribute to activity metrics. Closed sessions
	 * are immutable artifacts — their event log timestamps must not be interpreted as
	 * "the sandbox is doing work", otherwise the worker alarm sees stale activity and
	 * keeps the sandbox alive forever.
	 */
	async getStats(): Promise<{
		sessionCount: number
		loadedSessionCount: number
		pendingAgents: number
		processingAgents: number
		lastActivityAt: number | null
		sessions: Array<{
			id: SessionId
			presetId: string
			status: string
			metrics: SessionStatsState
		}>
	}> {
		let pendingAgents = 0
		let processingAgents = 0
		let lastActivityAt: number | null = null

		const metadataResult = await this.eventStore.listSessionsWithMetadata()
		const openMetadata = metadataResult.sessions.filter((metadata) => metadata.status !== 'closed')

		// Wait for resident sessions, ignoring failed and evicting loads.
		const sessions = await Promise.all(
			Array.from(this.sessions.values())
				.filter((entry) => entry.state !== 'evicting')
				.map((entry) => entry.promise.catch(() => null)),
		)

		// Filter out closed sessions — they do not contribute to activity
		const openSessions = sessions.filter(
			(s): s is Session => s !== null && s.state.status !== 'closed',
		)

		for (const metadata of openMetadata) {
			if (metadata.lastActivityAt) {
				if (
					lastActivityAt === null
					|| metadata.lastActivityAt > lastActivityAt
				) {
					lastActivityAt = metadata.lastActivityAt
				}
			}
		}

		const sessionStats: Array<{
			id: SessionId
			presetId: string
			status: string
			metrics: SessionStatsState
		}> = []

		const loadedById = new Map(openSessions.map((session) => [session.id, session]))
		for (const session of openSessions) {
			for (const [agentId, agentState] of session.state.agents) {
				if (agentState.status === 'pending') {
					const hasUnconsumed = getAgentUnconsumedMailbox(selectMailboxState(session.state), agentId).length > 0
					// Between two steps of a turn: the tools are done, the next inference waits for its debounce.
					if (hasUnconsumed || hasWork(agentState)) {
						pendingAgents++
					}
				}
				if (
					agentState.status === 'inferring'
					|| agentState.status === 'tool_exec'
				) {
					processingAgents++
				}
			}

		}

		for (const metadata of openMetadata) {
			const loaded = loadedById.get(metadata.sessionId)
			sessionStats.push({
				id: metadata.sessionId,
				presetId: metadata.presetId,
				status: loaded?.state.status ?? metadata.status,
				metrics: loaded ? selectSessionStats(loaded.state) : statsFromMetadata(metadata),
			})
		}

		return {
			sessionCount: openMetadata.length,
			loadedSessionCount: openSessions.length,
			pendingAgents,
			processingAgents,
			lastActivityAt,
			sessions: sessionStats,
		}
	}

	/**
	 * Shutdown - clean up all sessions.
	 */
	async shutdown(): Promise<void> {
		this.shuttingDown = true
		if (this.evictionSweepTimer) clearInterval(this.evictionSweepTimer)
		const entries = new Set([...this.tenures.values()].flatMap((tenure) => [...tenure.entries]))
		await Promise.all([...entries].map(async (entry) => {
			const sessionId = entry.tenure.handle.sessionId
			try {
				const session = await entry.promise
				if (entry.activity.getSnapshot().state === 'revoked') { await session.waitForLocalCleanup(); return }
				if (entry.activity.getSnapshot().state === 'disposed') return
				await this.beginCacheEntryDisposal(sessionId, entry, session, 'shutdown')
			} catch (error) {
				entry.listenerCleanup?.()
				entry.listenerCleanup = undefined
				this.logger.error(
					'Failed to dispose session during shutdown',
					error instanceof Error ? error : new Error(String(error)),
					{ sessionId },
				)
			}
		}))
		this.sessions.clear()
		this.logger.info('SessionManager shutdown complete')
	}

	/** Narrow runtime-cache diagnostics for lifecycle tests and operational logs. */
	getRuntimeCacheStats(): {
		hits: number
		misses: number
		evictions: number
		loadedSessionCount: number
		/** Tenures still guarding a runtime the cache already dropped. Should settle to zero. */
		retainedRuntimeCount: number
		/** Session ids this manager tracks ownership for. Grows with sessions that exist, not with ids asked for. */
		tenureCount: number
		sessions: Array<{
			id: SessionId
			state: SessionCacheEntry['state']
			lastAccessAt: number
			activeLeaseCount: number
			leaseReasons: Readonly<Record<string, number>>
		}>
	} {
		return {
			hits: this.cacheHits,
			misses: this.cacheMisses,
			evictions: this.cacheEvictions,
			loadedSessionCount: this.sessions.size,
			retainedRuntimeCount: [...this.tenures.values()]
				.filter((tenure) => tenure.entry !== undefined || tenure.entries.size > 0).length,
			tenureCount: this.tenures.size,
			sessions: [...this.sessions].map(([id, entry]) => {
				const activity = entry.activity.getSnapshot()
				return {
					id,
					state: entry.state,
					lastAccessAt: Math.max(entry.lastAccessAt, activity.lastActivityAt),
					activeLeaseCount: activity.activeCount,
					leaseReasons: activity.reasons,
				}
			}),
		}
	}

	/**
	 * Sessions whose runtime is already resident and ready.
	 *
	 * Deliberately does not load, and does not refresh `lastAccessAt` — a passive
	 * reader must not keep a runtime alive or resurrect an evicted one. Use this
	 * over `getSession()` for read-only sweeps across sessions.
	 */
	async listResidentSessions(): Promise<Session[]> {
		const entries = [...this.sessions].filter(([, entry]) => entry.state === 'ready')
		const sessions = await Promise.all(entries.map(async ([sessionId, entry]) => {
			const session = await entry.promise.catch(() => null)
			// Re-check: the entry can start evicting while we await the resolved promise.
			if (!session || this.sessions.get(sessionId) !== entry || entry.state !== 'ready') return null
			return session
		}))
		return sessions.filter((session): session is Session => session !== null)
	}

	// ============================================================================
	// Private methods
	// ============================================================================

	/**
	 * Build ConfiguredPlugin[] for a session, in hook order.
	 *
	 * Iterates all system-registered plugins. For each:
	 * 1. Check if preset has explicit SessionPluginConfig → use that config
	 * 2. If not, try auto-deriving infrastructure config (agents, uploads, services)
	 * 3. If no config at all → call .create() with no args (void config)
	 * 4. Check isSessionEnabled — skip plugin if not enabled
	 *
	 * The result is sorted by each plugin's declared `.order()` — the precedence
	 * between plugins that both want the same hook, since most agent hooks stop
	 * at the first non-null result.
	 */
	private buildPlugins(preset: Preset): ConfiguredPlugin[] {
		// Build a lookup from preset Sessionplugins
		const presetConfigs = new Map<string, unknown>()
		for (const pluginConfig of preset.plugins ?? []) {
			presetConfigs.set(pluginConfig.pluginName, pluginConfig.config)
		}

		// Build infra-derived configs
		const infraConfigs = this.buildInfraConfigs(preset)

		const plugins: ConfiguredPlugin[] = []

		for (const pluginDef of this.systemPlugins) {
			// Determine config: merge infra (auto-derived) + preset explicit (overrides),
			// fall back to whichever exists, else no config (void).
			let config: unknown
			let hasConfig = false

			const presetConfig = presetConfigs.get(pluginDef.name)
			const infraConfig = infraConfigs.get(pluginDef.name)
			const isMergeable = (v: unknown): v is Record<string, unknown> =>
				typeof v === 'object' && v !== null && !Array.isArray(v)

			if (presetConfig !== undefined && infraConfig !== undefined && isMergeable(presetConfig) && isMergeable(infraConfig)) {
				config = { ...infraConfig, ...presetConfig }
				hasConfig = true
			} else if (presetConfig !== undefined) {
				config = presetConfig
				hasConfig = true
			} else if (infraConfig !== undefined) {
				config = infraConfig
				hasConfig = true
			}

			const configured = hasConfig
				? pluginDef.create(config)
				: pluginDef.create()

			// Check isSessionEnabled — skip plugin if not enabled
			if (configured.isSessionEnabled && !configured.isSessionEnabled({ pluginConfig: config })) {
				continue
			}

			plugins.push(configured)
		}

		// Process preset-only plugins (not registered as system plugins)
		const registeredNames = new Set(plugins.map(p => p.name))
		// Of two entries with one name the last counts, as it does above; the sandbox takes its binds from the same one.
		const lastEntries = new Map((preset.plugins ?? []).map(entry => [entry.pluginName, entry]))
		for (const pluginConfig of lastEntries.values()) {
			if (registeredNames.has(pluginConfig.pluginName)) continue

			const configured = pluginConfig.definition.create(pluginConfig.config)

			if (configured.isSessionEnabled && !configured.isSessionEnabled({ pluginConfig: pluginConfig.config })) {
				continue
			}

			plugins.push(configured)
			registeredNames.add(configured.name)
		}

		// Validate that all declared dependencies are registered
		for (const plugin of plugins) {
			for (const depName of plugin.dependencyNames) {
				if (!registeredNames.has(depName)) {
					throw new Error(
						`Plugin "${plugin.name}" declares dependency on "${depName}", but "${depName}" is not registered. Add it to systemPlugins.`,
					)
				}
			}
		}

		// Stable, so plugins that declare no order keep their registration order.
		return plugins.sort((a, b) => (a.order ?? DEFAULT_PLUGIN_ORDER) - (b.order ?? DEFAULT_PLUGIN_ORDER))
	}

	/**
	 * Build infrastructure-derived plugin configs from preset data.
	 * These are auto-derived for well-known plugins that need preset-level data.
	 */
	private buildInfraConfigs(preset: Preset): Map<string, unknown> {
		const configs = new Map<string, unknown>()

		// agents plugin — derive agentDefinitions from preset.agents
		const agentDefinitions = new Map<string, SpawnableAgentInfo>()
		for (const agentDef of preset.agents) {
			agentDefinitions.set(agentDef.name, {
				name: agentDef.name,
				inputSchema: agentDef.input,
			})
		}
		configs.set('agents', { agentDefinitions })

		// user-chat plugin — empty config
		configs.set('user-chat', {})

		// uploads plugin — needs dataFileStore and preprocessorRegistry from SessionManager
		configs.set('uploads', {
			dataFileStore: this.dataFileStore,
			preprocessorRegistry: this.preprocessorRegistry,
			archiveLimits: this.uploadArchiveLimits,
			maxFileSize: this.uploadMaxFileSize,
			blobStore: this.uploadBlobStore,
			processingTimeoutMs: this.uploadProcessingTimeoutMs,
		})

		if (this.resourceArchiveLimits) {
			configs.set('resources', { archiveLimits: this.resourceArchiveLimits })
		}

		// services plugin — collect services from all agent definitions
		const allAgentConfigs = [preset.orchestrator, ...(preset.communicator ? [preset.communicator] : []), ...preset.agents]
		const servicesByType = new Map<string, ServiceConfig>()
		for (const agentConfig of allAgentConfigs) {
			for (const svc of agentConfig.services ?? []) {
				servicesByType.set(svc.type, svc)
			}
		}
		if (servicesByType.size > 0 && this.portPool) {
			configs.set('services', { services: [...servicesByType.values()], portPool: this.portPool, pidRegistry: this.pidRegistry })
		}

		return configs
	}

	/**
	 * Create a Session instance with all dependencies.
	 * Plugins must be pre-built via buildPlugins() so the composed reducer
	 * can be used for SessionStore before this method is called.
	 *
	 * @param opts.skipReadyHooks - Skip onSessionReady hooks. Used for closed sessions,
	 *   which must remain immutable: running hooks would emit session_handler_* events
	 *   to a sealed event log on every introspection / restart cycle.
	 */
	private async createSessionInstance(
		store: SessionStore,
		preset: Preset,
		plugins: ConfiguredPlugin[],
		entry: SessionCacheEntry,
		opts: { skipReadyHooks?: boolean; holdInterruptedWork?: boolean } = {},
	): Promise<Session> {
		const sessionDir = this.getSessionDir(store.sessionId)
		const sessionLogger = new TeeLogger([
			this.logger.child({ sessionId: store.sessionId }),
			createSessionLogger(this.platform, String(store.sessionId), join(sessionDir, SESSION_LOG_FILE)),
		])

		// Create session
		const session = new Session({
			store,
			preset,
			llmProvider: this.llmProvider,
			llmProviders: this.llmProviders,
			toolExecutor: this.toolExecutor,
			logger: sessionLogger,
			onUserOutput: this.onUserOutput,
			sessionDir,
			sandbox: this.sandboxFor(preset),
			plugins,
			eventStore: this.eventStore,
			llmLogger: this.llmLogger,
			platform: this.platform,
			runtimeActivity: entry.activity,
			registerReopenedSession: (reopenedSession) => this.registerReopenedSession(reopenedSession, entry.activity, entry.tenure),
			onStoreFenced: (error) => {
				this.dropStoppedRuntime(entry.tenure, session)
				if (error instanceof SessionOwnershipLostError) this.markOwnershipLost(entry.tenure)
			},
		})
		entry.runtime = session
		try {
			this.assertAdmission(entry.tenure)
			if (store.getState().status !== 'closed') {
				this.registerSessionEventListener(store.sessionId, store, session, entry)
			}
			const workspaceDir = store.getState().workspaceDir
			// A closed session runs no commands, and it stays readable whatever its directories look like.
			if (store.getState().status !== 'closed') await this.assertSandboxUsable(store.sessionId, preset, workspaceDir)
			await this.platform.fs.mkdir(sessionDir, { recursive: true })
			if (workspaceDir) {
				await this.platform.fs.mkdir(workspaceDir, { recursive: true })
			}
			this.assertAdmission(entry.tenure)
			// Safe for closed sessions — createContext is pure local setup, no event emit.
			await session.initPluginContexts()
			this.assertAdmission(entry.tenure)

			// Before the ready hooks, so nothing they start can act on the work first; a failure disposes the runtime.
			if (opts.holdInterruptedWork) await this.pauseUnresumedAgents(session)
			this.assertAdmission(entry.tenure)
			session.pauseAgentsWithoutDefinition()

			// Skipped for closed sessions to preserve event log immutability.
			if (!opts.skipReadyHooks) await session.callSessionReadyHooks({ resumeInterruptedWork: opts.holdInterruptedWork !== true })
			this.assertAdmission(entry.tenure)
			if (this.interruptedWorkHold.restored === true) this.builtHere.add(store.sessionId)
		} catch (error) {
			const stopped = entry.activity.getSnapshot().state === 'revoked'
			if (entry.tenure.state === 'revoked') session.revoke()
			else if (entry.tenure.state === 'active' && !stopped) await session.dispose('evicted')
			entry.listenerCleanup?.()
			entry.listenerCleanup = undefined
			throw error
		}

		return session
	}

	private sandboxFor(preset: Preset): SessionEnvironment['sandbox'] {
		return this.platform.shell?.confinement === 'host' ? 'host' : this.sandboxLayout?.forPreset(preset.id)
	}

	private async assertSandboxUsable(sessionId: SessionId, preset: Preset, workspaceDir: string | undefined): Promise<void> {
		try {
			await this.sandboxLayout?.forPreset(preset.id)?.assertUsable({ sessionDir: this.getSessionDir(sessionId), workspaceDir })
		} catch (error) {
			if (error instanceof SandboxError) throw new SessionLoadError(ValidationErrors.invalid(error.message))
			throw error
		}
	}

	/**
	 * Collect manager methods from all system plugin definitions.
	 */
	private collectManagerMethods(): Map<string, {
		input: z4.ZodType
		output: z4.ZodType
		handler: (ctx: ManagerMethodContext, input: unknown) => Promise<Result<unknown, DomainError>>
	}> {
		const methods = new Map<string, {
			input: z4.ZodType
			output: z4.ZodType
			handler: (ctx: ManagerMethodContext, input: unknown) => Promise<Result<unknown, DomainError>>
		}>()

		for (const pluginDef of this.systemPlugins) {
			for (const [methodName, methodDef] of Object.entries(pluginDef.managerMethods)) {
				methods.set(`${pluginDef.name}.${methodName}`, methodDef)
			}
		}

		return methods
	}

	/**
	 * Register event listener on a session's store for automatic cache eviction.
	 * When session_closed or session_reopened events fire, the session is evicted
	 * so next getSession() triggers a full load with recovery.
	 *
	 * Cleans up any previous listener for this sessionId (from a prior load)
	 * to prevent duplicate listeners firing on old stores.
	 */
	private registerSessionEventListener(sessionId: SessionId, store: SessionStore, session: Session, entry: SessionCacheEntry): void {
		entry.listenerCleanup?.()
		const unsubscribe = store.onEvent((event) => {
			if (event.type === 'session_closed') {
				if (this.sessions.get(sessionId) === entry) this.beginCacheEntryDisposal(sessionId, entry, session, 'closed')
				else void session.dispose('closed')
			} else if (event.type === 'session_reopened') {
				if (this.sessions.get(sessionId) === entry) this.sessions.delete(sessionId)
				unsubscribe()
				entry.listenerCleanup = undefined
			}
		})
		entry.listenerCleanup = unsubscribe
	}

	private registerReopenedSession(
		session: Session,
		activity: SessionRuntimeActivityController,
		tenure: SessionTenure,
	): Result<SessionReopenRegistration | undefined, DomainError> {
		if (tenure.state !== 'active' || this.tenures.get(session.id) !== tenure) return Err(this.refusal(tenure))
		if (this.shuttingDown) return Err(ValidationErrors.invalid('Session manager is shutting down'))
		if (activity.getSnapshot().state !== 'ready') return Ok(undefined)
		const current = this.sessions.get(session.id)
		if (current && current.runtime !== session) return Err(SessionErrors.alreadyExists(String(session.id)))
		if (current) {
			current.listenerCleanup?.()
			tenure.entries.delete(current)
		}

		const deferred = Promise.withResolvers<Session>()
		void deferred.promise.catch(() => {})
		const entry: SessionCacheEntry = {
			tenure,
			runtime: session,
			state: 'loading',
			promise: deferred.promise,
			activity,
			lastAccessAt: performance.now(),
		}
		this.sessions.set(session.id, entry)
		tenure.entry = entry
		tenure.entries.add(entry)
		void deferred.promise.then(() => { entry.settled = true }, () => { entry.settled = true })

		return Ok({
			complete: async () => {
				if (tenure.state === 'revoked' || this.tenures.get(session.id) !== tenure) {
					throw new SessionRuntimeUnavailableError(session.id, 'revoked')
				}
				if (this.sessions.get(session.id) !== entry) {
					throw new Error(`Reopened session lost cache ownership: ${session.id}`)
				}
				if (tenure.state === 'parking') {
					entry.state = 'ready'
					deferred.resolve(session)
					return
				}
				this.registerSessionEventListener(session.id, session.store, session, entry)
				try {
					// A closed session loads without recovery, so an agent the close cut off still counts as running.
					await this.recoverInterruptedAgents(session.store)
					await session.callSessionReadyHooks()
					if (activity.getSnapshot().state === 'parking') {
						entry.state = 'ready'
						deferred.resolve(session)
						return
					}
					this.assertAdmission(tenure)
					session.checkPendingAgents()
					if (this.sessions.get(session.id) !== entry || entry.state !== 'loading' || activity.getSnapshot().state !== 'ready') {
						throw new Error(`Reopened session became unavailable during ready hooks: ${session.id}`)
					}
					entry.state = 'ready'
					entry.lastAccessAt = performance.now()
					deferred.resolve(session)
				} catch (error) {
					if (activity.getSnapshot().state === 'parking' && error instanceof SessionRuntimeUnavailableError) {
						entry.state = 'ready'
						deferred.resolve(session)
						return
					}
					if (this.sessions.get(session.id) === entry) this.sessions.delete(session.id)
					entry.listenerCleanup?.()
					entry.listenerCleanup = undefined
					deferred.reject(error)
					if (activity.getSnapshot().state === 'ready') await session.dispose('evicted')
					throw error
				}
			},
			abort: (error) => {
				if (this.sessions.get(session.id) === entry) this.sessions.delete(session.id)
				entry.listenerCleanup?.()
				entry.listenerCleanup = undefined
				deferred.reject(error)
			},
		})
	}

	private async evictIdleSessions(): Promise<void> {
		if (this.sessionIdleTimeoutMs === 0) return
		const now = performance.now()
		const disposals: Promise<void>[] = []
		for (const [sessionId, entry] of this.sessions) {
			if (entry.state !== 'ready') continue
			const activity = entry.activity.getSnapshot()
			if (now - Math.max(entry.lastAccessAt, activity.lastActivityAt) < this.sessionIdleTimeoutMs) continue
			if (!entry.activity.tryBeginUnload()) continue
			const session = await entry.promise
			disposals.push(this.beginCacheEntryDisposal(sessionId, entry, session, 'idle'))
		}
		await Promise.all(disposals)
	}

	private beginCacheEntryDisposal(
		sessionId: SessionId,
		entry: SessionCacheEntry,
		session: Session,
		reason: RuntimeDisposalCause,
	): Promise<void> {
		if (entry.unloadPromise) return entry.unloadPromise
		entry.disposalCause = reason
		entry.state = 'evicting'
		entry.activity.beginForcedUnload()
		entry.unloadPromise = session.dispose(RUNTIME_DISPOSAL_CLOSE_REASON[reason])
			.catch((error) => {
				this.logger.error(
					'Failed to dispose session runtime',
					error instanceof Error ? error : new Error(String(error)),
					{ sessionId, reason },
				)
			})
			.finally(() => {
				this.forgetEntry(entry, session)
				if (this.sessions.get(sessionId) === entry) this.sessions.delete(sessionId)
				entry.listenerCleanup?.()
				entry.listenerCleanup = undefined
				if (reason === 'idle') this.cacheEvictions++
				this.logger.debug('Session runtime evicted', { sessionId, reason })
			})
		return entry.unloadPromise
	}

	/** Copies the files of the source session that the forked history refers to. */
	private async copyStoredContent(sourceSessionId: SessionId, targetSessionId: SessionId, events: DomainEvent[]): Promise<void> {
		const sourceSessionDir = this.getSessionDir(sourceSessionId)
		const targetSessionDir = this.getSessionDir(targetSessionId)
		const fs = confineFs(this.platform.fs, [sourceSessionDir, targetSessionDir], { links: 'refuse' })
		const copyDirectory = async (dir: string): Promise<void> => {
			const sourceDir = join(sourceSessionDir, dir)
			if (!(await fs.exists(sourceDir))) return
			const targetDir = join(targetSessionDir, dir)
			await fs.mkdir(targetDir, { recursive: true })
			for (const name of await fs.readdir(sourceDir)) {
				const entry = join(sourceDir, name)
				await copyUnlessRefused(this.logger, entry, () => fs.cp(entry, join(targetDir, name), { recursive: true }))
			}
		}
		for (const dir of [DOCUMENTS_DIR, IMAGES_DIR]) await copyDirectory(dir)
		for (const dir of FULL_TEXT_DIRS) await copyUnlessRefused(this.logger, join(sourceSessionDir, dir), () => copyDirectory(dir))
		await copyUploads({ fs, sourceSessionDir, targetSessionDir, targetSessionId, events, logger: this.logger })
	}

	/**
	 * Drop the residency of a runtime that stopped itself, so the next access reloads from the log.
	 *
	 * Looked up by runtime: a reopen replaces the cache entry but keeps the runtime.
	 */
	private dropStoppedRuntime(tenure: SessionTenure, session: Session): void {
		for (const entry of [...tenure.entries]) {
			if (entry.runtime !== session) continue
			if (this.sessions.get(session.id) === entry) this.sessions.delete(session.id)
			entry.listenerCleanup?.()
			entry.listenerCleanup = undefined
			this.forgetEntry(entry, session)
		}
	}

	private forgetEntry(entry: SessionCacheEntry, session: Session | undefined): void {
		// Late contexts must finish initialization and cleanup before replacement admission.
		if (!entry.settled) {
			void entry.promise.catch(() => {}).then(() => this.forgetEntry(entry, entry.runtime))
			return
		}
		const state = entry.activity.getSnapshot().state
		if (session && state !== 'disposed' && state !== 'revoked') return
		if (session?.hasUnsafeResources()) {
			void session.whenSafe().then(() => {
				if (!session.hasUnsafeResources()) this.forgetEntry(entry, session)
			})
			return
		}
		// A load that failed before its runtime existed may still have a write in flight.
		if (!session && entry.store?.hasPendingWrites()) {
			void entry.store.whenSettled().then(() => this.forgetEntry(entry, session))
			return
		}
		if (!session) entry.activity.markDisposed()
		entry.tenure.entries.delete(entry)
		if (entry.tenure.entry === entry) entry.tenure.entry = undefined
	}

	private isUnsafe(entry: SessionCacheEntry): boolean {
		return entry.runtime ? entry.runtime.hasUnsafeResources() : entry.store?.hasPendingWrites() === true
	}

	/** The log has another owner, so reloading here would replay it and restart its work just to fence again. */
	private markOwnershipLost(tenure: SessionTenure): void {
		if ((tenure.state === 'active' || tenure.state === 'parking') && this.tenures.get(tenure.handle.sessionId) === tenure) tenure.state = 'lost'
	}

	private getSessionDir(sessionId: SessionId): string {
		return join(this.basePath, 'sessions', String(sessionId))
	}
}

function statsFromMetadata(metadata: SessionMetadata): SessionStatsState {
	return {
		totalTokens: metadata.metrics?.totalTokens ?? 0,
		promptTokens: metadata.metrics?.inputTokens ?? 0,
		completionTokens: metadata.metrics?.outputTokens ?? 0,
		cacheReadTokens: 0,
		cacheWriteTokens: 0,
		totalCost: metadata.metrics?.totalCost ?? 0,
		llmCalls: metadata.metrics?.totalLLMCalls ?? 0,
		llmErrors: 0,
		retriedInferences: 0,
		toolCalls: metadata.metrics?.totalToolCalls ?? 0,
		toolErrors: 0,
		userMessages: metadata.metrics?.totalMessages ?? 0,
		compactions: 0,
		agentCount: metadata.metrics?.totalAgents ?? 0,
		firstEventAt: metadata.createdAt,
		lastEventAt: metadata.lastActivityAt,
		byProvider: {},
		byAgent: {},
	}
}
