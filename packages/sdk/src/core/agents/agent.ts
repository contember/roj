/**
 * Agent - OOP wrapper for agent orchestration.
 *
 * Responsibilities:
 * - Process mailbox (inference + tool execution loop)
 * - Embedded scheduling with debounce
 * - Spawn child agents
 */

import z from 'zod/v4'
import { DebounceCallback } from '~/core/agents/debounce.js'
import { AgentId } from '~/core/agents/schema.js'
import { agentWakeKey, type AgentWakeKind } from '~/core/wake-key.js'
import type { AgentState, HandlerResult, InferenceCallRef, ReasoningDetails, ThinkingBlocks } from '~/core/agents/state.js'
import { agentEvents } from '~/core/agents/state.js'
import { withSessionId } from '~/core/events/test-helpers.js'
import type { DomainEvent } from '~/core/events/types.js'
import type { FileStore } from '~/core/file-store/types.js'
import { applyCacheBreakpoint, type CacheTtlConfig } from '~/core/llm/cache-breakpoints.js'
import { storeInlineData, storeMessageInlineData } from '~/core/llm/document-content.js'
import type { ToolResultContent } from '~/core/llm/llm-log-types.js'
import type { LLMLogger } from '~/core/llm/logger.js'
import type { InferenceRequest, InferenceResponse, LLMError, LLMMessage, LLMMetrics, LLMProvider } from '~/core/llm/provider.js'
import { mapProviderError } from '~/core/llm/provider.js'
import { generateLLMCallId, type InferenceFailure, isUnusableAnswerErrorType, LLMCallId, type LLMErrorType, ModelId } from '~/core/llm/schema.js'
import type { LLMResponse } from '~/core/llm/state.js'
import { llmEvents } from '~/core/llm/state.js'
import type {
	AfterInferenceResult,
	AfterToolCallResult,
	BeforeInferenceResult,
	BeforeToolCallResult,
	HandlerName,
	OnCompleteResult,
	OnErrorResult,
	OnStartResult,
} from '~/core/plugins/hook-types.js'
import type {
	AgentPluginConfig,
	BasePluginHookContext,
	ConfiguredPlugin,
	PluginMethodCaller,
	PluginNotification,
} from '~/core/plugins/plugin-builder.js'
import { buildPluginDeps } from '~/core/plugins/plugin-builder.js'
import type { ToolContext } from '~/core/tools/context.js'
import type { ToolDefinition } from '~/core/tools/definition.js'
import type { ToolCall } from '~/core/tools/schema.js'
import { type PendingToolResult, ToolCallId } from '~/core/tools/schema.js'
import { toolEvents } from '~/core/tools/state.js'
import type { Scheduler } from '~/platform/scheduler.js'
import { type RuntimeOperation, type SessionRuntimeActivity, SessionRuntimeUnavailableError } from '~/core/sessions/runtime-activity.js'
import { getAgentUnconsumedMailbox, selectMailboxState } from '~/plugins/mailbox/query.js'
import { mailboxPlugin } from '~/plugins/mailbox/plugin.js'
import { AGENT_BASE_BRIEFING } from '~/prompts/base.js'
import { buildEnvironmentSection } from '~/prompts/builder.js'
import { describeThrown } from '~/lib/utils/describe-thrown.js'
import { Err, Ok, type Result } from '~/lib/utils/result.js'
import type { Logger } from '../../lib/logger/logger.js'
import type { SessionContext } from '../sessions/context.js'
import { RuntimeFileStore } from '../sessions/context.js'
import { isValidSessionId, SessionId } from '../sessions/schema.js'
import type { SessionStore } from '../sessions/session-store.js'
import type { SessionState } from '../sessions/state.js'
import { getEntryAgentId, isOmittedToolResult, omittedRejectedContent, rejectsContent, repeatsInferenceError, resolveAgentOverrides } from '../sessions/state.js'
import type { SessionEnvironment, ToolExecutor } from '../tools/index.js'
import type { AgentContext } from './context.js'
import { sanitizeLLMResponse } from './response-sanitizer.js'
import { isRetryableLLMError, withLLMRetry } from './retry.js'

// ============================================================================
// Types
// ============================================================================

/**
 * Agent configuration - includes both behavior and debounce settings.
 */
export interface AgentConfig<TInput = unknown> {
	systemPrompt: string
	model: ModelId
	spawnableAgents: string[]
	// ToolDefinition<any> required: ToolDefinition is contravariant in TInput,
	// so ToolDefinition<SpecificInput> is not assignable to ToolDefinition<unknown>
	/** Preset-level static tools (merged with plugin tools at runtime) */
	tools?: ToolDefinition<any>[]
	/** Debounce time in ms before processing agent mailbox. Default: 500ms */
	debounceMs?: number
	/** Optional callback to determine when to process */
	debounceCallback?: DebounceCallback
	/** Interval in ms for checking debounce callback (default: 100) */
	checkIntervalMs?: number
	/** Optional Zod schema for typed agent input validation */
	input?: z.ZodType<TInput>
	/** Per-plugin agent-level configs */
	plugins?: AgentPluginConfig[]
	/**
	 * Prompt cache TTL for breakpoints emitted by this agent's inference calls.
	 * '1h' opts into Anthropic's extended cache tier (write 2× input, read 0.1×)
	 * — useful for long-lived agents (e.g. an orchestrator that waits minutes
	 * between user turns) where the default 5-minute TTL would expire and force
	 * full re-uploads. Omit (or '5m') for the standard tier.
	 *
	 * A bare tier applies to both breakpoints; `{ prefix, tail }` sets them
	 * independently, which usually pays better. See {@link CacheTtlConfig}.
	 */
	cacheTtl?: CacheTtlConfig
	/** Outer backoff between error-resume cycles (see BaseAgentConfig.errorResumeBackoff). */
	errorResumeBackoff?: { baseDelayMs?: number; maxDelayMs?: number }
}

/**
 * Dependencies for creating an Agent.
 */
export interface AgentDependencies {
	id: AgentId
	getSessionContext: (activity?: SessionRuntimeActivity) => SessionContext
	store: SessionStore
	llmProvider: LLMProvider
	/** Named provider instances, passed to InferenceContext for middleware routing */
	llmProviders?: ReadonlyMap<string, LLMProvider>
	/** The call log `llmProvider` writes to; a turn interrupted by a restart reads its response back from it. */
	llmLogger?: LLMLogger
	toolExecutor: ToolExecutor
	logger: Logger
	config: AgentConfig
	plugins: ConfiguredPlugin[]
	/** Session environment directories for tool context */
	environment: SessionEnvironment
	/** FileStore for resolving agent-visible file:// paths (used by LLM provider) */
	fileStore: FileStore
	/** Plugin contexts created by session-level initPluginContexts(), keyed by plugin name */
	pluginContexts?: ReadonlyMap<string, unknown>
	/** Callback for sending plugin notifications directly to transport */
	sendNotification?: (notification: PluginNotification) => void
	/** Callback for resolving cross-plugin method calls (delegates to session) */
	pluginMethodCaller?: PluginMethodCaller
	/** Callback for scheduling this agent for processing */
	schedule?: () => void
}

// ============================================================================
// Agent
// ============================================================================

/**
 * Agent handles mailbox processing, inference, and tool execution.
 *
 * Features:
 * - Debounced processing (timer or callback-based)
 * - LLM inference with retry
 * - Context compaction
 * - Tool execution
 */
export class Agent {
	readonly id: AgentId
	private readonly config: AgentConfig
	private readonly getSessionContext: (activity?: SessionRuntimeActivity) => SessionContext
	private stepOperation?: RuntimeOperation
	private locallyStopped = false
	private schedulerTail: Promise<void> = Promise.resolve()
	private schedulerFailure: unknown[] = []
	private readonly store: SessionStore
	private readonly logger: Logger
	private readonly llmProvider: LLMProvider
	private readonly llmProviders: ReadonlyMap<string, LLMProvider>
	private readonly llmLogger?: LLMLogger
	private readonly toolExecutor: ToolExecutor
	private readonly plugins: ConfiguredPlugin[]
	private readonly environment: SessionEnvironment
	private readonly fileStore: FileStore
	private readonly pluginContexts: ReadonlyMap<string, unknown>
	private readonly sendNotification?: (notification: PluginNotification) => void
	private readonly pluginMethodCaller?: PluginMethodCaller
	private readonly scheduleCallback?: () => void

	/** Merged tools map: config tools + plugin tools (plugins override). Rebuilt each processing cycle. */
	private builtTools?: Map<string, ToolDefinition>

	// Scheduler state (embedded)
	/** Poll timer for the debounceCallback path only — see scheduleProcessing(). */
	private debounceCheckTimer?: ReturnType<typeof setTimeout>
	/** Whether a retry wake is armed. In-memory: a fresh process re-arms from replayed state. */
	private errorRetryArmed = false
	private releaseScheduledLease?: () => void
	/** Host scheduler, resolved once — the platform never changes for a session. */
	private scheduler?: Scheduler
	private processing = false
	private scheduled = false
	private scheduledAt = 0
	private pendingReschedule = false
	/** In-flight continue() calls, so disposal can drain a turn instead of racing it. */
	private readonly inFlightContinues = new Set<Promise<void>>()
	private readonly abortController = new AbortController()

	constructor(deps: AgentDependencies) {
		this.id = deps.id
		this.config = deps.config
		this.getSessionContext = deps.getSessionContext
		this.store = deps.store
		this.logger = deps.logger
		this.llmProvider = deps.llmProvider
		this.llmProviders = deps.llmProviders ?? new Map()
		this.llmLogger = deps.llmLogger
		this.toolExecutor = deps.toolExecutor
		this.plugins = deps.plugins
		this.environment = deps.environment
		this.fileStore = deps.fileStore
		this.pluginContexts = deps.pluginContexts ?? new Map()
		this.sendNotification = deps.sendNotification
		this.pluginMethodCaller = deps.pluginMethodCaller
		this.scheduleCallback = deps.schedule
	}

	/** Built on first use: a plugin that fails in the constructor would leave the session without the agent. */
	private get tools(): Map<string, ToolDefinition> {
		return this.builtTools ??= this.buildToolsMap()
	}

	/**
	 * Turn the agent is working on: committed turns plus the one in flight.
	 * Read from persisted state so a reload or a compaction can't reset it.
	 */
	private get turnNumber(): number {
		return (this.state?.turnNumber ?? 0) + 1
	}

	/**
	 * Get the current agent state from store.
	 */
	get state(): AgentState | null {
		return this.store.getAgentState(this.id)
	}

	/**
	 * Model for the next inference: the session override if one is set, else the
	 * model from the preset definition.
	 *
	 * Resolved per inference rather than frozen at construction so that changing
	 * the override applies to agents that are already running. Applying it in
	 * `Session.getAgentConfig()` instead would only reach agents created after the
	 * change, and catching up the rest would mean rebuilding live Agent instances
	 * mid-turn — abort controllers, debounce timers and mailbox state included.
	 */
	private resolveModel(): ModelId {
		const definitionName = this.state?.definitionName
		if (definitionName === undefined) return this.config.model
		return resolveAgentOverrides(this.store.getState(), definitionName).model ?? this.config.model
	}

	// ============================================================================
	// Public API
	// ============================================================================

	/** Drop the scheduled lease. Idempotent — the release closure self-guards. */
	private dropScheduledLease(): void {
		this.releaseScheduledLease?.()
		this.releaseScheduledLease = undefined
	}

	/**
	 * Unified processing entry point - decides what to do next.
	 * Safe to call multiple times; skips if already processing.
	 */
	continue(): Promise<void> {
		const pending = this.runContinue().finally(() => {
			this.inFlightContinues.delete(pending)
		})
		this.inFlightContinues.add(pending)
		return pending
	}

	/**
	 * Await the turn that is currently running, if any — including work it starts
	 * while draining. Never rejects: callers use it to drain before teardown, not
	 * to observe processing errors.
	 */
	async waitForIdle(): Promise<void> {
		while (this.inFlightContinues.size > 0) {
			await Promise.allSettled([...this.inFlightContinues])
		}
	}

	private async runContinue(): Promise<void> {
		// Release before the guards: both early-return paths are reachable from a
		// fired timer, and the lease would otherwise outlive the schedule forever.
		// The retry lease is not touched here — it only ever exists inside the
		// retry callback, which releases it itself.
		this.dropScheduledLease()
		if (this.processing) return
		if (this.store.isClosed()) return
		if (this.locallyStopped) return
		this.processing = true
		this.scheduled = false

		try {
			while (true) {
				const operation = this.getSessionContext().runtimeActivity.tryOperation(`agent:${this.id}:step`)
				if (!operation) return
				this.stepOperation = operation
				try {
				const agentState = this.state
				if (!agentState) break

				const decision = this.decide(agentState)

				// Rebuild tools map each cycle so plugin-dynamic tools reflect current state. Not for an agent that
				// runs nothing: a failure would send a paused one round this loop without end.
				if (decision !== 'idle' && decision !== 'paused') this.builtTools = this.buildToolsMap()

				switch (decision) {
					case 'idle':
						this.logger.debug('Agent has nothing to do', {
							agentId: this.id,
							status: agentState.status,
						})
						return

					case 'paused':
						this.logger.debug('Agent is paused, skipping processing', { agentId: this.id })
						return

					case 'on_start':
						await this.executeOnStart(agentState)
						continue

					case 'tool_exec': {
						this.logger.info('Executing pending tool calls', {
							agentId: this.id,
							count: agentState.pendingToolCalls.length,
						})
						const toolCall = agentState.pendingToolCalls[0]
						if (toolCall) {
							await this.executeToolCall(toolCall)
							// A tool hook may have paused the agent — stop the turn here instead of
							// running the remaining tools (they stay pending and run after resume).
							const currentState = this.state
							if (!currentState || currentState.status === 'paused') return
							if (this.abortController.signal.aborted) return
							// Re-entering on an unchanged head would hand decide() the same call forever.
							if (currentState.pendingToolCalls[0]?.id === toolCall.id) {
								this.logger.error('Tool call stayed pending after execution, ending turn', undefined, {
									agentId: this.id,
									toolCallId: toolCall.id,
									toolName: toolCall.name,
								})
								return
							}
						}
						if (this.state?.pendingToolCalls.length) continue
						// Schedule re-entry via debounce after tool execution
						// (allows debounce callback to wait for child responses, etc.)
						this.scheduleProcessing()
						return
					}

					case 'resume_from_error': {
						// Outer backoff between error-resume cycles: after an inference exhausts
						// its LLM retries on a retryable error, the dequeue token stays unconsumed
						// (preserve-for-retry), so decide() would re-enter infer immediately and
						// spin without limit during a provider outage. Yield instead and come back
						// when the backoff elapses; a session restart resets the episode.
						const backoffRemainingMs = this.errorResumeDelayMs(agentState)
						if (backoffRemainingMs > 0) {
							this.scheduleErrorRetry(backoffRemainingMs)
							return
						}
						await this.store.emitBatchIf([withSessionId(
							this.store.sessionId,
							agentEvents.create('agent_resumed', { agentId: this.id, afterBackoff: true }),
						)], () => !this.isPaused())
						continue
					}

					case 'infer':
						await this.runInference(agentState)
						continue

					case 'complete':
						await this.executeOnComplete(agentState)
						return
				}
				} catch (err) {
					if (!(err instanceof PluginHookError) || this.isLeaving()) throw err
					await this.pauseOnPluginFailure(err)
					// The loop goes on, as a resume that came during the onPause hooks relies on it.
				} finally {
					operation.release()
					this.stepOperation = undefined
				}
			}
		} catch (err) {
			if (this.abortController.signal.aborted) {
				this.logger.debug('Agent processing aborted', { agentId: this.id })
				return
			}
			this.logger.error('Unexpected error in agent processing', err instanceof Error ? err : new Error(String(err)), {
				agentId: this.id,
				sessionId: this.store.sessionId,
			})
		} finally {
			this.processing = false
			if (this.pendingReschedule) {
				this.pendingReschedule = false
				this.scheduleProcessing()
			}
		}
	}

	/**
	 * Schedule processing with debounce.
	 * Use this when receiving new messages or after tool execution.
	 */
	scheduleProcessing(): void {
		if (this.locallyStopped || this.getSessionContext().runtimeActivity.getSnapshot().state !== 'ready') return
		if (this.scheduled) return
		if (this.store.isClosed()) return
		// After shutdown() a fresh schedule would outlive the drain and fire against
		// a session that already cleared its agents and plugin contexts.
		if (this.abortController.signal.aborted) return
		if (this.processing) {
			this.pendingReschedule = true
			return
		}

		this.cancelSchedule()
		try {
			this.releaseScheduledLease = this.getSessionContext().runtimeActivity.acquire(`agent:${this.id}:scheduled`)
		} catch {
			return
		}
		this.scheduled = true
		this.scheduledAt = Date.now()

		const agentState = this.state
		if (!agentState) {
			this.cancelSchedule()
			return
		}

		if (this.config.debounceCallback) {
			// Stays a plain timer: the poll re-enters with a closure and its own
			// in-memory `scheduled` guard, neither of which a resumed wake can carry.
			const checkInterval = this.config.checkIntervalMs ?? 100

			const scheduleCheck = () => {
				this.debounceCheckTimer = setTimeout(() => {
					// A throw here (hasPluginPendingMessages, or the preset-supplied
					// debounceCallback — user code) must not strand the scheduled lease.
					void this.runDebounceCheck(scheduleCheck)
				}, checkInterval)
			}

			scheduleCheck()
		} else {
			// Debounce by wake (default: 500ms) — nothing but the key is needed to resume.
			this.armWake('debounce', this.config.debounceMs ?? 500)
		}
	}

	/**
	 * Run the continuation a due wake stands for — the one entry point for a host,
	 * whether this process armed the delay or an alarm held it across an eviction.
	 */
	async deliverWake(kind: AgentWakeKind): Promise<void> {
		this.getSessionContext().runtimeActivity.assertAvailable()
		if (this.abortController.signal.aborted) return

		switch (kind) {
			case 'debounce':
				// Not scheduleProcessing(): that arms a fresh delay and the turn never runs.
				this.scheduled = false
				await this.continue()
				break

			case 'retry':
				this.errorRetryArmed = false
				// While a turn runs this arms nothing, only a reschedule for when it ends.
				this.scheduleProcessing()
				break
		}
		// A turn may already be running (one a session load started); a host that drops its retry once
		// this resolves must not do so before that turn is done.
		await this.waitForIdle()
	}

	/** One debounce-callback check. Never rejects: when it fails, the agent goes on as if there were no callback. */
	private async runDebounceCheck(scheduleNext: () => void): Promise<void> {
		const operation = this.getSessionContext().runtimeActivity.tryOperation(`agent:${this.id}:debounce-check`)
		if (!operation) return
		try {
			// Re-read state fresh each check — no stale data
			const currentState = this.state
			if (!currentState) {
				this.cancelSchedule()
				return
			}

			// Guard: schedule could be cancelled between timer fire and here
			if (!this.scheduled) return

			const sessionState = this.store.getState()
			const unconsumed = getUnconsumedMessages(sessionState, this.id)
			const pendingToolResults = currentState.pendingToolResults

			const hasPendingInput = this.hasPluginPendingMessages()

			// If no messages, no pending tool results, and no plugin pending, nothing to do
			if (unconsumed.length === 0 && pendingToolResults.length === 0 && !hasPendingInput) {
				this.cancelSchedule()
				return
			}

			const now = Date.now()
			const datedInput = unconsumed.length > 0 ? unconsumed : pendingToolResults
			// Plugin input has no time of its own; it schedules the agent as it comes.
			const waitingSince = datedInput.length > 0 ? datedInput.map((input) => input.timestamp) : [this.scheduledAt]
			const oldestWaitingMs = now - Math.min(now, ...waitingSince)

			const decision = await this.config.debounceCallback!({
				messages: unconsumed,
				oldestWaitingMs,
				totalPending: unconsumed.length,
				pendingToolResults,
				hasPendingInput,
			})

			// Re-check after async callback — schedule could be cancelled during await
			if (!this.scheduled) return

			if (decision === 'process_now') {
				this.processNow()
			} else {
				// Callback said "wait" — schedule next check. Fresh state next iteration.
				scheduleNext()
			}
		} catch (err) {
			this.logger.error('Debounce check failed, processing now', err instanceof Error ? err : undefined, { agentId: this.id })
			// Cancelled or shut down while the callback ran
			if (this.scheduled) this.processNow()
		} finally {
			operation.release()
		}
	}

	private processNow(): void {
		this.cancelSchedule()
		this.continue().catch((err) => {
			this.logger.error('Unhandled error in continue()', err instanceof Error ? err : undefined, { agentId: this.id })
		})
	}

	/**
	 * Shutdown the agent - cancel any scheduled processing.
	 */
	shutdown(activity?: SessionRuntimeActivity): void {
		if (activity) this.scheduler = this.getSessionContext(activity).platform.scheduler
		try {
			this.abortController.abort()
		} catch {
			// AbortError may be thrown synchronously by abort signal listeners
		}
		this.cancelSchedule()
		this.errorRetryArmed = false
		this.cancelWake('retry')
	}

	/**
	 * Check if processing is scheduled.
	 */
	isScheduled(): boolean {
		return this.scheduled
	}

	/**
	 * Run a one-off LLM call using the agent's current system prompt, tools, and
	 * conversation prefix, with extra trailing messages appended. Does not emit
	 * agent inference events and does not mutate conversation history; the call
	 * is logged via the LLM provider's normal logging pipeline.
	 *
	 * Intended for plugins that need a constrained side-channel inference
	 * leveraging the agent's already-warm prompt cache — e.g. context-compact
	 * uses this to ask the same model for a summary, paying only the trailing
	 * uncached portion plus output tokens.
	 *
	 * The cache breakpoint is placed so that everything up to (but excluding)
	 * `extraMessages` is cacheable, matching the previous regular inference.
	 */
	async runAuxiliaryInference(extraMessages: LLMMessage[]): Promise<Result<InferenceResponse, LLMError>> {
		return this.runScopedAuxiliaryInference(extraMessages, this.getSessionContext().runtimeActivity)
	}

	private async runScopedAuxiliaryInference(extraMessages: LLMMessage[], activity: SessionRuntimeActivity): Promise<Result<InferenceResponse, LLMError>> {
		const operation = activity.tryOperation(`agent:${this.id}:auxiliary`)
		if (!operation) throw new SessionRuntimeUnavailableError(this.store.sessionId, activity.getSnapshot().state)
		try {
		const agentState = this.state
		if (!agentState) {
			return Err({ type: 'invalid_request', message: `Agent ${this.id} has no state` })
		}

		// pendingToolResults aren't in conversationHistory yet (they get committed
		// by the next inference_completed), but the assistant tool_use that
		// demands them IS at the tail of history. Without these inlined, an
		// aux call placed mid-tool-turn (e.g. by the context-compact plugin's
		// beforeInference hook) lands as `[…, assistant(tool_use), extraMessages]`
		// and Anthropic rejects with "tool_use blocks must be followed by
		// tool_result blocks".
		const pendingToolResultMessages = this.buildPendingMessages(agentState)
		const baseMessages: LLMMessage[] = [
			...agentState.preamble,
			...agentState.conversationHistory,
			...pendingToolResultMessages,
		]
		const messages = [...baseMessages, ...extraMessages]
		const cachedMessages = applyCacheBreakpoint(messages, extraMessages.length, this.config.cacheTtl, agentState.preamble.length)

		const request: InferenceRequest = {
			model: this.resolveModel(),
			systemPrompt: this.buildSystemPrompt(),
			messages: cachedMessages,
			tools: this.tools.size > 0 ? [...this.tools.values()] : undefined,
		}

		const result = await this.llmProvider.inference(request, {
			sessionId: this.store.sessionId,
			agentId: this.id,
			signal: this.abortController.signal,
			fileStore: new RuntimeFileStore(this.fileStore, operation.activity),
			providers: this.llmProviders,
		})

		// Auxiliary calls don't go through emitInferenceCompleted (that event mutates
		// conversation state), so without this their tokens/cost would be billed but
		// never show up in session stats or metadata. Emit a stats-only event instead.
		const metrics = result.ok ? result.value.metrics : result.error.metrics
		if (metrics !== undefined) await this.store.emit(this.auxiliaryUsage(metrics))

		return result
		} finally { operation.release() }
	}

	// ============================================================================
	// Private methods - Processing
	// ============================================================================

	/**
	 * Determine the next action based on current agent state.
	 */
	private decide(state: AgentState): 'idle' | 'paused' | 'on_start' | 'tool_exec' | 'infer' | 'resume_from_error' | 'complete' {
		if (state.status === 'paused') return 'paused'
		if (!state.onStartCalled) return 'on_start'
		if (state.status === 'tool_exec' && state.pendingToolCalls.length > 0) return 'tool_exec'
		if (state.status === 'pending') {
			if (hasWork(state) || this.hasPluginPendingMessages()) return 'infer'
			return state.completionHandled ? 'idle' : 'complete'
		}
		if (state.status === 'errored') {
			// Errored with new messages (e.g. user sent a message): emit resume event, then retry
			// Only check for new messages, not stale pendingToolResults — those were present when inference failed
			if (this.hasPluginPendingMessages()) return 'resume_from_error'
			return state.completionHandled ? 'idle' : 'complete'
		}
		return 'idle'
	}

	private static readonly DEFAULT_ERROR_RESUME_BASE_DELAY_MS = 5_000
	private static readonly DEFAULT_ERROR_RESUME_MAX_DELAY_MS = 60_000

	/**
	 * Remaining wait before an errored agent may resume. Exponential in the number
	 * of consecutive failures, measured from the last failure; 0 = resume now.
	 * Capped rather than ceilinged: the preserved message keeps retrying at the max
	 * delay until the provider recovers — dropping it would lose user work.
	 */
	private errorResumeDelayMs(state: AgentState): number {
		const failures = state.consecutiveInferenceFailures ?? 0
		const lastFailureAt = state.lastInferenceFailureAt
		if (failures === 0 || lastFailureAt === undefined) return 0
		const base = this.config.errorResumeBackoff?.baseDelayMs ?? Agent.DEFAULT_ERROR_RESUME_BASE_DELAY_MS
		const max = this.config.errorResumeBackoff?.maxDelayMs ?? Agent.DEFAULT_ERROR_RESUME_MAX_DELAY_MS
		const delay = Math.min(base * 2 ** (failures - 1), max)
		return Math.max(0, lastFailureAt + delay - Date.now())
	}

	/**
	 * Re-run continue() once the error-resume backoff elapses. A concurrent
	 * scheduleProcessing() (new message) is harmless — continue() re-checks the
	 * remaining backoff and re-arms if it hasn't elapsed yet.
	 */
	private scheduleErrorRetry(delayMs: number): void {
		if (this.errorRetryArmed) return
		if (this.store.isClosed()) return
		// Nothing cancels a wake armed after shutdown(), and delivering it would
		// reload a session this host has already torn down.
		if (this.abortController.signal.aborted) return
		this.errorRetryArmed = true
		// The backoff itself is unleased: a provider that keeps failing would
		// otherwise pin the runtime resident forever, and the preserved dequeue
		// token is in the event log, so a rebuilt runtime still has the work.
		this.armWake('retry', delayMs)
	}

	private static readonly MAX_INFERENCE_RETRIES = 3

	/** Non-retryable failures of the same tool-result turn after which the agent pauses instead of staying errored. */
	private static readonly MAX_CONSECUTIVE_REJECTED_TURNS = 3

	/** Max retries for empty LLM responses (provider glitch). Total attempts = this + 1. */
	private static readonly MAX_EMPTY_RESPONSE_RETRIES = 2

	/**
	 * Run inference on agent's mailbox.
	 * Runs when there are unconsumed messages OR pending tool results.
	 */
	private async runInference(initialAgentState: AgentState, retryCount = 0): Promise<void> {
		let agentState = initialAgentState
		const hasToolResults = agentState.pendingToolResults.length > 0

		// Collect plugin dequeue messages (includes mailbox messages)
		const pluginDequeued = this.collectPluginMessages()

		// Need either tool results or plugin messages to process
		if (!hasToolResults && pluginDequeued.length === 0) return

		// 0. beforeInference handler - can skip LLM entirely or pause
		const beforeResult = await this.executeBeforeInference(agentState)
		if (beforeResult?.action === 'pause') return
		const givenResponse = beforeResult?.action === 'skip' ? beforeResult.response : undefined

		// 1. Context compaction is now handled by the context-compact plugin's beforeInference hook
		// (which runs above). If compaction occurred, agent state was updated via context_compacted event.
		// Re-read agent state to pick up any compacted history.
		const postHookState = this.state
		if (postHookState) {
			agentState = postHookState
		}

		// 2. Build pending messages (tool results only)
		const collectedMessages = this.buildPendingMessages(agentState)

		// 2b. Append plugin dequeued messages (includes mailbox messages)
		for (const dequeued of pluginDequeued) {
			collectedMessages.push(...dequeued.messages)
		}

		// 2c. Move inline documents and images to the session store: history keeps a reference the provider
		// reads on every inference, and the event log never holds their bytes.
		const pendingMessages = await Promise.all(collectedMessages.map((message) => storeMessageInlineData(message, this.stepFileStore())))

		// 2d. A turn a restart caught in flight: when its response reached the call log and the
		// turn still answers the same input, commit that response instead of paying for it again.
		const inputKey = inferenceInputKey(agentState, pluginDequeued)
		const interrupted = agentState.interruptedInference
		const replayed = givenResponse !== undefined || interrupted === undefined || interrupted.answerDropped ? null : await this.readInterruptedResponse(interrupted, inputKey)
		const retried = interrupted !== undefined && replayed === null
		// Chosen before the request so inference_started records it; without a call log it would name no row.
		const firstCallId = replayed !== null ? interrupted?.llmCallId : this.llmLogger === undefined || givenResponse !== undefined ? undefined : generateLLMCallId()

		// An answer nobody will use was still paid for. In one batch with the start, which forgets the interrupted call.
		const unusedMetrics = retried && !interrupted.answerDropped
			? await this.llmLogger?.getLoggedMetrics(this.store.sessionId, interrupted.llmCallId) ?? null
			: null

		// 3. Inference start - emit with pending messages, unless a pause was made since the turn began: the start would overwrite it.
		const started = await this.store.emitBatchIf([
			...(unusedMetrics === null ? [] : [this.auxiliaryUsage(unusedMetrics, interrupted?.llmCallId)]),
			withSessionId(
				this.store.sessionId,
				llmEvents.create('inference_started', {
					agentId: this.id,
					messages: pendingMessages,
					consumedMessageIds: [],
					llmCallId: firstCallId,
					inputKey: firstCallId === undefined ? undefined : inputKey,
					retried: retried && givenResponse === undefined ? true : undefined,
				}),
			),
		], () => !this.isPaused())
		if (!started) return

		// A hook answered instead of the model: the turn is committed and its input consumed like any other.
		if (givenResponse !== undefined) {
			await this.emitInferenceCompleted(givenResponse, undefined)
			await this.consumeDequeuedTokens(pluginDequeued)
			return
		}

		// 4. Build LLM messages — re-read state to include inference_started changes
		const preInferenceState = this.state
		if (preInferenceState) {
			agentState = preInferenceState
		}
		const messages = this.buildLLMMessages(agentState, pendingMessages)

		// 4b. Append ephemeral context (not stored in history, recreated each inference)
		const ephemeralParts: string[] = []

		// Collect status messages from all plugins
		const pluginStatus = this.getPluginStatus()
		if (pluginStatus) ephemeralParts.push(pluginStatus)

		if (ephemeralParts.length > 0) {
			messages.push({
				role: 'user',
				content: `<session-context>\n${ephemeralParts.join('\n\n')}\n</session-context>`,
			})
		}

		// Mark cache breakpoint — ephemeral session-context suffix is excluded
		// so it doesn't invalidate the cache on every inference.
		const cachedMessages = applyCacheBreakpoint(
			messages,
			ephemeralParts.length > 0 ? 1 : 0,
			this.config.cacheTtl,
			agentState.preamble.length,
		)

		// 5. LLM inference (with retry)
		const request: InferenceRequest = {
			model: this.resolveModel(),
			systemPrompt: this.buildSystemPrompt(),
			messages: cachedMessages,
			tools: this.tools.size > 0 ? [...this.tools.values()] : undefined,
			// Stop sequences to prevent hallucination of message tags
			stopSequences: ['<message'],
		}

		this.logger.debug('Running inference', {
			sessionId: this.store.sessionId,
			agentId: this.id,
			messageCount: messages.length,
		})

		// Capture llmCallId from the logging provider
		let llmCallId: LLMCallId | undefined = replayed === null ? undefined : firstCallId
		// Only the first request goes under the recorded id; later attempts get their own rows.
		let plannedCallId = replayed === null ? firstCallId : undefined
		let replayedResponse = replayed ?? undefined

		// An empty answer is sometimes a provider glitch, so it is asked for again, with a nudge. A refusal or a filtered
		// answer arrives as a non-retryable error: the same input gets the same verdict and costs another full request.
		let llmResponse: Result<InferenceResponse, LLMError>
		let emptyAttempts = 0
		let nudgeInjected = false
		while (true) {
			if (replayedResponse !== undefined) {
				llmResponse = Ok(replayedResponse)
				replayedResponse = undefined
			} else {
				llmResponse = await withLLMRetry(
					async () => {
						// Async, so that also a middleware that throws before it returns a promise ends in the catch.
						const attempt = await (async () => this.llmProvider.inference(request, {
							sessionId: this.store.sessionId,
							agentId: this.id,
							onLLMCallCreated: (createdId) => {
								llmCallId = LLMCallId(createdId)
							},
							claimLLMCall: () => {
								const callId = plannedCallId
								plannedCallId = undefined
								return callId === undefined ? undefined : { llmCallId: callId, retried }
							},
							signal: this.abortController.signal,
							fileStore: this.stepFileStore(),
							providers: this.llmProviders,
						}))().catch((error: unknown) => {
							// A provider or a middleware that throws would leave the agent inferring for good.
							this.logger.error('LLM provider threw', error instanceof Error ? error : undefined, { agentId: this.id })
							return Err(mapProviderError(error, { timedOut: !this.abortController.signal.aborted }))
						})
						if (!attempt.ok && attempt.error.metrics !== undefined) await this.store.emit(this.auxiliaryUsage(attempt.error.metrics, llmCallId))
						return attempt
					},
					{ logger: this.logger, signal: this.abortController.signal },
				)
			}

			if (!llmResponse.ok) break

			const answer: InferenceResponse = llmResponse.value
			if (answer.content?.trim() || answer.toolCalls.length > 0) break

			if (emptyAttempts >= Agent.MAX_EMPTY_RESPONSE_RETRIES) {
				if (pluginDequeued.length === 0 && this.hasHandedOver(agentState.pendingToolResults)) {
					// The waiting protocol without its word: the agent already told someone, so the turn is complete.
					llmResponse = Ok({ ...answer, content: 'WAITING' })
					break
				}
				await this.store.emit(this.auxiliaryUsage(answer.metrics, llmCallId))
				llmResponse = Err({ type: 'empty_response', message: `The model returned an empty answer ${emptyAttempts + 1} times in a row` })
				break
			}
			await this.store.emit(this.auxiliaryUsage(answer.metrics, llmCallId))
			emptyAttempts++
			this.logger.warn('LLM returned an empty response, retrying', {
				agentId: this.id,
				attempt: emptyAttempts,
			})

			// Inject a one-shot nudge after the first empty response. Appended after the
			// existing cache breakpoint, so the cached prefix still hits — only the new
			// tail is uncached. Uses the canonical "WAITING" literal so the response is
			// recognized by the sanitizer and limits-guard plugin.
			if (!nudgeInjected) {
				request.messages.push({
					role: 'user',
					content:
						'<system-nudge>Your previous response was empty (no text and no tool calls). '
						+ 'Either produce a meaningful response — text or tool calls — or, if you '
						+ 'have nothing to do, output only the word WAITING on its own line per the '
						+ 'waiting protocol.</system-nudge>',
				})
				nudgeInjected = true
			}
		}

		if (!llmResponse.ok) {
			// Aborted (shutdown / interruption): bail silently. Emitting inference_failed
			// would leave the agent in 'errored' with unconsumed plugin tokens — decide()
			// would then loop resume_from_error ↔ infer forever (each retry re-aborts).
			if (llmResponse.error.type === 'aborted') return

			// Non-retryable failures (invalid_request, context_length) will fail the same
			// way on every retry. Mark plugin tokens consumed before emitting
			// inference_failed so decide()'s resume_from_error path doesn't re-feed the
			// same message into a doomed retry loop. Retryable errors (rate_limit,
			// server_error, network_error, timeout) keep the preserve-for-retry semantics.
			// The user's text stays queued while the turn carried another suspect: the retry leaves out a rejected
			// attachment with a note, or counts toward the rejected-turn pause while the tool results stay unchanged.
			// Sources with `markRejected` are never consumed here: when the content is not at fault, their input stays queued.
			const inferenceFailure: InferenceFailure = {
				errorType: llmResponse.error.type,
				model: request.model,
				providerError: llmResponse.error.providerError,
			}
			const unusableAnswer = isUnusableAnswerErrorType(llmResponse.error.type)
			// A pause that landed during the call already stops the retry loop, so the turn keeps its whole input for the resume.
			const pausedDuringCall = this.state?.status === 'paused'
			const closesTurn = unusableAnswer && !pausedDuringCall
			let unconsumed: PluginHookError | undefined
			if (!isRetryableLLMError(llmResponse.error) && !unusableAnswer && !pausedDuringCall) {
				const leftOut = rejectsContent(inferenceFailure) && await this.markDequeuedRejected(pluginDequeued, llmResponse.error)
				const otherSuspect = leftOut || agentState.pendingToolResults.some((result) => !isOmittedToolResult(result))
				const doomed = pluginDequeued.filter(({ plugin }) => plugin.dequeue?.markRejected === undefined && !(otherSuspect && plugin.dequeue?.inputKind === 'userText'))
				try {
					// What the agent was asked goes last, so it stays queued when another source fails and a resume sends it again.
					const inOrder = [...doomed].sort((a, b) => dropOrder(a.plugin) - dropOrder(b.plugin))
					await this.consumeDequeuedTokens(inOrder, { note: rejectionNote(llmResponse.error), stopAtFailure: true })
				} catch (error) {
					if (!(error instanceof PluginHookError) || this.isLeaving()) throw error
					unconsumed = error
				}
			}

			// 4a. Inference failed — emit inference_failed without marking plugin messages
			// consumed. The reducer leaves pendingToolResults / mailbox tokens intact so the
			// next inference rebuilds the same turn; marking consumed here would drop the
			// mailbox tokens and the retry would be missing the user message.
			// An outage repeats the same retryable error every error-resume cycle; its body is kept once per episode.
			const stateBeforeFailure = this.state
			const repeatsRetryableFailure = stateBeforeFailure !== null && repeatsInferenceError(stateBeforeFailure, llmResponse.error.type)
			const willRetry = unconsumed === undefined && this.hasInputAfterFailure(closesTurn ? pluginDequeued : [])
			const failed = withSessionId(
				this.store.sessionId,
				llmEvents.create('inference_failed', {
					agentId: this.id,
					error: llmResponse.error.message,
					llmCallId,
					providerError: repeatsRetryableFailure ? undefined : llmResponse.error.providerError,
					errorType: llmResponse.error.type,
					model: request.model,
					willRetry,
				}),
			)
			await this.store.emitBatch([
				...(closesTurn && stateBeforeFailure !== null ? [this.closeUnansweredTurn(stateBeforeFailure, llmResponse.error.type)] : []),
				failed,
			])
			if (closesTurn) await this.releaseUnansweredInput(pluginDequeued, llmResponse.error)
			const errorState = this.state
			const rejected = errorState?.consecutiveRejectedTurns ?? 0
			// A rejected tool-result turn is rebuilt unchanged after every restart and fails again; pausing stops
			// the restart from resetting it and tells the parent once, through the onPause hooks.
			if (errorState && errorState.status !== 'paused' && !isRetryableLLMError(llmResponse.error) && rejected >= Agent.MAX_CONSECUTIVE_REJECTED_TURNS) {
				if (unconsumed !== undefined) this.logger.error(unconsumed.message, unconsumed, { agentId: this.id, plugin: unconsumed.plugin })
				await this.emitPause('limit', `The provider rejected this turn ${rejected} times in a row and the agent will not retry it on its own. Last error: ${llmResponse.error.message}`, inferenceFailure)
				return
			}
			if (unconsumed !== undefined) {
				await this.pauseOnPluginFailure(unconsumed)
				return
			}
			// Notify plugins (e.g. mailbox sends error message to parent). For retryable
			// errors, notify only on the first failure of an episode — the preserved
			// token means each error-resume cycle re-fails here, and one parent
			// notification per cycle would flood the parent during a provider outage.
			if (errorState && !repeatsRetryableFailure) {
				await this.executeOnError(errorState, llmResponse.error.message, inferenceFailure)
			} else if (errorState?.status === 'errored') {
				await this.executeOnRetryFailed(errorState)
			}
			return
		}

		// Consumption of dequeue tokens is deferred to the commit points below — after
		// the afterInference retry decision is final. Consuming here would strand the
		// message if a hook requests a retry (the recursion could no longer re-collect it).

		// 4c. Sanitize response to prevent hallucination
		const sanitized = sanitizeLLMResponse(llmResponse.value.content)

		if (sanitized.wasTruncated) {
			this.logger.warn('LLM response was truncated (potential hallucination)', {
				agentId: this.id,
				sessionId: this.store.sessionId,
			})
		}

		// Build response object
		let response: LLMResponse = {
			content: sanitized.content,
			toolCalls: llmResponse.value.toolCalls.map((tc) => ({
				id: tc.id,
				name: tc.name,
				input: tc.input,
			})),
		}

		// 4c. afterInference handler - can modify response, request retry, or pause
		// Re-read state: inference events have been processed since last read
		const postInferenceState = this.state
		if (postInferenceState) {
			agentState = postInferenceState
		}
		const dequeuedSourcePlugins = pluginDequeued.map((dequeued) => dequeued.plugin.name)
		const afterResult = await this.executeAfterInference(agentState, response, dequeuedSourcePlugins)
		if (afterResult !== null) {
			if (afterResult.action === 'pause') {
				// Commit the turn before pausing so pendingMessages move to conversationHistory.
				await this.emitInferenceCompleted(response, llmCallId, llmResponse.value.metrics, llmResponse.value.reasoningDetails, llmResponse.value.thinkingBlocks)
				try {
					await this.consumeDequeuedTokens(pluginDequeued)
				} catch (error) {
					// The agent stops visibly anyway, and the pause the hook asked for must not become one that input lifts.
					this.logger.error('Input of a turn that ends in a pause was not consumed', error instanceof Error ? error : undefined, { agentId: this.id })
				}
				await this.emitPause('handler', afterResult.reason, undefined, this.isEntryAgent() ? afterResult.resumeOnInput : undefined)
				return
			}
			if (afterResult.action === 'retry') {
				if (retryCount >= Agent.MAX_INFERENCE_RETRIES) {
					this.logger.warn('afterInference retry limit reached, continuing with current response', {
						agentId: this.id,
						retryCount,
					})
				} else {
					// Roll back the staged turn (clears pendingMessages appended by
					// inference_started) so the retry's inference_started doesn't
					// double-append. Tokens are still unconsumed, so the recursion
					// re-collects the same messages — nothing is lost or duplicated.
					await this.store.emitBatch([
						this.auxiliaryUsage(llmResponse.value.metrics, llmCallId),
						withSessionId(this.store.sessionId, llmEvents.create('inference_retried', { agentId: this.id })),
					])
					// Retry inference — the turn never committed, so it keeps its number.
					const freshState = this.state
					if (!freshState || freshState.status === 'paused') return
					await this.runInference(freshState, retryCount + 1)
					return
				}
			} else if (afterResult.action === 'modify') {
				response = afterResult.response
			}
		}

		// 4d. Inference completed
		// Tool calls will be executed in the next continue() cycle
		// Reasoning travels beside `response`, not inside it: an afterInference handler may
		// rewrite the text, but the blocks stay the model's own and go back untouched.
		await this.emitInferenceCompleted(response, llmCallId, llmResponse.value.metrics, llmResponse.value.reasoningDetails, llmResponse.value.thinkingBlocks)

		// Consume dequeue tokens after the commit: a crash in the gap re-delivers the
		// message on restart (at-least-once) instead of dropping it (consume-first
		// would lose the message — session_restarted wipes the staged pendingMessages).
		await this.consumeDequeuedTokens(pluginDequeued)
	}

	/**
	 * The logged response of a call a restart interrupted, when the turn about to start
	 * answers the same input. A message that arrived since would otherwise be committed
	 * as answered by a response that never saw it.
	 */
	private async readInterruptedResponse(interrupted: InferenceCallRef, inputKey: string): Promise<InferenceResponse | null> {
		if (this.llmLogger === undefined || interrupted.inputKey !== inputKey) return null
		const response = await this.llmLogger.getLoggedResponse(this.store.sessionId, interrupted.llmCallId)
		if (response !== null) {
			this.logger.info('Committing the logged response of an interrupted inference', {
				agentId: this.id,
				llmCallId: interrupted.llmCallId,
			})
		}
		return response
	}

	/** Whether all the agent just did was to write to someone, ask, or start other work: whoever it was is up next. */
	private hasHandedOver(toolResults: PendingToolResult[]): boolean {
		const handover = new Set([
			'tell_user', 'ask_user', 'send_message', 'resume_agent', 'worker_resume',
			...this.config.spawnableAgents.map((name) => `start_${name}`),
		])
		return toolResults.length > 0
			&& toolResults.every((result) => !result.isError && (handover.has(result.toolName) || /^worker_.+_start$/.test(result.toolName)))
	}

	/** Usage of a call whose answer never reaches the conversation: it was billed, so stats and budgets must see it. */
	private auxiliaryUsage(metrics: LLMMetrics, llmCallId?: LLMCallId): DomainEvent {
		return withSessionId(this.store.sessionId, llmEvents.create('auxiliary_inference_completed', { agentId: this.id, metrics, llmCallId }))
	}

	/**
	 * Moves a turn whose answer cannot be used into the history, so nothing of it is sent again as pending. After a
	 * refusal only the tool results stay, which their calls need, as notes. A splice, because older versions replay it too.
	 */
	private closeUnansweredTurn(state: AgentState, errorType: LLMErrorType): DomainEvent {
		const insert = errorType === 'empty_response'
			? state.pendingMessages
			: state.pendingMessages.flatMap((message) => message.role === 'tool' ? [{ ...message, content: omittedRejectedContent(errorType) }] : [])
		return withSessionId(
			this.store.sessionId,
			agentEvents.create('agent_conversation_spliced', { agentId: this.id, start: state.conversationHistory.length, deleteCount: 0, insert }),
		)
	}

	/**
	 * Takes the input of a closed turn out of its queues, so the agent does not repeat it on its
	 * own. Runs after the failure is stored: a crash in between delivers the input again instead of losing it unreported.
	 */
	private async releaseUnansweredInput(
		pluginDequeued: Array<{ plugin: ConfiguredPlugin; messages: LLMMessage[]; token: unknown }>,
		error: LLMError,
	): Promise<void> {
		const note = `The turn had no answer: ${error.message}`
		if (error.type === 'empty_response') {
			await this.consumeDequeuedTokens(pluginDequeued, { note })
			return
		}
		// What was refused may be an attachment: it is left out, and the next message carries a note about it.
		await this.markDequeuedRejected(pluginDequeued, error)
		await this.consumeDequeuedTokens(pluginDequeued.filter((dequeued) => dequeued.plugin.dequeue?.markRejected === undefined), { note })
	}

	/**
	 * Emit inference_completed event.
	 */
	private async emitInferenceCompleted(
		response: LLMResponse,
		llmCallId: LLMCallId | undefined,
		metrics?: {
			promptTokens: number
			completionTokens: number
			totalTokens: number
			latencyMs: number
			model: string
			provider?: string
			cost?: number
			cachedTokens?: number
			cacheWriteTokens?: number
		},
		reasoningDetails?: ReasoningDetails,
		thinkingBlocks?: ThinkingBlocks,
	): Promise<void> {
		await this.store.emit(withSessionId(
			this.store.sessionId,
			llmEvents.create('inference_completed', {
				agentId: this.id,
				consumedMessageIds: [],
				response: {
					content: response.content,
					toolCalls: response.toolCalls.map((tc) => ({
						id: ToolCallId(tc.id),
						name: tc.name,
						input: tc.input,
					})),
					reasoningDetails,
					thinkingBlocks,
				},
				metrics: metrics ?? {
					promptTokens: 0,
					completionTokens: 0,
					totalTokens: 0,
					latencyMs: 0,
					model: 'handler-skip',
				},
				llmCallId,
			}),
		))
	}

	// ============================================================================
	// Private methods - Scheduling
	// ============================================================================

	/**
	 * Cancel any scheduled processing.
	 */
	private cancelSchedule(): void {
		if (this.debounceCheckTimer) {
			clearTimeout(this.debounceCheckTimer)
			this.debounceCheckTimer = undefined
		}
		this.cancelWake('debounce')
		this.scheduled = false
		this.pendingReschedule = false
		this.releaseScheduledLease?.()
		this.releaseScheduledLease = undefined
	}

	/** The host scheduler, or null once the runtime is gone — a disposed session builds no context. */
	private tryGetScheduler(): Scheduler | null {
		if (this.scheduler) return this.scheduler
		try {
			this.scheduler = this.getSessionContext().platform.scheduler
			return this.scheduler
		} catch {
			return null
		}
	}

	/**
	 * Whether `continue()` would act on its own: run its start, pending tools, an inference or an error retry.
	 * Also when a plugin fails to tell: the caller then holds the agent, and its next step meets the failure.
	 */
	hasWorkToResume(): boolean {
		const state = this.state
		if (!state) return false
		let decision: ReturnType<Agent['decide']>
		try {
			decision = this.decide(state)
		} catch (error) {
			if (!(error instanceof PluginHookError)) throw error
			this.logger.error(error.message, error, { agentId: this.id, plugin: error.plugin })
			return true
		}
		return decision === 'on_start' || decision === 'tool_exec' || decision === 'infer' || decision === 'resume_from_error'
	}

	stopLocalScheduling(): void {
		this.locallyStopped = true
		if (this.debounceCheckTimer) clearTimeout(this.debounceCheckTimer)
		this.debounceCheckTimer = undefined
		this.scheduled = false
		this.pendingReschedule = false
		this.dropScheduledLease()
	}

	revoke(): void {
		this.stopLocalScheduling()
		this.abortController.abort()
	}

	async waitForScheduler(): Promise<void> {
		await this.schedulerTail
		const failures = this.schedulerFailure.splice(0)
		if (failures.length) throw new AggregateError(failures, 'Agent scheduler operations failed')
	}

	private enqueueScheduler(operation: (scheduler: Scheduler) => Promise<void>): void {
		if (this.locallyStopped) return
		const scheduler = this.tryGetScheduler()
		if (!scheduler) return
		const pending = operation(scheduler).catch((error: unknown) => {
			this.schedulerFailure.push(error)
			this.logger.error('Agent scheduler operation failed', error instanceof Error ? error : new Error(String(error)))
		})
		this.schedulerTail = Promise.all([this.schedulerTail, pending]).then(() => {})
	}

	/**
	 * Arm a wake without awaiting the host: scheduleProcessing() and shutdown() are
	 * synchronous, while a host may persist the wake asynchronously.
	 */
	private armWake(kind: AgentWakeKind, delayMs: number): void {
		this.enqueueScheduler((scheduler) => scheduler.wake(agentWakeKey(this.store.sessionId, this.id, kind), delayMs))
	}

	private cancelWake(kind: AgentWakeKind): void {
		this.enqueueScheduler((scheduler) => scheduler.cancel(agentWakeKey(this.store.sessionId, this.id, kind)))
	}

	/**
	 * Execute a single tool call.
	 */
	private async executeToolCall(toolCall: ToolCall): Promise<void> {
		const agentState = this.state
		if (!agentState) return

		// beforeToolCall handler - can block, replace, or pause the tool call
		let effectiveToolCall = toolCall
		const beforeResult = await this.executeBeforeToolCall(agentState, toolCall)
		if (beforeResult !== null) {
			if (beforeResult.action === 'pause') {
				return
			}
			if (beforeResult.action === 'block' || beforeResult.action === 'fail') {
				// The model reads this error, so a failed guard's own error goes only to the log.
				const error = beforeResult.action === 'block'
					? `Tool blocked by handler: ${beforeResult.reason}`
					: 'Tool not run: the check that must allow it failed with an internal error. Try again later or go on without it.'
				await this.store.emit(withSessionId(
					this.store.sessionId,
					toolEvents.create('tool_started', {
						agentId: this.id,
						toolCallId: toolCall.id,
						toolName: toolCall.name,
						input: toInputRecord(toolCall.input),
					}),
				))
				await this.store.emit(withSessionId(
					this.store.sessionId,
					toolEvents.create('tool_failed', {
						agentId: this.id,
						toolCallId: toolCall.id,
						error,
					}),
				))
				return
			} else if (beforeResult.action === 'replace') {
				// The id pairs the result with the LLM's tool_use, so a hook may swap
				// name and input but never identity.
				effectiveToolCall = {
					id: toolCall.id,
					name: beforeResult.toolCall.name,
					input: beforeResult.toolCall.input,
				}
			}
		}

		// Start event
		await this.store.emit(withSessionId(
			this.store.sessionId,
			toolEvents.create('tool_started', {
				agentId: this.id,
				toolCallId: effectiveToolCall.id,
				toolName: effectiveToolCall.name,
				input: toInputRecord(effectiveToolCall.input),
			}),
		))

		const tool = this.tools.get(effectiveToolCall.name)
		if (!tool) {
			await this.store.emit(withSessionId(
				this.store.sessionId,
				toolEvents.create('tool_failed', {
					agentId: this.id,
					toolCallId: effectiveToolCall.id,
					error: `Unknown tool: ${effectiveToolCall.name}`,
				}),
			))
			return
		}

		const context: ToolContext = {
			...this.buildAgentContext(agentState),
			logger: this.logger.child({ toolName: toolCall.name }),
			toolCallId: effectiveToolCall.id,
		}

		const result = await this.toolExecutor.execute(tool, effectiveToolCall.input, context)

		// Build initial tool result with ToolResultContent; its documents and images go to the session store before any event records it
		let toolResult: { isError: boolean; content: ToolResultContent } = result.ok
			? { isError: false, content: await storeInlineData(result.value, this.stepFileStore()) }
			: { isError: true, content: result.error.message }

		// afterToolCall handler - can modify result or pause.
		// On 'pause' the agent_paused event was already emitted by the hook dispatch;
		// still fall through to emit the result event below — the tool's side effects
		// already ran, so the committed tool_use must get its tool_result (otherwise
		// the call would re-execute on resume and the history would carry an unpaired
		// tool_use). The tool_completed/tool_failed reducers preserve the paused
		// status, and the tool_exec loop stops before the next tool.
		const currentAgentState = this.state
		if (currentAgentState) {
			const afterResult = await this.executeAfterToolCall(currentAgentState, effectiveToolCall, toolResult)
			if (afterResult !== null && afterResult.action === 'modify') {
				toolResult = afterResult.result
			}
		}

		// Result event
		if (!toolResult.isError) {
			await this.store.emit(withSessionId(
				this.store.sessionId,
				toolEvents.create('tool_completed', {
					agentId: this.id,
					toolCallId: effectiveToolCall.id,
					result: toolResult.content,
				}),
			))
		} else {
			// Convert content to string for tool_failed error field
			const errorMessage = typeof toolResult.content === 'string'
				? toolResult.content
				: JSON.stringify(toolResult.content)
			await this.store.emit(withSessionId(
				this.store.sessionId,
				toolEvents.create('tool_failed', {
					agentId: this.id,
					toolCallId: effectiveToolCall.id,
					error: errorMessage,
				}),
			))
		}
	}

	// ============================================================================
	// Handler execution methods
	// ============================================================================

	/** A session that is shutting down may have closed what a plugin's code needs: the next load tries again. */
	private isLeaving(): boolean {
		return this.stepOperation?.activity.getSnapshot().state !== 'ready' || this.abortController.signal.aborted || this.store.isClosed()
	}

	private isEntryAgent(): boolean {
		return getEntryAgentId(this.store.getState()) === this.id
	}

	private isPaused(): boolean {
		return this.state?.status === 'paused'
	}

	/**
	 * Emit agent_paused, then run onPause plugin hooks. An agent paused meanwhile keeps its first pause:
	 * a second one would replace the reason and tell the parent twice.
	 */
	private async emitPause(reason: 'handler' | 'limit', message?: string, inferenceFailure?: InferenceFailure, resumeOnInput?: true): Promise<void> {
		const paused = await this.store.emitBatchIf([withSessionId(
			this.store.sessionId,
			agentEvents.create('agent_paused', {
				agentId: this.id,
				reason,
				message,
				inferenceFailure,
				resumeOnInput,
			}),
		)], () => !this.isPaused())
		if (!paused) return
		await this.executeOnPause(message)
	}

	/**
	 * Unlike a lifecycle hook, these cannot be skipped: a failing dequeue leaves its input queued and the agent would ask
	 * for it again without end, and without a plugin's tools, status or prompt the model would act on half of its setup.
	 * The pause keeps the tool results and the input not consumed before; the user's next message tries again.
	 */
	private async pauseOnPluginFailure(failure: PluginHookError): Promise<void> {
		this.logger.error(failure.message, failure, { agentId: this.id, plugin: failure.plugin })
		if (this.state?.pendingMessages.length) {
			// The turn never committed and a resume stages it again. By the messages, as a pause may have replaced the status.
			await this.store.emit(withSessionId(this.store.sessionId, llmEvents.create('inference_retried', { agentId: this.id })))
		}
		await this.emitPause('handler', failure.message, undefined, this.isEntryAgent() ? true : undefined)
	}

	/**
	 * Run onPause plugin hooks. Called from Session.pauseAgent (manual pause) —
	 * handler-triggered pauses go through emitPause which calls this itself.
	 */
	async notifyPaused(message?: string, activity: SessionRuntimeActivity = this.getSessionContext().runtimeActivity): Promise<void> {
		const operation = activity.tryOperation(`agent:${this.id}:pause-hook`)
		if (!operation) throw new SessionRuntimeUnavailableError(this.store.sessionId, activity.getSnapshot().state)
		try {
			await this.executeOnPause(message, operation.activity)
		} finally { operation.release() }
	}

	/**
	 * Build base AgentContext for handler/hook calls.
	 */
	/** The session store scoped to the running step, so a revoked runtime cannot write behind its replacement. */
	private stepFileStore(): FileStore {
		return new RuntimeFileStore(this.fileStore, this.getSessionContext(this.stepOperation?.activity).runtimeActivity)
	}

	private buildAgentContext(agentState: AgentState, activity: SessionRuntimeActivity | undefined = this.stepOperation?.activity): AgentContext {
		const sessionContext = this.getSessionContext(activity)
		return {
			// SessionContext fields are rebuilt for up-to-date state.
			sessionId: sessionContext.sessionId,
			sessionState: this.store.getState(),
			getSessionState: sessionContext.getSessionState,
			sessionInput: sessionContext.sessionInput,
			environment: sessionContext.environment,
			llm: sessionContext.llm,
			files: sessionContext.files,
			eventStore: sessionContext.eventStore,
			llmLogger: sessionContext.llmLogger,
			platform: sessionContext.platform,
			logger: this.logger,
			runtimeActivity: sessionContext.runtimeActivity,
			reserveSequence: sessionContext.reserveSequence,
			reserveMailboxMessageSequence: sessionContext.reserveMailboxMessageSequence,
			emitEvent: sessionContext.emitEvent,
			emitEvents: sessionContext.emitEvents,
			notify: sessionContext.notify,
			// AgentContext fields
			agentId: this.id,
			agentState,
			agentConfig: this.config,
			input: agentState.typedInput,
			parentId: agentState.parentId,
			runAuxiliaryInference: (extraMessages) => this.runScopedAuxiliaryInference(extraMessages, sessionContext.runtimeActivity),
		}
	}

	/**
	 * Build PluginHookContext for a specific plugin.
	 * Adds pluginConfig, pluginAgentConfig, pluginContext, pluginState, self.
	 */
	private buildPluginHookContext(plugin: ConfiguredPlugin, agentContext: AgentContext): BasePluginHookContext {
		const pluginState = plugin.slice
			? plugin.slice.select(this.store.getState())
			: undefined

		const self: Record<string, (input: unknown) => Promise<unknown>> = {}
		for (const [methodName] of Object.entries(plugin.methods)) {
			self[methodName] = async (input: unknown) => {
				if (!this.pluginMethodCaller) {
					throw new Error('pluginMethodCaller not available')
				}
				return this.pluginMethodCaller(plugin.name, methodName, input, agentContext.runtimeActivity)
			}
		}

		const sendNotification = this.sendNotification
		const pluginName = plugin.name

		const caller = this.pluginMethodCaller
		const deps = caller
			? buildPluginDeps(plugin.dependencyNames, this.plugins, (name, method, input) => caller(name, method, input, agentContext.runtimeActivity))
			: {}

		const schedule = this.scheduleCallback ?? (() => {})

		return {
			...agentContext,
			pluginConfig: undefined, // injected by plugin builder wrapper
			pluginAgentConfig: this.config.plugins?.find(c => c.pluginName === plugin.name)?.config,
			pluginContext: this.pluginContexts.get(plugin.name),
			pluginState,
			self,
			schedule,
			notify: (type: string, payload: unknown, continuation: SessionRuntimeActivity = agentContext.runtimeActivity) => {
				try {
					this.getSessionContext(continuation)
				} catch (error) {
					if (error instanceof SessionRuntimeUnavailableError) return
					throw error
				}
				sendNotification?.({ pluginName, type, payload })
			},
			deps,
		}
	}

	/**
	 * Emit handler_completed event.
	 *
	 * Skipped when the handler produced no action (null result) — those events are
	 * pure noise (64%+ of a typical session log). onStart and onComplete are the
	 * exceptions: the reducer flips `onStartCalled` and `completionHandled` on their
	 * completion events, so we always emit them even with a null result.
	 */
	private async emitHandlerCompleted(handlerName: HandlerName, result: HandlerResult): Promise<void> {
		if (result === null && handlerName !== 'onStart' && handlerName !== 'onComplete') return

		await this.store.emit(withSessionId(
			this.store.sessionId,
			agentEvents.create('handler_completed', {
				agentId: this.id,
				handlerName,
				result,
			}),
		))
	}

	/**
	 * Execute onStart handler - called once on first inference.
	 */
	private async executeOnStart(agentState: AgentState): Promise<OnStartResult> {
		this.logger.debug('Executing onStart handlers', { agentId: this.id })

		const agentContext = this.buildAgentContext(agentState)

		// Run all plugin handlers with per-plugin isolation
		// Note: Handlers emit preamble_added events directly via ctx.emitEvent()
		let pauseResult: OnStartResult = null

		for (const plugin of this.plugins) {
			if (!plugin.agentHooks?.onStart) continue
			try {
				const ctx = this.buildPluginHookContext(plugin, agentContext)
				const result = await plugin.agentHooks.onStart(ctx)

				if (result !== null && result.action === 'pause') {
					// Record first pause, but continue running other handlers
					if (pauseResult === null) {
						pauseResult = result
					}
				}
			} catch (error) {
				this.logger.error(`Plugin '${plugin.name}' onStart hook failed`, error instanceof Error ? error : undefined, {
					agentId: this.id,
					plugin: plugin.name,
				})
			}
		}

		await this.emitHandlerCompleted('onStart', pauseResult)

		if (pauseResult !== null) {
			await this.emitPause('handler', pauseResult.reason)
		}

		return pauseResult
	}

	/**
	 * Execute beforeInference handler.
	 */
	private async executeBeforeInference(
		agentState: AgentState,
	): Promise<BeforeInferenceResult> {
		this.logger.debug('Executing beforeInference handlers', {
			agentId: this.id,
			turnNumber: this.turnNumber,
		})

		const agentContext = this.buildAgentContext(agentState)

		// Run plugin handlers with per-plugin isolation - first skip/pause wins
		for (const plugin of this.plugins) {
			// Paused by an earlier hook or meanwhile: the turn ends here, so a resume runs all hooks again.
			if (this.isPaused()) return { action: 'pause' }
			if (!plugin.agentHooks?.beforeInference) continue
			let pause: Extract<BeforeInferenceResult, { action: 'pause' }> | undefined
			try {
				const ctx = {
					...this.buildPluginHookContext(plugin, agentContext),
					pendingMessages: getUnconsumedMessages(this.store.getState(), this.id),
					turnNumber: this.turnNumber,
				}
				const result = await plugin.agentHooks.beforeInference(ctx)
				if (result === null) {
					continue
				}
				if (result.action === 'pause') pause = result
				switch (result.action) {
					case 'skip':
						await this.emitHandlerCompleted('beforeInference', result)
						return result
					case 'pause':
						await this.emitHandlerCompleted('beforeInference', result)
						await this.emitPause('handler', result.reason)
						return result
					default:
						throw new Error(`Unhandled beforeInference action: ${(result as { action: string }).action}`)
				}
			} catch (error) {
				this.logger.error(`Plugin '${plugin.name}' beforeInference hook failed`, error instanceof Error ? error : undefined, {
					agentId: this.id,
					plugin: plugin.name,
				})
				if (pause) {
					// The hook decided and only the store refused a write: a budget guard's stop must not end in a model call.
					await this.emitPause('handler', pause.reason)
					return pause
				}
			}
		}

		await this.emitHandlerCompleted('beforeInference', null)
		return null
	}

	/**
	 * Execute afterInference handler.
	 */
	private async executeAfterInference(
		agentState: AgentState,
		response: LLMResponse,
		dequeuedSourcePlugins: readonly string[],
	): Promise<AfterInferenceResult> {
		this.logger.debug('Executing afterInference handlers', {
			agentId: this.id,
			turnNumber: this.turnNumber,
		})

		const agentContext = this.buildAgentContext(agentState)

		// Run plugin handlers with per-plugin isolation - first retry/modify/pause wins
		for (const plugin of this.plugins) {
			if (!plugin.agentHooks?.afterInference) continue
			try {
				const ctx = {
					...this.buildPluginHookContext(plugin, agentContext),
					response,
					turnNumber: this.turnNumber,
					dequeuedSourcePlugins,
				}
				const result = await plugin.agentHooks.afterInference(ctx)
				if (result === null) {
					continue
				}
				switch (result.action) {
					case 'retry':
						await this.emitHandlerCompleted('afterInference', result)
						return result
					case 'modify':
						await this.emitHandlerCompleted('afterInference', result)
						return result
					case 'pause':
						await this.emitHandlerCompleted('afterInference', result)
						// Don't emit agent_paused here — caller commits inference first,
						// then pauses (so conversationHistory includes the completed turn).
						return result
					default:
						throw new Error(`Unhandled afterInference action: ${(result as { action: string }).action}`)
				}
			} catch (error) {
				this.logger.error(`Plugin '${plugin.name}' afterInference hook failed`, error instanceof Error ? error : undefined, {
					agentId: this.id,
					plugin: plugin.name,
				})
			}
		}

		await this.emitHandlerCompleted('afterInference', null)
		return null
	}

	/**
	 * Execute beforeToolCall handler. Unlike the other lifecycle hooks it guards an action, so one that fails blocks the tool.
	 */
	private async executeBeforeToolCall(
		agentState: AgentState,
		toolCall: ToolCall,
	): Promise<BeforeToolCallResult | { action: 'fail' }> {
		this.logger.debug('Executing beforeToolCall handlers', {
			agentId: this.id,
			toolName: toolCall.name,
		})

		const agentContext = this.buildAgentContext(agentState)

		// First block/replace/pause wins
		for (const plugin of this.plugins) {
			if (!plugin.agentHooks?.beforeToolCall) continue
			try {
				const ctx = {
					...this.buildPluginHookContext(plugin, agentContext),
					toolCall: {
						id: toolCall.id,
						name: toolCall.name,
						input: toolCall.input,
					},
				}
				const result = await plugin.agentHooks.beforeToolCall(ctx)
				// An untyped plugin may return nothing, which is not a failed check.
				if (!result) {
					continue
				}
				switch (result.action) {
					case 'block':
						await this.emitHandlerCompleted('beforeToolCall', result)
						return result
					case 'replace':
						await this.emitHandlerCompleted('beforeToolCall', result)
						return {
							action: 'replace',
							toolCall: {
								id: result.toolCall.id,
								name: result.toolCall.name,
								input: result.toolCall.input,
							},
						}
					case 'pause':
						await this.emitHandlerCompleted('beforeToolCall', result)
						await this.emitPause('handler', result.reason)
						return result
					default:
						throw new Error(`Unhandled beforeToolCall action: ${(result as { action: string }).action}`)
				}
			} catch (error) {
				// The call stays pending, and the next load asks the guard again.
				if (this.isLeaving()) throw error
				this.logger.error(`Plugin '${plugin.name}' beforeToolCall hook failed, tool not run`, error instanceof Error ? error : new Error(describeThrown(error)), {
					agentId: this.id,
					plugin: plugin.name,
					toolName: toolCall.name,
				})
				return { action: 'fail' }
			}
		}

		await this.emitHandlerCompleted('beforeToolCall', null)
		return null
	}

	/**
	 * Execute afterToolCall handler.
	 */
	private async executeAfterToolCall(
		agentState: AgentState,
		toolCall: ToolCall,
		toolResult: { isError: boolean; content: ToolResultContent },
	): Promise<AfterToolCallResult> {
		this.logger.debug('Executing afterToolCall handlers', {
			agentId: this.id,
			toolName: toolCall.name,
		})

		const agentContext = this.buildAgentContext(agentState)

		// Run plugin handlers with per-plugin isolation - first modify/pause wins
		for (const plugin of this.plugins) {
			if (!plugin.agentHooks?.afterToolCall) continue
			try {
				const ctx = {
					...this.buildPluginHookContext(plugin, agentContext),
					toolCall: {
						id: toolCall.id,
						name: toolCall.name,
						input: toolCall.input,
					},
					result: toolResult,
				}
				const result = await plugin.agentHooks.afterToolCall(ctx)
				if (result === null) {
					continue
				}
				switch (result.action) {
					case 'modify': {
						const modified: AfterToolCallResult = {
							action: 'modify',
							result: { ...result.result, content: await storeInlineData(result.result.content, this.stepFileStore()) },
						}
						await this.emitHandlerCompleted('afterToolCall', modified)
						return modified
					}
					case 'pause':
						await this.emitHandlerCompleted('afterToolCall', result)
						await this.emitPause('handler', result.reason)
						return result
					default:
						throw new Error(`Unhandled afterToolCall action: ${(result as { action: string }).action}`)
				}
			} catch (error) {
				this.logger.error(`Plugin '${plugin.name}' afterToolCall hook failed`, error instanceof Error ? error : undefined, {
					agentId: this.id,
					plugin: plugin.name,
					toolName: toolCall.name,
				})
			}
		}

		await this.emitHandlerCompleted('afterToolCall', null)
		return null
	}

	/**
	 * Execute onComplete handler.
	 */
	private async executeOnComplete(agentState: AgentState): Promise<void> {
		this.logger.debug('Executing onComplete handlers', { agentId: this.id })

		const agentContext = this.buildAgentContext(agentState)

		// Run all plugin handlers with per-plugin isolation - first pause wins
		for (const plugin of this.plugins) {
			if (!plugin.agentHooks?.onComplete) continue
			try {
				const ctx = this.buildPluginHookContext(plugin, agentContext)
				const pluginResult = await plugin.agentHooks.onComplete(ctx)
				if (pluginResult === null) {
					continue
				}
				switch (pluginResult.action) {
					case 'pause':
						await this.emitHandlerCompleted('onComplete', pluginResult)
						await this.emitPause('handler', pluginResult.reason)
						return
					default:
						throw new Error(`Unhandled onComplete action: ${(pluginResult as { action: string }).action}`)
				}
			} catch (error) {
				this.logger.error(`Plugin '${plugin.name}' onComplete hook failed`, error instanceof Error ? error : undefined, {
					agentId: this.id,
					plugin: plugin.name,
				})
			}
		}

		await this.emitHandlerCompleted('onComplete', null)
	}

	/**
	 * Execute onError handler.
	 */
	private async executeOnError(agentState: AgentState, error: string, inferenceFailure: InferenceFailure): Promise<void> {
		this.logger.debug('Executing onError handlers', { agentId: this.id })

		const agentContext = this.buildAgentContext(agentState)

		// Run all plugin handlers with per-plugin isolation - first pause wins
		for (const plugin of this.plugins) {
			if (!plugin.agentHooks?.onError) continue
			try {
				const ctx = this.buildPluginHookContext(plugin, agentContext)
				const pluginResult = await plugin.agentHooks.onError({ ...ctx, error, inferenceFailure })
				if (pluginResult === null) {
					continue
				}
				switch (pluginResult.action) {
					case 'pause':
						await this.emitHandlerCompleted('onError', pluginResult)
						await this.emitPause('handler', pluginResult.reason, inferenceFailure)
						return
					default:
						throw new Error(`Unhandled onError action: ${(pluginResult as { action: string }).action}`)
				}
			} catch (error) {
				this.logger.error(`Plugin '${plugin.name}' onError hook failed`, error instanceof Error ? error : undefined, {
					agentId: this.id,
					plugin: plugin.name,
				})
			}
		}

		await this.emitHandlerCompleted('onError', null)
	}

	/** Execute onRetryFailed handler. Live only: the event log has the failure, and a hook event per retry would flood it. */
	private async executeOnRetryFailed(agentState: AgentState): Promise<void> {
		const agentContext = this.buildAgentContext(agentState)
		for (const plugin of this.plugins) {
			if (!plugin.agentHooks?.onRetryFailed) continue
			try {
				await plugin.agentHooks.onRetryFailed(this.buildPluginHookContext(plugin, agentContext))
			} catch (error) {
				this.logger.error(`Plugin '${plugin.name}' onRetryFailed hook failed`, error instanceof Error ? error : undefined, {
					agentId: this.id,
					plugin: plugin.name,
				})
			}
		}
	}

	/**
	 * Execute onPause handler — fires after agent_paused is emitted (handler-triggered
	 * or manual via Session.pauseAgent). Plugins can react to pause; return value is
	 * null-only (no actions), since the agent is already paused.
	 */
	private async executeOnPause(reason?: string, activity?: SessionRuntimeActivity): Promise<void> {
		this.logger.debug('Executing onPause handlers', { agentId: this.id })

		const agentState = this.state
		if (!agentState) return

		const agentContext = this.buildAgentContext(agentState, activity)

		for (const plugin of this.plugins) {
			if (!plugin.agentHooks?.onPause) continue
			try {
				const ctx = this.buildPluginHookContext(plugin, agentContext)
				await plugin.agentHooks.onPause({ ...ctx, reason })
			} catch (error) {
				this.logger.error(`Plugin '${plugin.name}' onPause hook failed`, error instanceof Error ? error : undefined, {
					agentId: this.id,
					plugin: plugin.name,
				})
			}
		}

		await this.emitHandlerCompleted('onPause', null)
	}

	// ============================================================================
	// Message building
	// ============================================================================

	/**
	 * Build pending messages from tool results.
	 * Mailbox messages are handled by the mailbox plugin's dequeue mechanism.
	 */
	private buildPendingMessages(agentState: AgentState): LLMMessage[] {
		const pending: LLMMessage[] = []

		for (const ptr of agentState.pendingToolResults) {
			pending.push({
				role: 'tool',
				toolCallId: ptr.toolCallId,
				toolName: ptr.toolName,
				content: ptr.content,
				isError: ptr.isError,
				timestamp: ptr.timestamp,
			})
		}

		return pending
	}

	/**
	 * Build LLM messages from agent state and pending messages.
	 * Order: [preamble, conversation history, pending messages]
	 * - Preamble is never compacted (includes skills injected by plugin)
	 * - Conversation history may be compacted
	 * - Pending messages are ephemeral (for current turn)
	 */
	private buildLLMMessages(
		agentState: AgentState,
		pendingMessages: LLMMessage[],
	): LLMMessage[] {
		const messages: LLMMessage[] = []

		// 1. Preamble (ALWAYS prepended, NEVER compacted — includes skills from plugin)
		messages.push(...agentState.preamble)

		// 2. Conversation history (may be compacted)
		messages.push(...agentState.conversationHistory)

		// 3. Pending messages
		messages.push(...pendingMessages)

		return messages
	}

	// ============================================================================
	// Plugin system helpers
	// ============================================================================

	/**
	 * Build merged tools map from config (preset-level) and plugin tools.
	 * Plugin tools override config tools with the same name.
	 */
	private buildToolsMap(): Map<string, ToolDefinition> {
		const tools = new Map<string, ToolDefinition>()
		/** Track which source registered each tool name for collision detection */
		const toolSources = new Map<string, string>()

		// 1. Static tools from config (preset-level)
		for (const tool of this.config.tools ?? []) {
			tools.set(tool.name, tool)
			toolSources.set(tool.name, 'config')
		}

		// 2. Plugin tools (override static)
		const agentState = this.state
		if (agentState) {
			const agentContext = this.buildAgentContext(agentState)
			for (const plugin of this.plugins) {
				const { getTools } = plugin
				if (!getTools) continue
				const ctx = this.buildPluginHookContext(plugin, agentContext)
				for (const tool of runPluginHook(plugin, 'tools', () => getTools(ctx))) {
					const existing = toolSources.get(tool.name)
					if (existing) {
						this.logger.warn(`Tool name collision: '${tool.name}' from plugin '${plugin.name}' overrides '${existing}'`, {
							agentId: this.id,
							toolName: tool.name,
						})
					}
					tools.set(tool.name, tool)
					toolSources.set(tool.name, `plugin:${plugin.name}`)
				}
			}
		}

		return tools
	}

	/**
	 * Build composed system prompt from base briefing, plugin sections, environment, and preset prompt.
	 */
	private buildSystemPrompt(): string {
		const sections: string[] = []

		// 1. Framework base briefing (always first)
		sections.push(AGENT_BASE_BRIEFING)

		// 2. Plugin system prompt sections
		const agentState = this.state
		if (agentState) {
			const agentContext = this.buildAgentContext(agentState)
			for (const plugin of this.plugins) {
				const { getSystemPrompt } = plugin
				if (!getSystemPrompt) continue
				const ctx = this.buildPluginHookContext(plugin, agentContext)
				const section = runPluginHook(plugin, 'systemPrompt', () => getSystemPrompt(ctx))
				if (section) sections.push(section)
			}
		}

		// 3. Environment section
		const roots = this.fileStore.getRoots()
		sections.push(buildEnvironmentSection({
			sessionPath: roots.session,
			workspacePath: roots.workspace,
		}))

		// 4. Custom prompt from preset (last)
		if (this.config.systemPrompt) {
			let customPrompt = this.config.systemPrompt
			customPrompt = customPrompt.replaceAll('{{sessionDir}}', roots.session)
			if (roots.workspace) {
				customPrompt = customPrompt.replaceAll('{{workspaceDir}}', roots.workspace)
			}
			sections.push(customPrompt)
		}

		return sections.filter(Boolean).join('\n\n').trim()
	}

	/**
	 * Get combined status from all plugins.
	 */
	private getPluginStatus(): string | null {
		const agentState = this.state
		if (!agentState) return null

		const agentContext = this.buildAgentContext(agentState)
		const parts: string[] = []

		for (const plugin of this.plugins) {
			const { getStatus } = plugin
			if (!getStatus) continue
			const ctx = this.buildPluginHookContext(plugin, agentContext)
			const status = runPluginHook(plugin, 'status', () => getStatus(ctx))
			if (status) parts.push(status)
		}

		return parts.length > 0 ? parts.join('\n\n') : null
	}

	// ============================================================================
	// Plugin dequeue helpers
	// ============================================================================

	/**
	 * Check if any plugin has pending messages for this agent.
	 */
	private hasPluginPendingMessages(): boolean {
		const agentState = this.state
		if (!agentState) return false

		const agentContext = this.buildAgentContext(agentState)
		for (const plugin of this.plugins) {
			const { dequeue } = plugin
			if (!dequeue) continue
			const ctx = this.buildPluginHookContext(plugin, agentContext)
			if (!runPluginHook(plugin, 'hasPendingMessages', () => dequeue.hasPendingMessages(ctx))) continue
			// A beforeDequeue gate may hold this source's messages — held messages
			// must not count as work, or the agent would wake with nothing to do.
			if (this.isDequeueHeld(plugin.name, agentContext)) continue
			return true
		}
		return false
	}

	/**
	 * Whether input waits besides `released`, which a closed turn takes out of the queues only after the failure is stored.
	 * A failing plugin does not keep the failure out of the log: the next step meets it and pauses.
	 */
	private hasInputAfterFailure(released: ReadonlyArray<{ plugin: ConfiguredPlugin; token: unknown }>): boolean {
		try {
			if (released.length === 0) return this.hasPluginPendingMessages()
			const releasedTokens = new Map(released.map(({ plugin, token }) => [plugin.name, JSON.stringify(token)]))
			return this.collectPluginMessages().some(({ plugin, token }) => releasedTokens.get(plugin.name) !== JSON.stringify(token))
		} catch (error) {
			if (!(error instanceof PluginHookError)) throw error
			return false
		}
	}

	/**
	 * Run all plugins' beforeDequeue gates for a source plugin's pending messages.
	 * Returns true if any gate holds them — held messages stay queued (not
	 * consumed) and are re-delivered on a later cycle.
	 */
	private isDequeueHeld(sourcePlugin: string, agentContext: AgentContext): boolean {
		for (const plugin of this.plugins) {
			const { beforeDequeue } = plugin
			if (!beforeDequeue) continue
			const ctx = { ...this.buildPluginHookContext(plugin, agentContext), sourcePlugin }
			if (runPluginHook(plugin, 'beforeDequeue', () => beforeDequeue(ctx))?.action === 'hold') return true
		}
		return false
	}

	/**
	 * Collect pending messages from all plugins that have dequeue hooks.
	 * Returns array of { plugin, messages, token } for each plugin with pending messages.
	 */
	private collectPluginMessages(): Array<{
		plugin: ConfiguredPlugin
		messages: LLMMessage[]
		token: unknown
	}> {
		const agentState = this.state
		if (!agentState) return []

		const agentContext = this.buildAgentContext(agentState)
		const collected: Array<{
			plugin: ConfiguredPlugin
			messages: LLMMessage[]
			token: unknown
		}> = []

		for (const plugin of this.plugins) {
			const { dequeue } = plugin
			if (!dequeue) continue
			// Skip sources held by a beforeDequeue gate — not collected means not
			// consumed, so the messages stay queued for a later cycle.
			if (this.isDequeueHeld(plugin.name, agentContext)) continue
			const ctx = this.buildPluginHookContext(plugin, agentContext)
			const result = runPluginHook(plugin, 'getPendingMessages', () => dequeue.getPendingMessages(ctx))
			if (result) {
				collected.push({
					plugin,
					messages: result.messages,
					token: result.token,
				})
			}
		}

		return collected
	}

	/**
	 * Hand a rejected turn's tokens to the sources that leave their input out instead of consuming it.
	 * Returns whether any of them carried input the provider may have rejected.
	 */
	private async markDequeuedRejected(
		pluginDequeued: Array<{ plugin: ConfiguredPlugin; messages: LLMMessage[]; token: unknown }>,
		error: LLMError,
	): Promise<boolean> {
		const currentAgentState = this.state
		if (!currentAgentState) return false
		const ctx = this.buildAgentContext(currentAgentState)
		let leftOut = false
		for (const dequeued of pluginDequeued) {
			const markRejected = dequeued.plugin.dequeue?.markRejected
			if (!markRejected) continue
			const pluginCtx = this.buildPluginHookContext(dequeued.plugin, ctx)
			if (await runAsyncPluginHook(dequeued.plugin, 'markRejected', () => markRejected(pluginCtx, dequeued.token, error.type), rejectionNote(error))) leftOut = true
		}
		return leftOut
	}

	/**
	 * Mark dequeued plugin tokens consumed. Called at turn commit (after
	 * inference_completed, so a crash in the gap re-delivers instead of losing
	 * the message) and to intentionally drop a doomed message on non-retryable
	 * failures. `stopAtFailure` is for a turn that will be sent again: the sources
	 * after one that fails keep their input for it. `note` joins the hook's error.
	 */
	private async consumeDequeuedTokens(
		pluginDequeued: Array<{ plugin: ConfiguredPlugin; messages: LLMMessage[]; token: unknown }>,
		{ note, stopAtFailure = false }: { note?: string; stopAtFailure?: boolean } = {},
	): Promise<void> {
		const currentAgentState = this.state
		if (!currentAgentState) return
		const ctx = this.buildAgentContext(currentAgentState)
		let failure: unknown
		for (const dequeued of pluginDequeued) {
			const dequeue = dequeued.plugin.dequeue
			if (!dequeue) continue
			const pluginCtx = this.buildPluginHookContext(dequeued.plugin, ctx)
			try {
				await runAsyncPluginHook(dequeued.plugin, 'markConsumed', () => dequeue.markConsumed(pluginCtx, dequeued.token), note)
			} catch (error) {
				if (stopAtFailure) throw error
				// The other sources' input is in the turn too, so it must not be delivered again.
				if (failure === undefined) failure = error
				else this.logger.error('Another source failed too', error instanceof Error ? error : undefined, { agentId: this.id })
			}
		}
		// Before the event: plugins take it as a sign that every source consumed its input.
		if (failure !== undefined) throw failure
		if (pluginDequeued.length > 0) {
			await this.store.emit(withSessionId(
				this.store.sessionId,
				agentEvents.create('agent_input_consumed', {
					agentId: this.id,
					sourcePlugins: pluginDequeued.map((dequeued) => dequeued.plugin.name),
				}),
			))
		}
	}
}

// ============================================================================
// Local helpers (inlined from @roj-ai/core)
// ============================================================================

/** A plugin's code that a step cannot go on without threw. */
class PluginHookError extends Error {
	constructor(readonly plugin: string, hook: string, cause: unknown, note?: string) {
		super(`Plugin '${plugin}' ${hook} hook failed: ${describeThrown(cause)}${note === undefined ? '' : `. ${note}`}`, { cause })
		this.name = 'PluginHookError'
	}
}

/** Later is dropped later: other plugins' input, then the mailbox with tasks and reports, then the user's text. */
const dropOrder = (plugin: ConfiguredPlugin): number => plugin.dequeue?.inputKind === 'userText' ? 2 : plugin.name === mailboxPlugin.name ? 1 : 0

const rejectionNote = (error: LLMError): string => `The provider had rejected the turn: ${error.message}`

function runPluginHook<T>(plugin: ConfiguredPlugin, hook: string, run: () => T): T {
	try {
		return run()
	} catch (error) {
		throw new PluginHookError(plugin.name, hook, error)
	}
}

async function runAsyncPluginHook<T>(plugin: ConfiguredPlugin, hook: string, run: () => Promise<T>, note?: string): Promise<T> {
	try {
		return await run()
	} catch (error) {
		throw new PluginHookError(plugin.name, hook, error, note)
	}
}

/** What a turn answers: the tool results it carries and each plugin's dequeue token. */
function inferenceInputKey(
	agentState: AgentState,
	pluginDequeued: ReadonlyArray<{ plugin: ConfiguredPlugin; token: unknown }>,
): string {
	return JSON.stringify({
		toolResults: agentState.pendingToolResults.map((result) => result.toolCallId),
		dequeued: pluginDequeued.map((dequeued) => [dequeued.plugin.name, dequeued.token]),
	})
}

function getUnconsumedMessages(sessionState: SessionState, agentId: AgentId) {
	return getAgentUnconsumedMailbox(selectMailboxState(sessionState), agentId)
}

/** Whether a `pending` agent's own state gives it a turn to run, whatever its plugins have queued. */
export function hasWork(agent: AgentState): boolean {
	// Has pending tool results - needs LLM to process
	if (agent.pendingToolResults.length > 0) return true

	return false
}

/**
 * Narrow tool call input from `unknown` to `Record<string, unknown>`.
 * Tool inputs are always validated objects from Zod schemas.
 */
function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function toInputRecord(input: unknown): Record<string, unknown> {
	if (isRecord(input)) {
		return input
	}
	return {}
}
