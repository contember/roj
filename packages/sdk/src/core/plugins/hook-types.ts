/**
 * Plugin hook result types — return types for agent lifecycle hooks.
 */

import type { ToolResultContent } from '~/core/llm/llm-log-types.js'
import type { LLMResponse, LLMToolCall } from '~/core/llm/state.js'

export type OnStartResult =
	| null
	| { action: 'pause'; reason?: string }

export type BeforeInferenceResult =
	| null
	| { action: 'skip'; response: LLMResponse }
	| { action: 'pause'; reason?: string }

export type AfterInferenceResult =
	| null
	| { action: 'modify'; response: LLMResponse }
	| { action: 'retry' }
	/** `resumeOnInput`: the user's next message resumes the agent. Only an entry agent's pause carries it; a child's parent decides. */
	| { action: 'pause'; reason?: string; resumeOnInput?: true }

/** A `beforeToolCall` hook that throws blocks the tool call, so one that guards nothing must catch its own errors. */
export type BeforeToolCallResult =
	| null
	| { action: 'block'; reason: string }
	| { action: 'replace'; toolCall: LLMToolCall }
	| { action: 'pause'; reason?: string }

export type AfterToolCallResult =
	| null
	| { action: 'modify'; result: { isError: boolean; content: ToolResultContent } }
	| { action: 'pause'; reason?: string }

export type OnCompleteResult =
	| null
	| { action: 'pause'; reason?: string }

export type OnErrorResult =
	| null
	| { action: 'pause'; reason?: string }

export type OnPauseResult = null

export type OnRetryFailedResult = null

/**
 * Result of a `beforeMethod` session hook — lets a plugin veto a plugin-method
 * call before its handler runs (e.g. a budget guard blocking new user messages
 * while allowing internal agent-to-agent calls). A hook that throws refuses the call too.
 */
export type BeforeMethodResult =
	| null
	| { action: 'deny'; reason: string }

/**
 * Result of a `beforeDequeue` hook — lets a plugin HOLD (not deliver) the
 * pending messages of a given source plugin for the current cycle. Held
 * messages stay queued (not consumed) and are re-delivered on a later cycle —
 * e.g. a budget guard holding new user/upload input while letting inter-agent
 * mailbox traffic through so running agents can finish.
 */
export type BeforeDequeueResult =
	| null
	| { action: 'hold' }

export type HandlerName =
	| 'onStart'
	| 'beforeInference'
	| 'afterInference'
	| 'beforeToolCall'
	| 'afterToolCall'
	| 'onComplete'
	| 'onError'
	| 'onPause'
