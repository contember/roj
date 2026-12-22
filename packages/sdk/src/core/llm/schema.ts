/**
 * LLM domain types and schemas
 *
 * Contains all types related to LLM:
 * - Branded ID types and constructors (LLMCallId, ModelId)
 * - LLM response types
 * - Zod schemas for validation
 */

import { uuidv7 } from 'uuidv7'
import z from 'zod/v4'
import type { LLMToolCall } from './state.js'

// ============================================================================
// Provider error detail
// ============================================================================

/** What the provider answered to a failed request, as `inference_failed` keeps it. */
export const providerErrorDetailSchema = z.object({
	/** HTTP status of the provider's response */
	statusCode: z.number().int(),
	/** The provider's `error` object as JSON, or the raw body when it has none; truncated, never headers. */
	body: z.string(),
})

export type ProviderErrorDetail = z.infer<typeof providerErrorDetailSchema>

// ============================================================================
// LLM error type
// ============================================================================

export const llmErrorTypeSchema = z.enum([
	'rate_limit',
	'invalid_request',
	'context_length',
	'server_error',
	'network_error',
	'timeout',
	'aborted',
	/** The model kept answering with neither text nor a tool call. */
	'empty_response',
	/** The model refused to answer. */
	'refusal',
	/** The provider's content filter stopped the answer. */
	'content_filter',
])

export type LLMErrorType = z.infer<typeof llmErrorTypeSchema>

/** Retryable: rate_limit, server_error, network_error, timeout. The rest fail the same way on every retry, or had their retries already. */
export const isRetryableLLMErrorType = (type: LLMErrorType): boolean =>
	type === 'rate_limit' || type === 'server_error' || type === 'network_error' || type === 'timeout'

/** The provider accepted the request, but its answer cannot be used. */
export const isUnusableAnswerErrorType = (type: LLMErrorType): boolean =>
	type === 'empty_response' || type === 'refusal' || type === 'content_filter'

// ============================================================================
// Finish reason
// ============================================================================

/** Why the model stopped. `refusal` and `content_filter` answers may carry text that was cut off. */
export const finishReasonSchema = z.enum(['stop', 'tool_calls', 'length', 'error', 'refusal', 'content_filter'])

export type FinishReason = z.infer<typeof finishReasonSchema>

/**
 * Why an inference failed, for a stop report: the model and the provider's answer. The request is never included, but
 * the provider's own message may quote part of it (e.g. the path of an invalid content block).
 */
export const inferenceFailureSchema = z.object({
	errorType: llmErrorTypeSchema,
	/** The model the failed request was sent to */
	model: z.string(),
	/** Absent when no HTTP response came back (network error, timeout) */
	providerError: providerErrorDetailSchema.optional(),
})

export type InferenceFailure = z.infer<typeof inferenceFailureSchema>

// ============================================================================
// LLMCallId - Branded type
// ============================================================================

/** LLMCallId schema - validates any string and brands as LLMCallId. */
export const llmCallIdSchema = z.string().brand('LLMCallId')

/** Branded LLMCallId type */
export type LLMCallId = z.infer<typeof llmCallIdSchema>

/** Constructor for LLMCallId */
export const LLMCallId = (id: string): LLMCallId => id as LLMCallId

/** Generate a new LLMCallId (UUIDv7) */
export const generateLLMCallId = (): LLMCallId => LLMCallId(uuidv7())

// ============================================================================
// LLMCallId - Zod schemas
// ============================================================================

// ============================================================================
// ModelId - Branded type
// ============================================================================

/** ModelId schema - validates any string and brands as ModelId. */
export const modelIdSchema = z.string().brand('ModelId')

/** Branded ModelId type */
export type ModelId = z.infer<typeof modelIdSchema>

/** Constructor for ModelId */
export const ModelId = (id: string): ModelId => id as ModelId

// LLMResponse, LLMMetrics, and LLMToolCall are now defined in ./state.ts
