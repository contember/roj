// ============================================================================
// Agent status
// ============================================================================

import z4 from 'zod/v4'
import type { AgentId } from '~/core/agents/schema.js'
import { agentIdSchema } from '~/core/agents/schema.js'
import { createEventsFactory } from '~/core/events/types'
import type { ToolResultContent } from '~/core/llm/llm-log-types.js'
import type { ChatMessageContentItem, ChatMessageContentItemDocument } from '~/core/llm/llm-log-types.js'
import type { LLMMetrics } from '~/core/llm/state.js'
import { type InferenceFailure, inferenceFailureSchema, isUnusableAnswerErrorType, type LLMCallId } from '~/core/llm/schema.js'
import type { PendingToolResult, ToolCallId } from '~/core/tools/schema.js'
import { MessageId } from '../../plugins/mailbox/schema.js'

export { MessageId }

// ============================================================================
// Agent events
// ============================================================================

/**
 * Union of all possible handler results (stored in handler_completed event).
 */
export type HandlerResult =
	| null
	| { action: 'skip'; response: { content: string | null; toolCalls: Array<{ id: string; name: string; input: unknown }> } }
	| { action: 'modify'; response: { content: string | null; toolCalls: Array<{ id: string; name: string; input: unknown }> } }
	| { action: 'retry' }
	| { action: 'block'; reason: string }
	| { action: 'replace'; toolCall: { id: string; name: string; input: unknown } }
	| { action: 'modify'; result: { isError: boolean; content: unknown } }
	| { action: 'pause'; reason?: string }

export const agentEvents = createEventsFactory({
	events: {
		agent_spawned: z4.object({
			agentId: agentIdSchema,
			definitionName: z4.string(),
			parentId: agentIdSchema.nullable(),
			typedInput: z4.unknown().optional(),
		}),
		agent_state_changed: z4.object({
			agentId: agentIdSchema,
			fromState: z4.enum(['pending', 'inferring', 'tool_exec', 'errored', 'paused']),
			toState: z4.enum(['pending', 'inferring', 'tool_exec', 'errored', 'paused']),
		}),
		handler_started: z4.object({
			agentId: agentIdSchema,
			handlerName: z4.enum(['onStart', 'beforeInference', 'afterInference', 'beforeToolCall', 'afterToolCall', 'onComplete', 'onError', 'onPause']),
		}),
		handler_completed: z4.object({
			agentId: agentIdSchema,
			handlerName: z4.enum(['onStart', 'beforeInference', 'afterInference', 'beforeToolCall', 'afterToolCall', 'onComplete', 'onError', 'onPause']),
			result: z4.unknown().optional(), // HandlerResult - too complex for Zod
		}),
		preamble_added: z4.object({
			agentId: agentIdSchema,
			messages: z4.array(z4.custom<PreambleLLMMessage>()),
		}),
		agent_paused: z4.object({
			agentId: agentIdSchema,
			reason: z4.enum(['limit', 'handler', 'manual']),
			message: z4.string().optional(),
			/** The failed inference that caused the pause, when one did. */
			inferenceFailure: inferenceFailureSchema.optional(),
			/** Set by a restore's hold, and on an entry agent paused by a failing plugin function or a hook that asked for it (a loop limit): the next user message to the session resumes it. */
			resumeOnInput: z4.boolean().optional(),
		}),
		agent_resumed: z4.object({
			agentId: agentIdSchema,
			/** Resumed by a user message (`Session.releaseHold`); a rejected-turn pause then starts a new streak. */
			onInput: z4.boolean().optional(),
			/** The errored agent went on by itself after its backoff. Absent for a resume by hand and in older events. */
			afterBackoff: z4.boolean().optional(),
		}),
		agent_input_consumed: z4.object({
			agentId: agentIdSchema,
			sourcePlugins: z4.array(z4.string()),
		}),
		communicator_linked: z4.object({
			communicatorId: agentIdSchema,
			orchestratorId: agentIdSchema,
		}),
		agent_conversation_spliced: z4.object({
			agentId: agentIdSchema,
			start: z4.number().int().min(0),
			deleteCount: z4.number().int().min(0),
			insert: z4.array(z4.custom<LLMMessage>()).optional(),
		}),
	},
})

export type AgentSpawnedEvent = (typeof agentEvents)['Events']['agent_spawned']
export type AgentStateChangedEvent = (typeof agentEvents)['Events']['agent_state_changed']
export type HandlerStartedEvent = (typeof agentEvents)['Events']['handler_started']
export type HandlerCompletedEvent = (typeof agentEvents)['Events']['handler_completed']
export type PreambleAddedEvent = (typeof agentEvents)['Events']['preamble_added']
export type AgentPausedEvent = (typeof agentEvents)['Events']['agent_paused']
export type AgentResumedEvent = (typeof agentEvents)['Events']['agent_resumed']
export type AgentInputConsumedEvent = (typeof agentEvents)['Events']['agent_input_consumed']
export type CommunicatorLinkedEvent = (typeof agentEvents)['Events']['communicator_linked']
export type AgentConversationSplicedEvent = (typeof agentEvents)['Events']['agent_conversation_spliced']

/**
 * An agent that stopped on its own (paused or errored): the `agent-status` plugin's live `agentStopped`
 * notification, and what `sessions.get` lists so a client can show the stop again after a reload.
 */
export const agentStopSchema = z4.object({
	agentId: agentIdSchema,
	definitionName: z4.string().optional(),
	kind: z4.enum(['paused', 'errored']),
	/** Present when kind === 'paused' — why the agent was paused. */
	reason: z4.enum(['limit', 'handler', 'manual']).optional(),
	/** Human-readable detail (budget message / error message). */
	message: z4.string().optional(),
	/** The failed inference behind the stop: on `errored`, and on `paused` when the provider rejected the same turn repeatedly. */
	inferenceFailure: inferenceFailureSchema.optional(),
	/**
	 * On `errored`: whether the agent goes on by itself after a backoff. When false it waits for new input. Absent when the
	 * failure was stored by a version that did not record it.
	 */
	willRetry: z4.boolean().optional(),
	/** On `paused`: whether the user's next message resumes the agent. Absent from a version that does not tell. */
	resumesOnInput: z4.boolean().optional(),
	/** When the agent stopped: the event's time, so it can differ slightly from the live notification's. */
	timestamp: z4.number(),
})

export type AgentStop = z4.infer<typeof agentStopSchema>

// ============================================================================
// Agent status
// ============================================================================

export type AgentStatus = 'pending' | 'inferring' | 'tool_exec' | 'errored' | 'paused'

/**
 * Reason why an agent was paused.
 * - 'limit' — agent hit a hard limit (replaces limitStopped), e.g. a turn the provider keeps rejecting
 * - 'handler' — handler returned { action: 'pause' }
 * - 'manual' — paused via API call
 */
export type AgentPauseReason = 'limit' | 'handler' | 'manual'

// ============================================================================
// LLM Message types (unified for both LLM API and conversation history)
// ============================================================================

/**
 * Prompt cache breakpoint marker.
 * When set on an LLMMessage, providers place `cache_control` on the LAST
 * content block of the mapped message (regardless of block type), marking it
 * as a prompt cache checkpoint.
 *
 * `ttl: '1h'` opts into Anthropic's 1-hour cache tier (write cost 2× input,
 * read still 0.1×). Useful for long-lived agents whose prompt cache would
 * otherwise expire between user turns. Omit for the default 5-minute tier.
 */
export type LLMMessageCacheControl = { type: 'ephemeral'; ttl?: '5m' | '1h' }

/**
 * User message - from mailbox or direct input.
 * Supports multimodal content (text + images).
 */
export interface UserLLMMessage {
	role: 'user'
	content: string | ChatMessageContentItem[]
	/** Track which mailbox messages were included (conversation metadata) */
	sourceMessageIds?: MessageId[]
	/** Marks this message as a prompt cache breakpoint. */
	cacheControl?: LLMMessageCacheControl
}

/**
 * Provider chain-of-thought blocks, kept opaque (OpenRouter `reasoning_details`).
 *
 * The provider requires the exact sequence it produced to come back verbatim, so
 * these are never parsed, reordered or normalized — only stored and echoed. The
 * shape is provider- and model-specific and changes without notice; nothing in
 * the SDK may depend on it.
 */
export type ReasoningDetails = unknown[]

/**
 * Anthropic extended-thinking blocks (`thinking` and `redacted_thinking`), kept opaque
 * for the same reason as {@link ReasoningDetails}: each carries a `signature` the API
 * verifies, so an edited block is worse than a missing one.
 *
 * Deliberately a separate field rather than sharing `reasoningDetails`. A session can
 * change model mid-conversation, so one field would eventually put Anthropic-shaped
 * blocks in front of OpenRouter or the reverse. Two fields make that case degrade to
 * "absent", which both providers accept, instead of "wrong shape", which neither does.
 */
export type ThinkingBlocks = unknown[]

/**
 * Assistant message - LLM response.
 */
export interface AssistantLLMMessage {
	role: 'assistant'
	content: string
	toolCalls?: ToolCall[]
	/** Reasoning blocks to echo back on later requests, so the model keeps its chain of thought across tool calls. */
	reasoningDetails?: ReasoningDetails
	/** Anthropic thinking blocks to replay on later requests. Required by the API during tool use. */
	thinkingBlocks?: ThinkingBlocks
	/** Marks this message as a prompt cache breakpoint. */
	cacheControl?: LLMMessageCacheControl
}

/**
 * Tool result message - response from tool execution.
 */
export interface ToolLLMMessage {
	role: 'tool'
	content: ToolResultContent
	toolCallId: ToolCallId
	/** Tool name (conversation metadata) */
	toolName?: string
	/** Whether the tool execution failed (conversation metadata) */
	isError?: boolean
	/** When the tool completed (conversation metadata) */
	timestamp?: number
	/** Marks this message as a prompt cache breakpoint. */
	cacheControl?: LLMMessageCacheControl
}

/**
 * System message - injected context (e.g., from context compaction).
 */
export interface SystemLLMMessage {
	role: 'system'
	content: string
	/** Marks this message as a prompt cache breakpoint. */
	cacheControl?: LLMMessageCacheControl
}

/**
 * Unified message type for LLM communication and conversation history.
 */
export type LLMMessage =
	| UserLLMMessage
	| AssistantLLMMessage
	| ToolLLMMessage
	| SystemLLMMessage

type PreambleContentItem = Exclude<ChatMessageContentItem, ChatMessageContentItemDocument>

/**
 * A message a plugin adds to the preamble. It carries no document: preamble_added is emitted directly,
 * never through the agent's document storing, so an inline document would land whole in the event log.
 */
export type PreambleLLMMessage =
	| (Omit<UserLLMMessage, 'content'> & { content: string | PreambleContentItem[] })
	| (Omit<ToolLLMMessage, 'content'> & { content: string | PreambleContentItem[] })
	| AssistantLLMMessage
	| SystemLLMMessage

// ============================================================================
// AgentState - POJO for persistence
// ============================================================================

export interface AgentState {
	id: AgentId
	definitionName: string
	parentId: AgentId | null
	status: AgentStatus
	conversationHistory: LLMMessage[]
	/** Immutable preamble messages from onStart handlers - never compacted, always prepended before conversation */
	preamble: LLMMessage[]
	pendingToolCalls: ToolCall[]
	/** Currently executing tool call (set by tool_started, cleared by tool_completed/tool_failed) */
	executingToolCall?: {
		toolCallId: ToolCallId
		toolName: string
		startedAt: number
	}
	/** Tool results awaiting LLM processing (set by tool_completed/tool_failed, cleared by inference_completed) */
	pendingToolResults: PendingToolResult[]
	/** Messages pending addition to history (set by inference_started, committed by inference_completed) */
	pendingMessages: LLMMessage[]
	/** Typed input for agents with inputSchema (set by agent_spawned event) */
	typedInput?: unknown
	/** Whether onStart handler has been executed (for first-run initialization) */
	onStartCalled?: boolean
	/** onComplete ran and the agent has not started a turn, resumed or been rewritten since — so a reload does not run it again */
	completionHandled?: boolean
	/** Its history was spliced (`agents.rewind`) and no turn has started since, so what it did before is not its result. */
	historyRewritten?: boolean
	/** Inference turns committed so far — persisted, so compaction can't erase it. */
	turnNumber?: number
	/** Reason for pause (set when status is 'paused') */
	pauseReason?: AgentPauseReason
	/** Human-readable pause message */
	pauseMessage?: string
	/** The failed inference that caused the pause (`agent_paused.inferenceFailure`) */
	pauseInferenceFailure?: InferenceFailure
	/** Paused by a restore's hold, or as an entry agent on the rejected-turn limit, a loop limit or a failing plugin function, so `Session.releaseHold` resumes it (`agent_paused.resumeOnInput`) */
	pauseResumesOnInput?: boolean
	/** When the current pause began (`agent_paused` timestamp) */
	pausedAt?: number
	/**
	 * The preset does not define the agent, so this runtime keeps it paused. Never in the log: the agent goes on once a
	 * preset defines it again. `hadWork`: it stopped inside a turn. `held`: a restore's hold paused it before, until
	 * `Session.releaseHold`.
	 */
	definitionMissing?: { hadWork: boolean; held: boolean }
	/**
	 * The failure that opened the current inference-failure episode (a repeat keeps the first, as `onError` reports only
	 * that one), until a turn commits. A restart keeps it: resetting the agent does not answer the input that failed.
	 * `willRetry` is the newest failure's, and false once the agent rests. `superseded`: something else than the agent's own
	 * retry started it again; until it rests or fails again it is not stopped.
	 */
	inferenceError?: { message: string; failure?: InferenceFailure; at: number; willRetry?: boolean; superseded?: true }
	/** Metrics from the most recent completed inference — used by plugins (e.g. context-compact) to size context against the provider-reported truth. */
	lastInferenceMetrics?: LLMMetrics
	/** Consecutive inference_failed count since the last committed turn — drives the outer error-resume backoff. */
	consecutiveInferenceFailures?: number
	/**
	 * Non-retryable failures of a turn whose input survives them (pending tool results), since the last committed
	 * turn. A restart rebuilds that turn unchanged, so this streak is not reset by one; it drives the failure pause.
	 */
	consecutiveRejectedTurns?: number
	/** Timestamp of the most recent inference_failed — drives the outer error-resume backoff. */
	lastInferenceFailureAt?: number
	/** The staged turn's first call, as its inference_started recorded it; cleared when the turn ends. */
	inferenceCall?: InferenceCallRef
	/**
	 * The call a restart caught in flight. The next inference_started consumes it:
	 * the turn either commits the logged response or sends the request again.
	 */
	interruptedInference?: InferenceCallRef
}

export interface InferenceCallRef {
	llmCallId: LLMCallId
	/** See inference_started.inputKey. */
	inputKey: string
	/** Its answer was dropped and its usage counted, so a restart must not read it from the call log again. */
	answerDropped?: true
}

// ============================================================================
// Tool types
// ============================================================================

export interface ToolCall {
	id: ToolCallId
	name: string
	input: unknown
}

export interface ToolResult {
	toolCallId: ToolCallId
	result: unknown
	isError: boolean
}

// ============================================================================
// AgentState tree helpers
// ============================================================================

/**
 * The agent's stop while it lasts. A pause lasts until a resume; an error until a turn commits, also across the
 * restart that resets the agent to pending and while the agent's own retry runs, but not once new input or a resume
 * started the agent again.
 */
export const getAgentStop = (agent: AgentState): AgentStop | null => {
	if (agent.status === 'paused' && agent.pausedAt !== undefined) {
		return {
			agentId: agent.id,
			definitionName: agent.definitionName,
			kind: 'paused',
			reason: agent.pauseReason,
			message: agent.pauseMessage,
			inferenceFailure: agent.pauseInferenceFailure,
			resumesOnInput: agent.pauseResumesOnInput === true,
			timestamp: agent.pausedAt,
		}
	}
	const error = agent.inferenceError
	if (error === undefined || error.superseded) return null
	if (agent.status === 'errored' || agent.status === 'pending' || (agent.status === 'inferring' && error.willRetry === true)) {
		return {
			agentId: agent.id,
			definitionName: agent.definitionName,
			kind: 'errored',
			message: error.message,
			inferenceFailure: error.failure,
			willRetry: error.willRetry,
			timestamp: error.at,
		}
	}
	return null
}

/** Whether the agent is in the middle of a turn. Between two steps the tools are done and the next inference waits for its debounce. */
export const isAgentWorking = (agent: AgentState): boolean =>
	agent.status === 'inferring' || agent.status === 'tool_exec' || (agent.status === 'pending' && agent.pendingToolResults.length > 0)

/**
 * How to go on with an agent whose turn ended in an answer that cannot be used: that turn is closed, so a resume would
 * run nothing. Null for any other failure.
 */
export const closedTurnAdvice = (failure: InferenceFailure | undefined): string | null => {
	if (failure === undefined || !isUnusableAnswerErrorType(failure.errorType)) return null
	return failure.errorType === 'empty_response'
		? 'There is nothing to resume. Send it a message and it goes on from there.'
		: 'There is nothing to resume, and what was refused is no longer in its conversation. Send it a new message with the task worded differently.'
}

/** Pauses an agent whose definition the preset lacks, in the loaded state only. */
export const pauseWithoutDefinition = (agent: AgentState, at: number): AgentState => ({
	...agent,
	status: 'paused',
	pauseReason: 'handler',
	pauseMessage: `The preset no longer defines the agent "${agent.definitionName}", so it cannot run. Its history is kept, and it goes on once the preset defines it again.`,
	pauseInferenceFailure: undefined,
	pauseResumesOnInput: undefined,
	pausedAt: at,
	definitionMissing: {
		hadWork: agent.status === 'paused' ? agent.pauseResumesOnInput === true : agent.completionHandled !== true,
		held: agent.pauseResumesOnInput === true,
	},
})

/** Why nothing can run or change an agent the preset does not define. Null for any other agent. */
export const missingDefinitionRefusal = (agent: AgentState): string | null =>
	agent.definitionMissing === undefined ? null : `Agent "${agent.id}" is stopped. ${agent.pauseMessage}`

/** Why an agent without a definition or stopped by an unusable answer cannot be resumed, also after a restart. Null for any other agent. */
export const resumeRefusal = (agent: AgentState): string | null => {
	const missing = missingDefinitionRefusal(agent)
	if (missing !== null) return missing
	const advice = getAgentStop(agent)?.kind === 'errored' ? closedTurnAdvice(agent.inferenceError?.failure) : null
	return advice === null ? null : `The last turn of agent "${agent.id}" failed: ${agent.inferenceError?.message}. ${advice}`
}

export const getChildren = (
	session: { agents: Map<AgentId, AgentState> },
	parentId: AgentId,
): AgentState[] => {
	const children: AgentState[] = []
	for (const agent of session.agents.values()) {
		if (agent.parentId === parentId) {
			children.push(agent)
		}
	}
	return children
}

export const getParent = (
	session: { agents: Map<AgentId, AgentState> },
	agent: AgentState,
): AgentState | null => {
	if (!agent.parentId) return null
	return session.agents.get(agent.parentId) ?? null
}

// Factory for creating AgentState (useful for tests)
// ============================================================================

/**
 * Create a new AgentState with default values.
 * Useful for tests to avoid maintaining inline mocks when new fields are added.
 */
export const createAgentState = (
	id: AgentId,
	definitionName: string,
	overrides: Partial<AgentState> = {},
): AgentState => ({
	id,
	definitionName,
	parentId: null,
	status: 'pending',
	conversationHistory: [],
	preamble: [],
	pendingToolCalls: [],
	pendingToolResults: [],
	pendingMessages: [],
	...overrides,
})
