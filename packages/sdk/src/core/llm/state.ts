import z4 from 'zod/v4'
import { agentIdSchema } from '~/core/agents'
import type { LLMMessage } from '~/core/agents/state'
import { createEventsFactory } from '~/core/events/types'
import { toolCallIdSchema } from '~/core/tools/schema'
import { messageIdSchema } from '~/plugins/mailbox/schema'
import { llmCallIdSchema, llmErrorTypeSchema, providerErrorDetailSchema } from './schema.js'

// ============================================================================
// Supporting types for LLM events
// ============================================================================

/**
 * LLM response content - can be text and/or tool calls.
 */
export type LLMResponse = {
	content: string | null
	toolCalls: LLMToolCall[]
}

/**
 * A single tool call from the LLM.
 */
export type LLMToolCall = {
	id: string // ToolCallId
	name: string
	input: unknown
}

/**
 * Metrics from an LLM inference call.
 */
export type LLMMetrics = {
	promptTokens: number
	completionTokens: number
	totalTokens: number
	latencyMs: number
	model: string
	provider?: string
	cost?: number
	/** Tokens served from prompt cache (cache read) */
	cachedTokens?: number
	/** Tokens written to prompt cache */
	cacheWriteTokens?: number
}

// ============================================================================
// LLM events
// ============================================================================

/** Opaque by design — provider chain-of-thought blocks are stored and echoed verbatim, never inspected. */
const opaqueBlocksSchema = z4.array(z4.unknown())

const llmMetricsSchema = z4.object({
	promptTokens: z4.number(),
	completionTokens: z4.number(),
	totalTokens: z4.number(),
	latencyMs: z4.number(),
	model: z4.string(),
	provider: z4.string().optional(),
	cost: z4.number().optional(),
	cachedTokens: z4.number().optional(),
	cacheWriteTokens: z4.number().optional(),
})

export const llmEvents = createEventsFactory({
	events: {
		inference_started: z4.object({
			agentId: agentIdSchema,
			messages: z4.array(z4.custom<LLMMessage>()),
			consumedMessageIds: z4.array(messageIdSchema),
			/**
			 * Call-log id of the request this turn sends first, recorded before it is
			 * sent so a run interrupted mid-call can find the logged response.
			 */
			llmCallId: llmCallIdSchema.optional(),
			/** What the turn answers (tool results and dequeued input), to tell whether a logged response still fits after a restart. */
			inputKey: z4.string().optional(),
			/** The turn repeats a request an interrupted run already sent and did not commit. */
			retried: z4.boolean().optional(),
		}),
		inference_completed: z4.object({
			agentId: agentIdSchema,
			consumedMessageIds: z4.array(messageIdSchema),
			response: z4.object({
				content: z4.string().nullable(),
				toolCalls: z4.array(z4.object({
					id: toolCallIdSchema,
					name: z4.string(),
					input: z4.unknown(),
				})),
				/**
				 * Opaque provider reasoning blocks (see ReasoningDetails). Carried by the
				 * event, not just by the live response, because a session rebuilt from the
				 * log would otherwise resume without the chain of thought the provider
				 * expects to get back.
				 */
				reasoningDetails: opaqueBlocksSchema.optional(),
				/** Anthropic thinking blocks (see ThinkingBlocks). Carried for the same reason. */
				thinkingBlocks: opaqueBlocksSchema.optional(),
			}),
			metrics: llmMetricsSchema,
			llmCallId: llmCallIdSchema.optional(),
		}),
		/**
		 * A billed call whose answer is not a turn of the conversation: a side-channel
		 * ("auxiliary") inference, e.g. a compaction summary or the description of an
		 * uploaded image, or an attempt of a turn whose answer was dropped. Unlike
		 * `inference_completed`, it does NOT touch the conversation; it exists so the
		 * call's usage and cost are accounted in session stats, budgets and metadata.
		 */
		auxiliary_inference_completed: z4.object({
			agentId: agentIdSchema,
			metrics: llmMetricsSchema,
			/** Set for a dropped attempt of a turn. */
			llmCallId: llmCallIdSchema.optional(),
		}),
		inference_failed: z4.object({
			agentId: agentIdSchema,
			error: z4.string(),
			llmCallId: llmCallIdSchema.optional(),
			/** Status and body of the provider's error response, when the request got one. */
			providerError: providerErrorDetailSchema.optional(),
			/** Absent in events written before it was recorded. */
			errorType: llmErrorTypeSchema.optional(),
			/** The model the failed request was sent to. Absent in events written before it was recorded. */
			model: z4.string().optional(),
			/** Whether input still waits after this failure, so the agent goes on by itself after a backoff. Absent in older events. */
			willRetry: z4.boolean().optional(),
		}),
		/**
		 * A plugin's afterInference hook requested a retry of the turn. Rolls back
		 * the staged turn (pendingMessages from inference_started) so the retried
		 * inference can restage the same messages without double-appending; dequeue
		 * tokens stay unconsumed until the turn actually commits.
		 */
		inference_retried: z4.object({
			agentId: agentIdSchema,
		}),
	},
})

export type InferenceStartedEvent = (typeof llmEvents)['Events']['inference_started']
export type InferenceCompletedEvent = (typeof llmEvents)['Events']['inference_completed']
export type AuxiliaryInferenceCompletedEvent = (typeof llmEvents)['Events']['auxiliary_inference_completed']
export type InferenceFailedEvent = (typeof llmEvents)['Events']['inference_failed']
export type InferenceRetriedEvent = (typeof llmEvents)['Events']['inference_retried']
