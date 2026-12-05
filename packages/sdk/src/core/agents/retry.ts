import type { LLMError } from '~/core/llm/provider.js'
import { isRetryableLLMErrorType } from '~/core/llm/schema.js'
import type { Result } from '~/lib/utils/result.js'
import { Err } from '~/lib/utils/result.js'
import type { Logger } from '../../lib/logger/logger.js'
import { sleep } from '~/lib/utils/sleep.js'

// ============================================================================
// Retry Options
// ============================================================================

export interface RetryOptions {
	maxAttempts?: number
	baseDelayMs?: number
	maxDelayMs?: number
}

export const DEFAULT_RETRY_OPTIONS: Required<RetryOptions> = {
	maxAttempts: 5,
	baseDelayMs: 1000,
	maxDelayMs: 60000,
}

// ============================================================================
// Generic Retry Helper
// ============================================================================

export interface WithRetryOptions<E> extends RetryOptions {
	isRetryable: (error: E) => boolean
	getRetryDelay?: (error: E) => number | undefined
	/** Lower attempt cap for the error just returned; `undefined` keeps `maxAttempts`. */
	getMaxAttempts?: (error: E) => number | undefined
	/** Most time all the waits together may take; a retry whose wait would pass it is not made. */
	maxTotalDelayMs?: number
	/** Error to return when the caller's signal aborts, whichever attempt that happens on. */
	abortError?: E
	logger?: Logger
	context?: string
	signal?: AbortSignal
}

/**
 * Generic retry wrapper with exponential backoff.
 */
export async function withRetry<T, E>(
	fn: () => Promise<Result<T, E>>,
	options: WithRetryOptions<E>,
): Promise<Result<T, E>> {
	const opts = {
		maxAttempts: options.maxAttempts ?? DEFAULT_RETRY_OPTIONS.maxAttempts,
		baseDelayMs: options.baseDelayMs ?? DEFAULT_RETRY_OPTIONS.baseDelayMs,
		maxDelayMs: options.maxDelayMs ?? DEFAULT_RETRY_OPTIONS.maxDelayMs,
	}

	let attempt = 0
	let lastError: E | null = null
	let waitedMs = 0

	while (attempt < opts.maxAttempts) {
		if (options.signal?.aborted) {
			// abortError wins over lastError: the caller cancelled, and that is what
			// the cancellation means regardless of how the previous attempt failed.
			// Returning the previous failure instead makes a cancel indistinguishable
			// from a genuine one — Agent.runInference then emits inference_failed and
			// notifies the parent for what was really a shutdown.
			const error = options.abortError ?? lastError
			if (error !== null && error !== undefined) {
				return Err(error)
			}
			break
		}

		const result = await fn()

		if (result.ok) {
			if (attempt > 0 && options.logger) {
				options.logger.info('Operation succeeded after retries', {
					context: options.context,
					attempt: attempt + 1,
				})
			}
			return result
		}

		lastError = result.error
		attempt++

		if (options.signal?.aborted) {
			return Err(options.abortError ?? lastError)
		}

		const maxAttempts = Math.min(opts.maxAttempts, options.getMaxAttempts?.(lastError) ?? opts.maxAttempts)
		if (attempt >= maxAttempts || !options.isRetryable(lastError)) {
			return result
		}

		const delay = calculateDelay(attempt, lastError, opts, options.getRetryDelay)
		if (options.maxTotalDelayMs !== undefined && waitedMs + delay > options.maxTotalDelayMs) {
			return result
		}

		if (options.logger) {
			options.logger.warn('Operation failed, retrying', {
				context: options.context,
				attempt,
				delayMs: delay,
			})
		}

		await sleep(delay, options.signal)
		waitedMs += delay
	}

	return Err(lastError!)
}

function calculateDelay<E>(
	attempt: number,
	error: E,
	opts: Required<RetryOptions>,
	getRetryDelay?: (error: E) => number | undefined,
): number {
	// Use error-specific delay if available
	const errorDelay = getRetryDelay?.(error)
	if (errorDelay !== undefined) {
		return Math.min(errorDelay, opts.maxDelayMs)
	}

	// Exponential backoff: baseDelay * 2^(attempt-1)
	const exponentialDelay = opts.baseDelayMs * Math.pow(2, attempt - 1)

	// Add jitter (0-30%) to prevent thundering herd
	const jitter = Math.random() * 0.3 * exponentialDelay

	return Math.min(exponentialDelay + jitter, opts.maxDelayMs)
}

// ============================================================================
// LLM-specific helpers
// ============================================================================

/**
 * Determines if an LLM error is retryable.
 * Retryable: rate_limit, server_error, network_error, timeout
 * Non-retryable: invalid_request, context_length (permanent failures)
 */
export function isRetryableLLMError(error: LLMError): boolean {
	return isRetryableLLMErrorType(error.type)
}

/**
 * A timed-out request already cost a full timeout, and a response too long to finish
 * in time times out again on the identical retry.
 */
const MAX_LLM_TIMEOUT_ATTEMPTS = 2

/**
 * A rate limit waits what `Retry-After` asks, or backs off exponentially (1 s, 2 s, … capped at a minute) without it.
 * A blip costs seconds; nine attempts within the wait budget still sit out a limit of a few minutes.
 */
const MAX_LLM_RATE_LIMIT_ATTEMPTS = 9

/** Every other retryable error. */
const MAX_LLM_ATTEMPTS = DEFAULT_RETRY_OPTIONS.maxAttempts

/** All waits of one inference together: four `Retry-After: 60` waits, as long as a rate limit ever waited. */
const MAX_LLM_TOTAL_DELAY_MS = 4 * 60_000

/** A caller's `maxAttempts` can only lower these. */
function getLLMMaxAttempts(error: LLMError): number {
	switch (error.type) {
		case 'timeout':
			return MAX_LLM_TIMEOUT_ATTEMPTS
		case 'rate_limit':
			return MAX_LLM_RATE_LIMIT_ATTEMPTS
		default:
			return MAX_LLM_ATTEMPTS
	}
}

/**
 * Gets retry delay from LLM error if available (e.g., rate limit retry-after).
 */
export function getLLMRetryDelay(error: LLMError): number | undefined {
	return error.retryAfterMs
}

/**
 * Convenience wrapper for LLM inference with retry.
 */
export async function withLLMRetry<T>(
	fn: () => Promise<Result<T, LLMError>>,
	options?: RetryOptions & { logger?: Logger; signal?: AbortSignal },
): Promise<Result<T, LLMError>> {
	return withRetry(fn, {
		...options,
		// The largest per-error budget; getLLMMaxAttempts lowers it for the rest.
		maxAttempts: options?.maxAttempts ?? MAX_LLM_RATE_LIMIT_ATTEMPTS,
		maxTotalDelayMs: MAX_LLM_TOTAL_DELAY_MS,
		isRetryable: isRetryableLLMError,
		getRetryDelay: getLLMRetryDelay,
		getMaxAttempts: getLLMMaxAttempts,
		abortError: { type: 'aborted', message: 'Request was aborted' },
		context: 'LLM inference',
	})
}
