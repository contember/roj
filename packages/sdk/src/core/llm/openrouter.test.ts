import { beforeEach, describe, expect, mock, test } from 'bun:test'
import { SessionFileStore } from '~/core/file-store/file-store.js'
import type { Logger } from '~/lib/logger/logger.js'
import { Err, isErr, isOk, Ok } from '~/lib/utils/result.js'
import { createNodeFileSystem } from '~/testing/node-platform.js'
import { type OpenRouterConfig, OpenRouterProvider } from './openrouter.js'
import type { InferenceContext, InferenceRequest, InferenceResponse, LLMError } from './provider.js'
import { LLMMessageFactory, PROVIDER_ERROR_BODY_MAX_LENGTH } from './provider.js'
import { ModelId } from './schema.js'
import { llmEvents } from './state.js'
import { MockLLMProvider } from './mock.js'
import { createTestPreset, TestHarness } from '~/testing/index.js'

// ============================================================================
// RetryableLLMProviderStub - Testable implementation of retry logic
// ============================================================================

// We test the retry logic by creating a minimal testable stub that implements
// the same logic as OpenRouterProvider but without the OpenAI dependency.
// This allows us to test retry behavior without network calls.

interface RetryOptions {
	maxAttempts?: number
	baseDelayMs?: number
	maxDelayMs?: number
}

const DEFAULT_RETRY_OPTIONS: Required<RetryOptions> = {
	maxAttempts: Infinity,
	baseDelayMs: 1000,
	maxDelayMs: 60000,
}

type InferenceResult = {
	ok: true
	value: InferenceResponse
} | {
	ok: false
	error: LLMError
}

class RetryableLLMProviderStub {
	readonly name = 'retry-stub'
	private logger: Logger | null
	private inferenceHandler: () => Promise<InferenceResult>
	private sleepMs: number[] = []

	constructor(
		inferenceHandler: () => Promise<InferenceResult>,
		logger?: Logger,
	) {
		this.inferenceHandler = inferenceHandler
		this.logger = logger ?? null
	}

	getSleepHistory(): number[] {
		return [...this.sleepMs]
	}

	async inference(
		_request: InferenceRequest,
	): Promise<InferenceResult> {
		return this.inferenceHandler()
	}

	async inferenceWithRetry(
		request: InferenceRequest,
		options?: RetryOptions,
	): Promise<InferenceResult> {
		const opts = { ...DEFAULT_RETRY_OPTIONS, ...options }
		let attempt = 0
		let lastError: LLMError | null = null

		while (attempt < opts.maxAttempts) {
			const result = await this.inference(request)

			if (result.ok) {
				return result
			}

			lastError = result.error

			if (!this.isRetryableError(lastError)) {
				return result
			}

			attempt++
			const delay = this.calculateDelay(attempt, lastError, opts)

			this.logger?.warn('LLM inference failed, retrying', {
				attempt,
				errorType: lastError.type,
				errorMessage: lastError.message,
				delayMs: delay,
			})

			await this.sleep(delay)
		}

		return Err(lastError!)
	}

	private isRetryableError(error: LLMError): boolean {
		return ['rate_limit', 'server_error', 'network_error', 'timeout'].includes(
			error.type,
		)
	}

	// Exposed for testing - uses deterministic calculation without jitter
	calculateDelayForTest(
		attempt: number,
		error: LLMError,
		opts: Required<RetryOptions>,
	): number {
		if (error.retryAfterMs) {
			return Math.min(error.retryAfterMs, opts.maxDelayMs)
		}
		const exponentialDelay = opts.baseDelayMs * Math.pow(2, attempt - 1)
		return Math.min(exponentialDelay, opts.maxDelayMs)
	}

	private calculateDelay(
		attempt: number,
		error: LLMError,
		opts: Required<RetryOptions>,
	): number {
		if (error.retryAfterMs) {
			return Math.min(error.retryAfterMs, opts.maxDelayMs)
		}

		const exponentialDelay = opts.baseDelayMs * Math.pow(2, attempt - 1)
		const jitter = Math.random() * 0.3 * exponentialDelay
		return Math.min(exponentialDelay + jitter, opts.maxDelayMs)
	}

	private async sleep(ms: number): Promise<void> {
		this.sleepMs.push(ms)
		// Don't actually sleep in tests
	}
}

// ============================================================================
// Test helpers
// ============================================================================

const createRequest = (
	overrides: Partial<InferenceRequest> = {},
): InferenceRequest => ({
	model: ModelId('test-model'),
	systemPrompt: 'You are a test assistant.',
	messages: [{ role: 'user', content: 'Hello' }],
	...overrides,
})

const createSuccessResponse = (
	content = 'Success',
): InferenceResponse => ({
	content,
	toolCalls: [],
	finishReason: 'stop',
	metrics: {
		promptTokens: 10,
		completionTokens: 5,
		totalTokens: 15,
		latencyMs: 100,
		model: 'test-model',
	},
})

// ============================================================================
// Tests
// ============================================================================

describe('Retry Logic', () => {
	describe('isRetryableError', () => {
		test('rate_limit is retryable', async () => {
			let callCount = 0
			const provider = new RetryableLLMProviderStub(async () => {
				callCount++
				if (callCount < 2) {
					return Err({ type: 'rate_limit', message: 'Rate limit exceeded' })
				}
				return Ok(createSuccessResponse())
			})

			const result = await provider.inferenceWithRetry(createRequest(), {
				maxAttempts: 3,
			})

			expect(isOk(result)).toBe(true)
			expect(callCount).toBe(2)
		})

		test('server_error is retryable', async () => {
			let callCount = 0
			const provider = new RetryableLLMProviderStub(async () => {
				callCount++
				if (callCount < 2) {
					return Err({ type: 'server_error', message: 'Internal server error' })
				}
				return Ok(createSuccessResponse())
			})

			const result = await provider.inferenceWithRetry(createRequest(), {
				maxAttempts: 3,
			})

			expect(isOk(result)).toBe(true)
			expect(callCount).toBe(2)
		})

		test('network_error is retryable', async () => {
			let callCount = 0
			const provider = new RetryableLLMProviderStub(async () => {
				callCount++
				if (callCount < 2) {
					return Err({ type: 'network_error', message: 'Connection failed' })
				}
				return Ok(createSuccessResponse())
			})

			const result = await provider.inferenceWithRetry(createRequest(), {
				maxAttempts: 3,
			})

			expect(isOk(result)).toBe(true)
			expect(callCount).toBe(2)
		})

		test('timeout is retryable', async () => {
			let callCount = 0
			const provider = new RetryableLLMProviderStub(async () => {
				callCount++
				if (callCount < 2) {
					return Err({ type: 'timeout', message: 'Request timed out' })
				}
				return Ok(createSuccessResponse())
			})

			const result = await provider.inferenceWithRetry(createRequest(), {
				maxAttempts: 3,
			})

			expect(isOk(result)).toBe(true)
			expect(callCount).toBe(2)
		})

		test('invalid_request is NOT retryable', async () => {
			let callCount = 0
			const provider = new RetryableLLMProviderStub(async () => {
				callCount++
				return Err({ type: 'invalid_request', message: 'Bad request' })
			})

			const result = await provider.inferenceWithRetry(createRequest(), {
				maxAttempts: 3,
			})

			expect(isErr(result)).toBe(true)
			expect(callCount).toBe(1) // No retry
			if (isErr(result)) {
				expect(result.error.type).toBe('invalid_request')
			}
		})

		test('context_length is NOT retryable', async () => {
			let callCount = 0
			const provider = new RetryableLLMProviderStub(async () => {
				callCount++
				return Err({ type: 'context_length', message: 'Context too long' })
			})

			const result = await provider.inferenceWithRetry(createRequest(), {
				maxAttempts: 3,
			})

			expect(isErr(result)).toBe(true)
			expect(callCount).toBe(1) // No retry
			if (isErr(result)) {
				expect(result.error.type).toBe('context_length')
			}
		})
	})

	describe('success on first attempt', () => {
		test('returns immediately without retry', async () => {
			let callCount = 0
			const provider = new RetryableLLMProviderStub(async () => {
				callCount++
				return Ok(createSuccessResponse('First attempt success'))
			})

			const result = await provider.inferenceWithRetry(createRequest())

			expect(isOk(result)).toBe(true)
			expect(callCount).toBe(1)
			expect(provider.getSleepHistory()).toHaveLength(0)
			if (isOk(result)) {
				expect(result.value.content).toBe('First attempt success')
			}
		})
	})

	describe('retry options', () => {
		test('respects maxAttempts limit', async () => {
			let callCount = 0
			const provider = new RetryableLLMProviderStub(async () => {
				callCount++
				return Err({ type: 'rate_limit', message: 'Rate limit exceeded' })
			})

			const result = await provider.inferenceWithRetry(createRequest(), {
				maxAttempts: 3,
			})

			expect(isErr(result)).toBe(true)
			expect(callCount).toBe(3)
			if (isErr(result)) {
				expect(result.error.type).toBe('rate_limit')
			}
		})

		test('succeeds after multiple retries', async () => {
			let callCount = 0
			const provider = new RetryableLLMProviderStub(async () => {
				callCount++
				if (callCount < 3) {
					return Err({ type: 'server_error', message: 'Server error' })
				}
				return Ok(createSuccessResponse('Third attempt success'))
			})

			const result = await provider.inferenceWithRetry(createRequest(), {
				maxAttempts: 5,
			})

			expect(isOk(result)).toBe(true)
			expect(callCount).toBe(3)
			if (isOk(result)) {
				expect(result.value.content).toBe('Third attempt success')
			}
		})
	})

	describe('exponential backoff', () => {
		test('calculates exponential delays', () => {
			const provider = new RetryableLLMProviderStub(async () => Ok(createSuccessResponse()))
			const opts: Required<RetryOptions> = {
				maxAttempts: 10,
				baseDelayMs: 1000,
				maxDelayMs: 60000,
			}
			const error: LLMError = { type: 'rate_limit', message: 'Rate limit' }

			// attempt 1: 1000 * 2^0 = 1000
			expect(provider.calculateDelayForTest(1, error, opts)).toBe(1000)

			// attempt 2: 1000 * 2^1 = 2000
			expect(provider.calculateDelayForTest(2, error, opts)).toBe(2000)

			// attempt 3: 1000 * 2^2 = 4000
			expect(provider.calculateDelayForTest(3, error, opts)).toBe(4000)

			// attempt 4: 1000 * 2^3 = 8000
			expect(provider.calculateDelayForTest(4, error, opts)).toBe(8000)

			// attempt 5: 1000 * 2^4 = 16000
			expect(provider.calculateDelayForTest(5, error, opts)).toBe(16000)
		})

		test('respects maxDelayMs cap', () => {
			const provider = new RetryableLLMProviderStub(async () => Ok(createSuccessResponse()))
			const opts: Required<RetryOptions> = {
				maxAttempts: 10,
				baseDelayMs: 1000,
				maxDelayMs: 10000,
			}
			const error: LLMError = { type: 'rate_limit', message: 'Rate limit' }

			// attempt 5: 1000 * 2^4 = 16000, but capped at 10000
			expect(provider.calculateDelayForTest(5, error, opts)).toBe(10000)

			// attempt 10: would be huge, but capped at 10000
			expect(provider.calculateDelayForTest(10, error, opts)).toBe(10000)
		})

		test('uses retry-after header when available', () => {
			const provider = new RetryableLLMProviderStub(async () => Ok(createSuccessResponse()))
			const opts: Required<RetryOptions> = {
				maxAttempts: 10,
				baseDelayMs: 1000,
				maxDelayMs: 60000,
			}
			const error: LLMError = {
				type: 'rate_limit',
				message: 'Rate limit',
				retryAfterMs: 5000,
			}

			// Should use retry-after value
			expect(provider.calculateDelayForTest(1, error, opts)).toBe(5000)
			expect(provider.calculateDelayForTest(5, error, opts)).toBe(5000)
		})

		test('caps retry-after at maxDelayMs', () => {
			const provider = new RetryableLLMProviderStub(async () => Ok(createSuccessResponse()))
			const opts: Required<RetryOptions> = {
				maxAttempts: 10,
				baseDelayMs: 1000,
				maxDelayMs: 30000,
			}
			const error: LLMError = {
				type: 'rate_limit',
				message: 'Rate limit',
				retryAfterMs: 120000, // 2 minutes
			}

			// Should be capped at maxDelayMs
			expect(provider.calculateDelayForTest(1, error, opts)).toBe(30000)
		})
	})

	describe('logging', () => {
		test('logs retry attempts', async () => {
			const warnCalls: unknown[] = []
			const mockLogger: Logger = {
				level: 'debug',
				info: () => {},
				warn: (...args: unknown[]) => {
					warnCalls.push(args)
				},
				error: () => {},
				debug: () => {},
				child: () => mockLogger,
			}

			let callCount = 0
			const provider = new RetryableLLMProviderStub(
				async () => {
					callCount++
					if (callCount < 3) {
						return Err({ type: 'rate_limit', message: 'Rate limit exceeded' })
					}
					return Ok(createSuccessResponse())
				},
				mockLogger,
			)

			await provider.inferenceWithRetry(createRequest(), { maxAttempts: 5 })

			expect(warnCalls).toHaveLength(2) // 2 retries before success
			expect(warnCalls[0]).toContain('LLM inference failed, retrying')
		})
	})

	describe('default retry options', () => {
		test('uses default values when options not provided', async () => {
			let callCount = 0
			const provider = new RetryableLLMProviderStub(async () => {
				callCount++
				if (callCount < 2) {
					return Err({ type: 'network_error', message: 'Network error' })
				}
				return Ok(createSuccessResponse())
			})

			const result = await provider.inferenceWithRetry(createRequest())

			expect(isOk(result)).toBe(true)
			expect(callCount).toBe(2)

			// Check that sleep was called with approximately baseDelayMs (1000) + jitter
			const sleepHistory = provider.getSleepHistory()
			expect(sleepHistory).toHaveLength(1)
			expect(sleepHistory[0]).toBeGreaterThanOrEqual(1000)
			expect(sleepHistory[0]).toBeLessThanOrEqual(1300) // 1000 + 30% jitter
		})
	})

	describe('mixed error types', () => {
		test('retries retryable errors then stops on non-retryable', async () => {
			let callCount = 0
			const provider = new RetryableLLMProviderStub(async () => {
				callCount++
				if (callCount === 1) {
					return Err({ type: 'rate_limit', message: 'Rate limit' })
				}
				if (callCount === 2) {
					return Err({ type: 'network_error', message: 'Network error' })
				}
				// Third call returns non-retryable error
				return Err({ type: 'invalid_request', message: 'Bad request' })
			})

			const result = await provider.inferenceWithRetry(createRequest(), {
				maxAttempts: 10,
			})

			expect(isErr(result)).toBe(true)
			expect(callCount).toBe(3)
			if (isErr(result)) {
				expect(result.error.type).toBe('invalid_request')
			}
		})
	})
})

describe('OpenRouterProvider request timeout', () => {
	type ProviderFetch = NonNullable<OpenRouterConfig['fetch']>

	const abortError = () => {
		const error = new Error('aborted')
		error.name = 'AbortError'
		return error
	}

	const stallingProvider = (timeout: number, deferAbortRejection = false) => {
		let markFetchCalled = () => {}
		const fetchCalled = new Promise<void>((resolve) => {
			markFetchCalled = resolve
		})
		let releaseRejection = () => {}
		const fetchFn: ProviderFetch = (_input, init) => {
			markFetchCalled()
			return new Promise<Response>((_resolve, reject) => {
				const rejectAbort = () => reject(abortError())
				if (init?.signal?.aborted) {
					rejectAbort()
					return
				}
				init?.signal?.addEventListener('abort', () => {
					if (deferAbortRejection) {
						releaseRejection = rejectAbort
					} else {
						rejectAbort()
					}
				}, { once: true })
			})
		}
		const provider = new OpenRouterProvider({
			apiKey: 'test-key',
			timeout,
			imageProcessor: { resolveContent: async (content) => content },
			fetch: fetchFn,
		})
		return { provider, fetchCalled, releaseRejection: () => releaseRejection() }
	}

	const bodyStallingProvider = (timeout: number, status: number) => {
		let markBodyReadStarted = () => {}
		const bodyReadStarted = new Promise<void>((resolve) => {
			markBodyReadStarted = resolve
		})
		let releaseBodyFailure = () => {}
		const fetchFn: ProviderFetch = (_input, init) => {
			const bodyResult = new Promise<never>((_resolve, reject) => {
				const rejectAbort = () => reject(abortError())
				releaseBodyFailure = () => reject(new Error('body failed'))
				if (init?.signal?.aborted) {
					rejectAbort()
				} else {
					init?.signal?.addEventListener('abort', rejectAbort, { once: true })
				}
			})
			class StallingResponse extends Response {
				override readonly text = (): Promise<string> => {
					markBodyReadStarted()
					return bodyResult
				}

				override readonly json = <T = unknown>(): Promise<T> => {
					markBodyReadStarted()
					return bodyResult
				}
			}
			return Promise.resolve(new StallingResponse(null, { status }))
		}
		const provider = new OpenRouterProvider({
			apiKey: 'test-key',
			timeout,
			imageProcessor: { resolveContent: async (content) => content },
			fetch: fetchFn,
		})
		return { provider, bodyReadStarted, releaseBodyFailure: () => releaseBodyFailure() }
	}

	const request = {
		messages: [LLMMessageFactory.user('hi')],
		model: ModelId('anthropic/claude-opus-4.6'),
		systemPrompt: '',
	}
	const fileStore = new SessionFileStore('/tmp/roj-openrouter-test', undefined, false, createNodeFileSystem(), 'session')
	const contextWith = (signal: AbortSignal): InferenceContext => ({
		sessionId: 'session-1',
		agentId: 'agent-1',
		signal,
		fileStore,
	})

	test('reports a stalled provider as timeout', async () => {
		const result = await stallingProvider(10).provider.inference(request)
		expect(result.ok).toBe(false)
		if (result.ok) return
		expect(result.error.type).toBe('timeout')
	})

	test('reports a caller cancel as aborted', async () => {
		const { provider, fetchCalled } = stallingProvider(60_000)
		const controller = new AbortController()
		const promise = provider.inference(request, contextWith(controller.signal))
		await fetchCalled
		controller.abort()
		const result = await promise
		expect(result.ok).toBe(false)
		if (result.ok) return
		expect(result.error.type).toBe('aborted')
	})

	test('reports an already-aborted caller as aborted', async () => {
		const { provider } = stallingProvider(60_000)
		const controller = new AbortController()
		controller.abort()
		const result = await provider.inference(request, contextWith(controller.signal))
		expect(result.ok).toBe(false)
		if (result.ok) return
		expect(result.error.type).toBe('aborted')
	})

	test('times out while consuming a success response body', async () => {
		const { provider, bodyReadStarted } = bodyStallingProvider(10, 200)
		const promise = provider.inference(request)
		await bodyReadStarted
		const result = await promise
		expect(result.ok).toBe(false)
		if (result.ok) return
		expect(result.error.type).toBe('timeout')
	})

	test('caller can cancel while consuming an error response body', async () => {
		const { provider, bodyReadStarted, releaseBodyFailure } = bodyStallingProvider(60_000, 429)
		const controller = new AbortController()
		const promise = provider.inference(request, contextWith(controller.signal))
		await bodyReadStarted
		controller.abort()
		releaseBodyFailure()
		const result = await promise
		expect(result.ok).toBe(false)
		if (result.ok) return
		expect(result.error.type).toBe('aborted')
	})

	test('caller cancellation remains the cause when timeout fires before fetch rejects', async () => {
		const { provider, fetchCalled, releaseRejection } = stallingProvider(40, true)
		const controller = new AbortController()
		const promise = provider.inference(request, contextWith(controller.signal))
		await fetchCalled
		controller.abort()
		await new Promise<void>((resolve) => setTimeout(resolve, 80))
		releaseRejection()
		const result = await promise
		expect(result.ok).toBe(false)
		if (result.ok) return
		expect(result.error.type).toBe('aborted')
	})
})

describe('OpenRouterProvider error response', () => {
	const API_KEY = 'sk-or-test-secret'
	const request = {
		messages: [LLMMessageFactory.user('hi')],
		model: ModelId('anthropic/claude-opus-4.6'),
		systemPrompt: '',
	}
	const respondingWith = (status: number, body: string) =>
		new OpenRouterProvider({
			apiKey: API_KEY,
			imageProcessor: { resolveContent: async (content) => content },
			fetch: async () => new Response(body, { status }),
		})
	const failWith = async (status: number, body: string): Promise<LLMError> => {
		const result = await respondingWith(status, body).inference(request)
		if (result.ok) throw new Error('expected the request to fail')
		return result.error
	}
	const upstream = JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'image exceeds 5 MB maximum' } })

	test('keeps the status and the error object with metadata.raw, and drops the rest of the body', async () => {
		const error = await failWith(400, JSON.stringify({
			error: { message: 'Provider returned error', code: 400, metadata: { raw: upstream, provider_name: 'Anthropic' } },
			user_id: 'user_123',
		}))

		expect(error.type).toBe('invalid_request')
		expect(error.message).toBe('Provider returned error')
		expect(error.providerError?.statusCode).toBe(400)
		const body = JSON.parse(error.providerError?.body ?? '')
		expect(body).toEqual({ message: 'Provider returned error', code: 400, metadata: { raw: upstream, provider_name: 'Anthropic' } })
	})

	test('truncates a long body', async () => {
		const raw = 'x'.repeat(10_000)
		const error = await failWith(400, JSON.stringify({ error: { message: 'Provider returned error', metadata: { raw } } }))

		const body = error.providerError?.body ?? ''
		expect(body.length).toBeLessThan(PROVIDER_ERROR_BODY_MAX_LENGTH + 40)
		expect(body.startsWith('{"message":"Provider returned error","metadata":{"raw":"xxx')).toBe(true)
		const omitted = JSON.stringify({ message: 'Provider returned error', metadata: { raw } }).length - PROVIDER_ERROR_BODY_MAX_LENGTH
		expect(body.endsWith(`… [${omitted} more characters]`)).toBe(true)
	})

	test('does not split a surrogate pair when it truncates', async () => {
		// One ASCII character shifts the pairs so that the cut falls between the halves of one.
		const error = await failWith(502, `a${'😀'.repeat(PROVIDER_ERROR_BODY_MAX_LENGTH)}`)

		const body = error.providerError?.body ?? ''
		expect(() => encodeURIComponent(body)).not.toThrow()
		expect(body.startsWith(`a${'😀'.repeat(1023)}… [`)).toBe(true)
	})

	test('keeps a body that is not JSON as it is, and as the message', async () => {
		const error = await failWith(502, '<html>Bad gateway</html>')

		expect(error.type).toBe('server_error')
		expect(error.message).toBe('<html>Bad gateway</html>')
		expect(error.providerError).toEqual({ statusCode: 502, body: '<html>Bad gateway</html>' })
	})

	test('drops the metadata that quotes the prompt, and keeps the rest', async () => {
		const error = await failWith(403, JSON.stringify({
			error: { message: 'Input was flagged', code: 403, metadata: { reasons: ['harassment'], flagged_input: 'part of the prompt', provider_name: 'OpenAI' } },
		}))

		expect(JSON.parse(error.providerError?.body ?? '')).toEqual({
			message: 'Input was flagged',
			code: 403,
			metadata: { reasons: ['harassment'], provider_name: 'OpenAI' },
		})
	})

	test('never keeps the API key', async () => {
		const error = await failWith(401, JSON.stringify({ error: { message: `Invalid key ${API_KEY}` } }))

		expect(error.providerError?.body).not.toContain(API_KEY)
		expect(error.providerError?.body).toContain('[redacted]')
		expect(error.message).toBe('Invalid key [redacted]')
	})

	test('ends up in the inference_failed event next to the unchanged message', async () => {
		const openRouter = respondingWith(400, JSON.stringify({ error: { message: 'Provider returned error', metadata: { raw: upstream } } }))
		const harness = new TestHarness({
			presets: [createTestPreset()],
			llmProvider: new MockLLMProvider(async (inferenceRequest) => {
				const result = await openRouter.inference(inferenceRequest)
				if (!result.ok) throw result.error
				return result.value
			}),
		})
		const session = await harness.createSession('test')
		await session.sendMessage('hi')
		const deadline = Date.now() + 2_000
		while ((await session.getEventsByType(llmEvents, 'inference_failed')).length === 0 && Date.now() < deadline) await Bun.sleep(5)

		const failed = await session.getEventsByType(llmEvents, 'inference_failed')
		expect(failed).toHaveLength(1)
		expect(failed[0].error).toBe('Provider returned error')
		expect(failed[0].providerError?.statusCode).toBe(400)
		expect(failed[0].providerError?.body).toContain('image exceeds 5 MB maximum')

		await harness.shutdown()
	})

	test('keeps the body of a retryable failure once per episode, not on every error-resume cycle', async () => {
		let calls = 0
		const outage: LLMError = { type: 'server_error', message: 'Bad gateway', retryAfterMs: 1, providerError: { statusCode: 502, body: '<html>Bad gateway</html>' } }
		const preset = createTestPreset()
		preset.orchestrator.errorResumeBackoff = { baseDelayMs: 1, maxDelayMs: 1 }
		const harness = new TestHarness({
			presets: [preset],
			// Two error-resume cycles of five attempts each, then the provider is back.
			llmProvider: new MockLLMProvider(() => {
				calls++
				if (calls <= 10) throw outage
				return { content: 'Recovered', toolCalls: [], finishReason: 'stop', metrics: MockLLMProvider.defaultMetrics() }
			}),
		})
		const session = await harness.createSession('test')
		await session.sendAndWaitForIdle('hi', { timeoutMs: 10_000 })

		const failed = await session.getEventsByType(llmEvents, 'inference_failed')
		expect(failed.map((e) => e.providerError?.statusCode)).toEqual([502, undefined])

		await harness.shutdown()
	})
})

describe('OpenRouterProvider base URL', () => {
	const request = {
		messages: [LLMMessageFactory.user('hi')],
		model: ModelId('anthropic/claude-opus-4.6'),
		systemPrompt: '',
	}
	const calledUrl = async (baseUrl: string | undefined): Promise<string> => {
		const urls: string[] = []
		const provider = new OpenRouterProvider({
			apiKey: 'test-key',
			baseUrl,
			imageProcessor: { resolveContent: async (content) => content },
			fetch: async (input) => {
				urls.push(String(input))
				return Response.json({
					id: 'gen-1',
					model: 'anthropic/claude-opus-4.6',
					choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
					usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
				})
			},
		})
		const result = await provider.inference(request)
		expect(result.ok).toBe(true)
		return urls[0] ?? ''
	}

	test('calls the global endpoint by default', async () => {
		expect(await calledUrl(undefined)).toBe('https://openrouter.ai/api/v1/chat/completions')
	})

	test('calls the configured regional endpoint, with or without a trailing slash', async () => {
		expect(await calledUrl('https://eu.openrouter.ai/api/v1')).toBe('https://eu.openrouter.ai/api/v1/chat/completions')
		expect(await calledUrl('https://eu.openrouter.ai/api/v1/')).toBe('https://eu.openrouter.ai/api/v1/chat/completions')
	})
})
