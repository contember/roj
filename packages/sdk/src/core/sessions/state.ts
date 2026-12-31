import z4 from 'zod/v4'
import { COMMUNICATOR_ROLE, ORCHESTRATOR_ROLE } from '~/core/agents/agent-roles.js'
import type { AgentId } from '~/core/agents/schema.js'
import { agentIdSchema } from '~/core/agents/schema.js'
import { agentEvents } from '~/core/agents/state.js'
import { contextEvents } from '~/core/context/state.js'
import { createEventsFactory } from '~/core/events/types'
import type { DomainEvent } from '~/core/events/types.js'
import { type InferenceFailure, isRetryableLLMErrorType, type LLMErrorType, modelIdSchema } from '~/core/llm/schema.js'
import { type InferenceFailedEvent, llmEvents } from '~/core/llm/state.js'
import { SessionId, sessionIdSchema } from '~/core/sessions/schema.js'
import type { PendingToolResult } from '~/core/tools/schema.js'
import type { ToolCallId } from '~/core/tools/schema.js'
import { toolEvents } from '~/core/tools/state.js'
import type { AgentState, AssistantLLMMessage, LLMMessage } from '../agents/state.js'
import { createTypedReducer } from './reducer.js'

// ============================================================================
// Session events
// ============================================================================

/**
 * Session lifecycle hook name.
 * These correspond to ConfiguredPlugin sessionHooks.
 */
export type SessionHandlerName = 'onSessionReady' | 'onSessionClose'

// ============================================================================
// Session overrides
// ============================================================================

/**
 * Per-agent settings layered over the preset definition.
 *
 * Deliberately an object rather than a bare model id: the same layering is where
 * `cacheTtl`, token caps or reasoning effort belong once they need to be
 * session-scoped, and adding a field here stays backwards compatible.
 */
export const agentOverridesSchema = z4.object({
	/** Replaces the model declared on the agent definition. */
	model: modelIdSchema.optional(),
})

export type AgentOverrides = z4.infer<typeof agentOverridesSchema>

/**
 * A patch against {@link SessionOverrides}. An absent key is left alone, `null`
 * clears it, and an object replaces that entry wholesale (it is not merged into
 * the previous value — the entry *is* the override).
 */
export const sessionOverridesPatchSchema = z4.object({
	defaults: agentOverridesSchema.nullable().optional(),
	agents: z4.record(z4.string(), agentOverridesSchema.nullable()).optional(),
})

export type SessionOverridesPatch = z4.infer<typeof sessionOverridesPatchSchema>

/**
 * Session-scoped configuration layered over the preset, patchable at any time.
 *
 * Two levels because they answer different questions. `defaults` is "run this
 * whole session on X"; `agents` is "…except this one". A preset that pins a
 * cheap model to specific sub-agents (redo's `fastModel`) would have that intent
 * flattened by `defaults` alone, so the per-definition level is what makes the
 * override surgical.
 */
export interface SessionOverrides {
	/** Applied to every agent that has no `agents` entry. */
	defaults?: AgentOverrides
	/** Keyed by definitionName, including ORCHESTRATOR_ROLE / COMMUNICATOR_ROLE. */
	agents: Map<string, AgentOverrides>
}

/**
 * Effective overrides for one agent definition: `agents` layered over `defaults`
 * field by field, so `defaults: { model }` plus a per-agent entry that only sets
 * some other field keeps the default model.
 */
export const resolveAgentOverrides = (
	state: SessionState,
	definitionName: string,
): AgentOverrides => ({
	...state.overrides.defaults,
	...state.overrides.agents.get(definitionName),
})

export const sessionEvents = createEventsFactory({
	events: {
		session_created: z4.object({
			presetId: z4.string(),
			workspaceDir: z4.string().optional(),
			forkedFrom: z4.object({
				sessionId: sessionIdSchema,
				eventIndex: z4.number(),
			}).optional(),
		}),
		session_closed: z4.looseObject({}),
		session_reopened: z4.looseObject({}),
		session_restarted: z4.object({
			resetAgentIds: z4.array(agentIdSchema),
			clearedToolAgentIds: z4.array(agentIdSchema),
		}),
		session_metadata_set: z4.object({
			key: z4.string(),
			value: z4.unknown().optional(),
		}),
		session_overrides_set: sessionOverridesPatchSchema,
		session_handler_started: z4.object({
			handlerName: z4.enum(['onSessionReady', 'onSessionClose']),
			pluginName: z4.string(),
		}),
		session_handler_completed: z4.object({
			handlerName: z4.enum(['onSessionReady', 'onSessionClose']),
			pluginName: z4.string(),
			durationMs: z4.number(),
			error: z4.string().optional(),
		}),
	},
})

export type SessionCreatedEvent = (typeof sessionEvents)['Events']['session_created']
export type SessionClosedEvent = (typeof sessionEvents)['Events']['session_closed']
export type SessionReopenedEvent = (typeof sessionEvents)['Events']['session_reopened']
export type SessionRestartedEvent = (typeof sessionEvents)['Events']['session_restarted']
export type SessionMetadataSetEvent = (typeof sessionEvents)['Events']['session_metadata_set']
export type SessionOverridesSetEvent = (typeof sessionEvents)['Events']['session_overrides_set']
export type SessionHandlerStartedEvent = (typeof sessionEvents)['Events']['session_handler_started']
export type SessionHandlerCompletedEvent = (typeof sessionEvents)['Events']['session_handler_completed']

// ============================================================================
// SessionState - POJO for persistence
// ============================================================================

/**
 * Core session state.
 *
 * Plugin-owned fields (todos, workers, services, skills, agentLimits, etc.)
 * are stored as dynamic keys managed by each plugin's state slice.
 * Use `selectPluginState()` from reducer.ts to access them.
 */
export interface SessionState {
	id: SessionId
	presetId: string
	status: 'active' | 'closed'
	agents: Map<AgentId, AgentState>
	createdAt: number
	closedAt?: number
	/** Counter for agent IDs per definition name */
	agentCounters: Map<string, number>
	/** Workspace directory path, if configured */
	workspaceDir?: string
	/** Generic key-value metadata store (tool sets use their own keys) */
	metadata: Map<string, unknown>
	/** Session-scoped settings layered over the preset. See {@link SessionOverrides}. */
	overrides: SessionOverrides
	/** If this session was forked from another session */
	forkedFrom?: { sessionId: SessionId; eventIndex: number }
}

// ============================================================================
// Create empty session state (used internally)
// ============================================================================

export const createSessionState = (
	id: SessionId,
	presetId: string,
	timestamp: number,
): SessionState => ({
	id,
	presetId,
	status: 'active',
	agents: new Map(),
	createdAt: timestamp,
	agentCounters: new Map(),
	metadata: new Map(),
	overrides: { agents: new Map() },
})

// ============================================================================
// Tool call conversion helper
// ============================================================================

interface ToolCall {
	id: ToolCallId
	name: string
	input: unknown
}

export const fromLLMToolCall = (tc: { id: string; name: string; input: unknown }): ToolCall => ({
	id: tc.id as ToolCallId,
	name: tc.name,
	input: tc.input,
})

export const fromLLMToolCalls = (llmToolCalls: Array<{ id: string; name: string; input: unknown }>): ToolCall[] => llmToolCalls.map(fromLLMToolCall)

// ============================================================================
// Core reducer - handles agent state, messages, session lifecycle
// ============================================================================

export const coreReducer = createTypedReducer(
	[sessionEvents, agentEvents, toolEvents, llmEvents, contextEvents],
	(state, event) => {
		switch (event.type) {
			case 'session_closed':
				return {
					...state,
					status: 'closed',
					closedAt: event.timestamp,
				}

			case 'session_reopened':
				return {
					...state,
					status: 'active',
					closedAt: undefined,
				}

			case 'agent_spawned': {
				// Increment agent counter for this definition name
				const newAgentCounters = new Map(state.agentCounters)
				const currentCount = newAgentCounters.get(event.definitionName) ?? 0
				newAgentCounters.set(event.definitionName, currentCount + 1)

				const newState = addAgent(
					{ ...state, agentCounters: newAgentCounters },
					{
						id: event.agentId,
						definitionName: event.definitionName,
						parentId: event.parentId,
						status: 'pending',
						conversationHistory: [],
						preamble: [],
						pendingToolCalls: [],
						pendingToolResults: [],
						pendingMessages: [],
						typedInput: event.typedInput,
					},
				)
				return newState
			}

			case 'agent_state_changed':
				return updateAgent(state, event.agentId, (agent) => ({
					...agent,
					status: event.toState,
				}))

			case 'inference_started':
				return updateAgent(state, event.agentId, (agent) => ({
					...agent,
					status: 'inferring',
					pendingMessages: [...agent.pendingMessages, ...event.messages],
					inferenceCall: event.llmCallId !== undefined && event.inputKey !== undefined
						? { llmCallId: event.llmCallId, inputKey: event.inputKey }
						: undefined,
					interruptedInference: undefined,
					completionHandled: undefined,
					historyRewritten: undefined,
				}))

			case 'inference_completed': {
				const toolCalls = fromLLMToolCalls(event.response.toolCalls)

				const assistantMessage: AssistantLLMMessage = {
					role: 'assistant',
					content: event.response.content ?? '',
					toolCalls: toolCalls.length > 0 ? toolCalls : undefined,
					reasoningDetails: event.response.reasoningDetails,
					thinkingBlocks: event.response.thinkingBlocks,
				}

				return updateAgent(state, event.agentId, (agent) => {
					const hasToolCalls = toolCalls.length > 0

					return {
						...agent,
						// Preserve a pause that landed during the in-flight inference — the pause
						// defers (tool calls stay pending until resume) instead of being clobbered.
						status: agent.status === 'paused' ? 'paused' : hasToolCalls ? 'tool_exec' : 'pending',
						conversationHistory: [...agent.conversationHistory, ...agent.pendingMessages, assistantMessage],
						pendingToolCalls: toolCalls,
						pendingMessages: [],
						pendingToolResults: [],
						lastInferenceMetrics: event.metrics,
						consecutiveInferenceFailures: 0,
						lastInferenceFailureAt: undefined,
						inferenceError: undefined,
						consecutiveRejectedTurns: undefined,
						turnNumber: (agent.turnNumber ?? 0) + 1,
						inferenceCall: undefined,
						// A turn a beforeInference skip committed has no inference_started to clear it.
						completionHandled: undefined,
						historyRewritten: undefined,
						// Only the staged turn may consume it; one committed without a call (a skip) must not leave it for the next.
						interruptedInference: undefined,
					}
				})
			}

			case 'auxiliary_inference_completed':
				return updateAgent(state, event.agentId, (agent) =>
					event.llmCallId !== undefined && agent.inferenceCall?.llmCallId === event.llmCallId
						? { ...agent, inferenceCall: { ...agent.inferenceCall, answerDropped: true } }
						: agent)

			case 'inference_failed':
				// Failure is a clean rollback: pendingMessages are dropped (not promoted to history)
				// and pendingToolResults / mailbox tokens stay intact so the next inference
				// rebuilds the same turn. Runtime must skip markConsumed on failure to preserve
				// mailbox tokens — see runInference().
				return updateAgent(state, event.agentId, (agent) => ({
					...agent,
					// A pause that landed during the call stays: a resume runs the turn again.
					status: agent.status === 'paused' ? 'paused' : 'errored',
					pendingMessages: [],
					inferenceCall: undefined,
					consecutiveInferenceFailures: (agent.consecutiveInferenceFailures ?? 0) + 1,
					lastInferenceFailureAt: event.timestamp,
					inferenceError: event.errorType !== undefined && repeatsInferenceError(agent, event.errorType) && agent.inferenceError !== undefined
						? { ...agent.inferenceError, willRetry: event.willRetry, superseded: undefined }
						: {
						message: event.error,
						failure: event.errorType !== undefined && event.model !== undefined
							? { errorType: event.errorType, model: event.model, providerError: event.providerError }
							: undefined,
						at: event.timestamp,
						willRetry: event.willRetry,
					},
					// A rejected message is consumed, so only a rejected tool-result turn comes back unchanged.
					consecutiveRejectedTurns: event.errorType !== undefined && !isRetryableLLMErrorType(event.errorType) && agent.pendingToolResults.length > 0
						? (agent.consecutiveRejectedTurns ?? 0) + 1
						: agent.consecutiveRejectedTurns,
				}))

			case 'inference_retried':
				// Plugin-requested retry: roll back the staged turn (like inference_failed)
				// so the retried inference_started doesn't double-append pendingMessages.
				// Dequeue tokens are still unconsumed (consumption happens at commit), so
				// the retry re-collects the same messages.
				return updateAgent(state, event.agentId, (agent) => ({
					...agent,
					status: agent.status === 'paused' ? 'paused' : 'pending',
					pendingMessages: [],
					inferenceCall: undefined,
				}))

			case 'tool_completed': {
				return updateAgent(state, event.agentId, (agent) => {
					const remaining = agent.pendingToolCalls.filter(
						(tc) => tc.id !== event.toolCallId,
					)
					const toolName = agent.executingToolCall?.toolName
						?? agent.pendingToolCalls.find((tc) => tc.id === event.toolCallId)?.name
						?? 'unknown'
					const pendingToolResult: PendingToolResult = {
						toolCallId: event.toolCallId,
						toolName,
						timestamp: event.timestamp,
						isError: false,
						content: event.result,
					}
					return {
						...agent,
						pendingToolCalls: remaining,
						pendingToolResults: [...agent.pendingToolResults, pendingToolResult],
						// Preserve a pause raised by a tool hook — recomputing the status here
						// would silently un-pause the agent mid-turn.
						status: agent.status === 'paused' ? 'paused' : remaining.length === 0 ? 'pending' : 'tool_exec',
						executingToolCall: undefined,
					}
				})
			}

			case 'tool_failed': {
				return updateAgent(state, event.agentId, (agent) => {
					const remaining = agent.pendingToolCalls.filter(
						(tc) => tc.id !== event.toolCallId,
					)
					const toolName = agent.executingToolCall?.toolName
						?? agent.pendingToolCalls.find((tc) => tc.id === event.toolCallId)?.name
						?? 'unknown'
					const pendingToolResult: PendingToolResult = {
						toolCallId: event.toolCallId,
						toolName,
						timestamp: event.timestamp,
						isError: true,
						content: event.error,
					}
					return {
						...agent,
						pendingToolCalls: remaining,
						pendingToolResults: [...agent.pendingToolResults, pendingToolResult],
						status: agent.status === 'paused' ? 'paused' : remaining.length === 0 ? 'pending' : 'tool_exec',
						executingToolCall: undefined,
					}
				})
			}

			case 'context_compacted':
				return updateAgent(state, event.agentId, (agent) => ({
					...agent,
					conversationHistory: event.newConversationHistory.map((m): LLMMessage => {
						switch (m.role) {
							case 'user':
								return {
									role: 'user',
									content: m.content,
									sourceMessageIds: m.sourceMessageIds ?? [],
									cacheControl: m.cacheControl,
								}
							case 'assistant':
								return {
									role: 'assistant',
									content: m.content,
									toolCalls: m.toolCalls,
									// Survives compaction: a retained turn keeps the reasoning the provider wants echoed back.
									reasoningDetails: m.reasoningDetails,
									thinkingBlocks: m.thinkingBlocks,
									cacheControl: m.cacheControl,
								}
							case 'tool':
								return {
									role: 'tool',
									content: m.content,
									toolCallId: m.toolCallId,
									toolName: m.toolName,
									isError: m.isError,
									timestamp: m.timestamp,
									cacheControl: m.cacheControl,
								}
							case 'system':
								return {
									role: 'system',
									content: m.content,
									cacheControl: m.cacheControl,
								}
						}
					}),
				}))

			case 'tool_started':
				return updateAgent(state, event.agentId, (agent) => ({
					...agent,
					executingToolCall: {
						toolCallId: event.toolCallId,
						toolName: event.toolName,
						startedAt: event.timestamp,
					},
				}))

			case 'session_restarted': {
				const newAgents = new Map(state.agents)

				for (const [agentId, agent] of state.agents) {
					let updated = agent
					let changed = false

					if (agent.status === 'inferring' || agent.status === 'errored') {
						updated = {
							...updated,
							status: 'pending' as const,
							pendingMessages: [],
							inferenceCall: undefined,
							// Its response may already be in the call log; the next inference looks there first.
							interruptedInference: agent.status === 'inferring' ? agent.inferenceCall : undefined,
							// Restart is an explicit external trigger — start a fresh error episode
							// so the outer error-resume backoff doesn't delay the first attempt.
							consecutiveInferenceFailures: 0,
							lastInferenceFailureAt: undefined,
						}
						changed = true
					} else if (agent.inferenceCall !== undefined) {
						// Paused (and maybe resumed) while its call was in flight: the call is gone, and the turn is restaged.
						updated = { ...updated, pendingMessages: [], inferenceCall: undefined, interruptedInference: agent.inferenceCall }
						changed = true
					}

					if (agent.executingToolCall !== undefined) {
						updated = { ...updated, executingToolCall: undefined }
						changed = true
					}

					if (changed) {
						newAgents.set(agentId, updated)
					}
				}

				return { ...state, agents: newAgents }
			}

			case 'agent_conversation_spliced':
				return updateAgent(state, event.agentId, (agent) => {
					const newHistory = [...agent.conversationHistory]
					newHistory.splice(event.start, event.deleteCount, ...(event.insert ?? []))
					return {
						...agent,
						conversationHistory: newHistory,
						pendingToolCalls: [],
						pendingToolResults: [],
						pendingMessages: [],
						executingToolCall: undefined,
						inferenceCall: undefined,
						consecutiveRejectedTurns: undefined,
						inferenceError: undefined,
						// The rewritten history is not what an interrupted call answered.
						interruptedInference: undefined,
						status: 'pending' as const,
						// No longer paused, so no longer held for its user's next message.
						pauseResumesOnInput: undefined,
						completionHandled: undefined,
						historyRewritten: true,
					}
				})

			case 'session_created': {
				let updated = state
				if (event.workspaceDir) {
					updated = { ...updated, workspaceDir: event.workspaceDir }
				}
				if (event.forkedFrom) {
					updated = { ...updated, forkedFrom: event.forkedFrom }
				}
				return updated
			}

			case 'handler_started':
				return state

			case 'handler_completed': {
				if (event.handlerName === 'onStart') {
					return updateAgent(state, event.agentId, (agent) => ({
						...agent,
						onStartCalled: true,
					}))
				}
				// A pausing onComplete stopped the hooks after it; its resume runs them, so only a clean completion counts.
				if (event.handlerName === 'onComplete' && event.result === null) {
					return updateAgent(state, event.agentId, (agent) => ({
						...agent,
						completionHandled: true,
						inferenceError: errorAtRest(agent),
					}))
				}
				return state
			}

			case 'preamble_added':
				return updateAgent(state, event.agentId, (agent) => ({
					...agent,
					preamble: [...agent.preamble, ...event.messages],
				}))

			case 'session_handler_started':
			case 'session_handler_completed':
				return state

			case 'session_metadata_set': {
				const newMetadata = new Map(state.metadata)
				newMetadata.set(event.key, event.value)
				return { ...state, metadata: newMetadata }
			}

			case 'session_overrides_set': {
				const agents = new Map(state.overrides.agents)
				for (const [definitionName, override] of Object.entries(event.agents ?? {})) {
					if (override === null) agents.delete(definitionName)
					else agents.set(definitionName, override)
				}
				// undefined = untouched, null = cleared. `?? undefined` collapses the
				// explicit null, which the state shape does not carry.
				const defaults = event.defaults === undefined ? state.overrides.defaults : (event.defaults ?? undefined)
				return { ...state, overrides: { defaults, agents } }
			}

			case 'agent_paused':
				return updateAgent(state, event.agentId, (agent) => ({
					...agent,
					status: 'paused',
					pauseReason: event.reason,
					pauseMessage: event.message,
					pauseInferenceFailure: event.inferenceFailure,
					// Only its user can unblock an entry agent the provider keeps rejecting, so the user's next message resumes it.
					pauseResumesOnInput: event.resumeOnInput === true || (event.reason === 'limit' && getEntryAgentId(state) === event.agentId) || undefined,
					pausedAt: event.timestamp,
				}))

			case 'agent_resumed':
				return updateAgent(state, event.agentId, (agent) => ({
					...agent,
					// Resume into tool_exec when the pause interrupted a tool turn — going to
					// 'pending' would run inference with unresolved tool calls (unpaired tool_use).
					status: agent.pendingToolCalls.length > 0 ? 'tool_exec' : 'pending',
					pendingToolResults: withoutRejectedToolResults(agent),
					// Kept, as nothing answered the input that failed yet; only the agent's own retry goes on with the stop.
					inferenceError: agent.inferenceError !== undefined && (event.afterBackoff !== true || agent.inferenceError.willRetry === false)
						? { ...agent.inferenceError, superseded: true }
						: agent.inferenceError,
					// Leaving a pause starts a new episode, so a failure after it is reported even when it repeats the one before.
					...(agent.status === 'paused' && { consecutiveInferenceFailures: 0, lastInferenceFailureAt: undefined }),
					// A user's message is a new attempt; an operator's resume keeps the streak, so a turn still rejected pauses at once.
					consecutiveRejectedTurns: event.onInput === true && agent.pauseReason === 'limit' ? undefined : agent.consecutiveRejectedTurns,
					pauseReason: undefined,
					pauseMessage: undefined,
					pauseInferenceFailure: undefined,
					pauseResumesOnInput: undefined,
					pausedAt: undefined,
					completionHandled: undefined,
				}))

			default:
				// Plugin events are handled by their own state slices (composed in apply-event.ts)
				return state
		}
	},
)

// ============================================================================
// Reconstruct session state from events
// ============================================================================

export const isSessionCreatedEvent = (event: DomainEvent): event is SessionCreatedEvent => event.type === 'session_created'

export const reconstructSessionState = (
	events: DomainEvent[],
	reducer: (state: SessionState, event: DomainEvent) => SessionState,
): SessionState | null => {
	if (events.length === 0) return null

	const firstEvent = events[0]
	if (!isSessionCreatedEvent(firstEvent)) {
		throw new Error('First event must be session_created')
	}

	const initial = createSessionState(
		firstEvent.sessionId,
		firstEvent.presetId,
		firstEvent.timestamp,
	)

	return events.reduce(reducer, initial)
}

// ============================================================================
// Recovery helpers
// ============================================================================

export const checkRecoveryNeeded = (state: SessionState): {
	resetAgentIds: AgentId[]
	clearedToolAgentIds: AgentId[]
} | null => {
	const resetAgentIds: AgentId[] = []
	const clearedToolAgentIds: AgentId[] = []

	for (const [agentId, agent] of state.agents) {
		if (agent.status === 'inferring' || agent.status === 'errored' || agent.inferenceCall !== undefined) {
			resetAgentIds.push(agentId)
		}
		if (agent.executingToolCall !== undefined) {
			clearedToolAgentIds.push(agentId)
		}
	}

	if (resetAgentIds.length === 0 && clearedToolAgentIds.length === 0) {
		return null
	}

	return { resetAgentIds, clearedToolAgentIds }
}

// ============================================================================
// Helpers
// ============================================================================

const carriesMedia = (result: PendingToolResult): boolean =>
	typeof result.content !== 'string' && result.content.some((item) => item.type !== 'text')

/** A retryable failure that repeats an outage, which `Agent` reports only once. One after another kind of failure is news. */
export const repeatsInferenceError = (agent: AgentState, errorType: LLMErrorType): boolean => {
	if (agent.inferenceError === undefined || !isRetryableLLMErrorType(errorType) || (agent.consecutiveInferenceFailures ?? 0) === 0) return false
	const reported = agent.inferenceError.failure
	return reported === undefined || isRetryableLLMErrorType(reported.errorType)
}

/** The failure of an agent that found nothing to run: it was not answered, and only new input makes the agent go on. */
export const errorAtRest = (agent: AgentState): AgentState['inferenceError'] =>
	agent.inferenceError && { ...agent.inferenceError, willRetry: false, superseded: undefined }

/** A 4xx the provider answered to the request's content; a 401/403 rejects the credentials, a 404 the model, a 429 is retried. */
export const rejectsContent = (failure: InferenceFailure): boolean => {
	const status = failure.providerError?.statusCode
	return status !== undefined && status >= 400 && status < 500 && status !== 401 && status !== 403 && status !== 404
		&& !isRetryableLLMErrorType(failure.errorType)
}

// Persisted in tool results of the event log: changing it changes how `isOmittedToolResult` classifies stored ones.
const OMITTED_REJECTED_CONTENT = 'content omitted: the provider rejected it'

/** The note sent in place of content the provider rejected: a tool result after a pause, or an attachment. */
export const omittedRejectedContent = (errorType: LLMErrorType): string => `${OMITTED_REJECTED_CONTENT}: ${errorType}`

/** A tool result a resume already replaced with the omission note, so the provider cannot be rejecting its content. */
export const isOmittedToolResult = (result: PendingToolResult): boolean =>
	typeof result.content === 'string' && result.content.startsWith(OMITTED_REJECTED_CONTENT)

/**
 * The pending tool results a resume sends after a pause the provider's rejection of them caused: rebuilt unchanged,
 * the turn would be rejected again. Results with images or documents are replaced by a note, or all of them when none
 * carries any.
 */
const withoutRejectedToolResults = (agent: AgentState): PendingToolResult[] => {
	const failure = agent.pauseInferenceFailure
	if (agent.status !== 'paused' || failure === undefined || !rejectsContent(failure)) {
		return agent.pendingToolResults
	}
	const content = omittedRejectedContent(failure.errorType)
	const rejected = agent.pendingToolResults.some(carriesMedia) ? carriesMedia : () => true
	return agent.pendingToolResults.map((result) => rejected(result) ? { ...result, content } : result)
}

const addAgent = (state: SessionState, agent: AgentState): SessionState => {
	const newAgents = new Map(state.agents)
	newAgents.set(agent.id, agent)
	return { ...state, agents: newAgents }
}

const updateAgent = (
	state: SessionState,
	agentId: AgentId,
	updater: (agent: AgentState) => AgentState,
): SessionState => {
	const agent = state.agents.get(agentId)
	if (!agent) {
		throw new Error(`Agent not found: ${agentId}`)
	}

	const newAgents = new Map(state.agents)
	newAgents.set(agentId, updater(agent))
	return { ...state, agents: newAgents }
}

// ============================================================================
// Query helpers
// ============================================================================

export const getOrchestratorId = (state: SessionState): AgentId | null => {
	for (const agent of state.agents.values()) {
		if (agent.definitionName === ORCHESTRATOR_ROLE) return agent.id
	}
	return null
}

export const getCommunicatorId = (state: SessionState): AgentId | null => {
	for (const agent of state.agents.values()) {
		if (agent.definitionName === COMMUNICATOR_ROLE) return agent.id
	}
	return null
}

export const getEntryAgentId = (state: SessionState): AgentId | null => {
	return getCommunicatorId(state) ?? getOrchestratorId(state)
}

export const getAgentState = (state: SessionState, agentId: AgentId): AgentState | null => {
	return state.agents.get(agentId) ?? null
}

export const getNextAgentSeq = (state: SessionState, definitionName: string): number => {
	return (state.agentCounters.get(definitionName) ?? 0) + 1
}

/**
 * Reservation key for the per-definition agent sequence.
 *
 * Both spawn paths reserve through `SessionContext.reserveSequence` — deriving the
 * sequence from the projection instead lets two concurrent spawns read the same
 * counter and mint the same agent id, and the second one then overwrites the first
 * in the agent map while both callers are told they spawned an agent.
 */
export const agentSequenceKey = (definitionName: string): string => `agent.${definitionName}`
