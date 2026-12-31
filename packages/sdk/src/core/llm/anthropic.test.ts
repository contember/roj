import { describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { LLMMessage } from '~/core/agents/state.js'
import { isRetryableLLMError } from '~/core/agents/retry.js'
import { ModelId } from '~/core/llm/schema.js'
import { ToolCallId } from '~/core/tools/schema.js'
import { type AnthropicConfig, AnthropicProvider } from './anthropic.js'
import { applyCacheBreakpoint } from './cache-breakpoints.js'
import { SessionFileStore } from '~/core/file-store/file-store.js'
import { createNodeFileSystem } from '~/testing/node-platform.js'
import type { InferenceContext, RawInferenceRequest } from './provider.js'
import { LLMMessageFactory, mapProviderError } from './provider.js'

// ============================================================================
// Helpers — access private methods via prototype for testing
// ============================================================================

const createProvider = () =>
	new AnthropicProvider({
		apiKey: 'test-key',
		imageProcessor: {
			resolveContent: async (content) => content,
		},
	})

// Access private methods for unit testing the mapping logic
const provider = createProvider()
const mapMessage = (provider as any).mapMessage.bind(provider) as (msg: LLMMessage) => Promise<{ role: string; content: unknown }>
const mergeConsecutiveMessages = (provider as any).mergeConsecutiveMessages.bind(provider) as (
	msgs: { role: string; content: unknown }[],
) => { role: string; content: unknown }[]
const mapStopReason = (provider as any).mapStopReason.bind(provider) as (reason: string | null) => string

// ============================================================================
// Message Mapping
// ============================================================================

describe('AnthropicProvider message mapping', () => {
	test('maps user message with string content', async () => {
		const result = await mapMessage({ role: 'user', content: 'Hello' })
		expect(result).toEqual({ role: 'user', content: 'Hello' })
	})

	test('maps user message with multimodal content', async () => {
		const result = await mapMessage({
			role: 'user',
			content: [
				{ type: 'text', text: 'Look at this image' },
				{ type: 'image_url', imageUrl: { url: 'data:image/png;base64,abc123' } },
			],
		})
		expect(result).toEqual({
			role: 'user',
			content: [
				{ type: 'text', text: 'Look at this image' },
				{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'abc123' } },
			],
		})
	})

	test('maps user message with HTTP image URL', async () => {
		const result = await mapMessage({
			role: 'user',
			content: [
				{ type: 'image_url', imageUrl: { url: 'https://example.com/img.jpg' } },
			],
		})
		expect(result).toEqual({
			role: 'user',
			content: [
				{ type: 'image', source: { type: 'url', url: 'https://example.com/img.jpg' } },
			],
		})
	})

	test('maps assistant message with content only', async () => {
		const result = await mapMessage({ role: 'assistant', content: 'Hello back' })
		expect(result).toEqual({
			role: 'assistant',
			content: [{ type: 'text', text: 'Hello back' }],
		})
	})

	test('maps assistant message with tool calls', async () => {
		const result = await mapMessage({
			role: 'assistant',
			content: 'Let me help',
			toolCalls: [{ id: ToolCallId('tc_1'), name: 'search', input: { query: 'test' } }],
		})
		expect(result).toEqual({
			role: 'assistant',
			content: [
				{ type: 'text', text: 'Let me help' },
				{ type: 'tool_use', id: 'tc_1', name: 'search', input: { query: 'test' } },
			],
		})
	})

	test('maps assistant message with empty content and tool calls', async () => {
		const result = await mapMessage({
			role: 'assistant',
			content: '',
			toolCalls: [{ id: ToolCallId('tc_1'), name: 'search', input: { query: 'test' } }],
		})
		expect(result).toEqual({
			role: 'assistant',
			content: [
				{ type: 'tool_use', id: 'tc_1', name: 'search', input: { query: 'test' } },
			],
		})
	})

	test('maps tool result to user role with tool_result block', async () => {
		const result = await mapMessage({
			role: 'tool',
			content: 'result data',
			toolCallId: ToolCallId('tc_1'),
		})
		expect(result).toEqual({
			role: 'user',
			content: [{ type: 'tool_result', tool_use_id: 'tc_1', content: 'result data' }],
		})
	})

	test('maps tool error result with ERROR prefix', async () => {
		const result = await mapMessage({
			role: 'tool',
			content: 'something failed',
			toolCallId: ToolCallId('tc_1'),
			isError: true,
		})
		expect(result).toEqual({
			role: 'user',
			content: [{ type: 'tool_result', tool_use_id: 'tc_1', content: '[ERROR] something failed' }],
		})
	})

	test('maps system message to user with [System] prefix', async () => {
		const result = await mapMessage({ role: 'system', content: 'Context information' })
		expect(result).toEqual({
			role: 'user',
			content: [{ type: 'text', text: '[System] Context information' }],
		})
	})
})

// ============================================================================
// Message Alternation
// ============================================================================

describe('AnthropicProvider message alternation', () => {
	test('merges consecutive user messages', () => {
		const messages = [
			{ role: 'user' as const, content: 'Hello' },
			{ role: 'user' as const, content: 'How are you?' },
		]
		const result = mergeConsecutiveMessages(messages)
		expect(result).toEqual([{
			role: 'user',
			content: [
				{ type: 'text', text: 'Hello' },
				{ type: 'text', text: 'How are you?' },
			],
		}])
	})

	test('merges consecutive user messages with mixed content types', () => {
		const messages = [
			{ role: 'user' as const, content: [{ type: 'tool_result' as const, tool_use_id: 'tc_1', content: 'result1' }] },
			{ role: 'user' as const, content: [{ type: 'tool_result' as const, tool_use_id: 'tc_2', content: 'result2' }] },
		]
		const result = mergeConsecutiveMessages(messages)
		expect(result).toHaveLength(1)
		expect(result[0].role).toBe('user')
		expect(Array.isArray(result[0].content)).toBe(true)
		expect((result[0].content as any[]).length).toBe(2)
	})

	test('does not merge messages with different roles', () => {
		const messages = [
			{ role: 'user' as const, content: 'Hello' },
			{ role: 'assistant' as const, content: 'Hi' },
			{ role: 'user' as const, content: 'How are you?' },
		]
		const result = mergeConsecutiveMessages(messages)
		expect(result).toHaveLength(3)
	})

	test('handles empty input', () => {
		expect(mergeConsecutiveMessages([])).toEqual([])
	})
})

// ============================================================================
// Cache Breakpoints
// ============================================================================

describe('applyCacheBreakpoint (shared helper)', () => {
	test('marks the last message when uncachedSuffixCount is 0', () => {
		const messages: LLMMessage[] = [
			{ role: 'user', content: 'Hello' },
			{ role: 'assistant', content: 'Hi' },
			{ role: 'user', content: 'Question' },
		]
		const result = applyCacheBreakpoint(messages, 0)
		expect(result[2].cacheControl).toEqual({ type: 'ephemeral' })
		expect(result[0].cacheControl).toBeUndefined()
		expect(result[1].cacheControl).toBeUndefined()
	})

	test('marks second-to-last when uncachedSuffixCount is 1', () => {
		const messages: LLMMessage[] = [
			{ role: 'user', content: 'Hello' },
			{ role: 'assistant', content: 'Hi' },
			{ role: 'user', content: 'Question' },
		]
		const result = applyCacheBreakpoint(messages, 1)
		expect(result[1].cacheControl).toEqual({ type: 'ephemeral' })
		expect(result[2].cacheControl).toBeUndefined()
	})

	test('no-op when suffix exceeds message count', () => {
		const messages: LLMMessage[] = [{ role: 'user', content: 'Hello' }]
		const result = applyCacheBreakpoint(messages, 5)
		expect(result[0].cacheControl).toBeUndefined()
	})
})

describe('AnthropicProvider cache breakpoint placement', () => {
	test('adds cache_control to last block of flagged user string message', async () => {
		const result = await mapMessage({
			role: 'user',
			content: 'Hello',
			cacheControl: { type: 'ephemeral' },
		})
		expect(Array.isArray(result.content)).toBe(true)
		const content = result.content as Array<{ type: string; cache_control?: unknown }>
		expect(content[content.length - 1].cache_control).toEqual({ type: 'ephemeral' })
	})

	test('adds cache_control to outer tool_result block (not inner content)', async () => {
		const result = await mapMessage({
			role: 'tool',
			content: 'result data',
			toolCallId: ToolCallId('tc_1'),
			cacheControl: { type: 'ephemeral' },
		})
		const content = result.content as Array<{ type: string; cache_control?: unknown }>
		expect(content).toHaveLength(1)
		expect(content[0].type).toBe('tool_result')
		expect(content[0].cache_control).toEqual({ type: 'ephemeral' })
	})

	test('adds cache_control to last block of assistant with text + tool_use', async () => {
		const result = await mapMessage({
			role: 'assistant',
			content: 'Let me help',
			toolCalls: [{ id: ToolCallId('tc_1'), name: 'search', input: { query: 'test' } }],
			cacheControl: { type: 'ephemeral' },
		})
		const content = result.content as Array<{ type: string; cache_control?: unknown }>
		// Last block is the tool_use — that's where cache_control must land
		expect(content[content.length - 1].type).toBe('tool_use')
		expect(content[content.length - 1].cache_control).toEqual({ type: 'ephemeral' })
	})

	test('no cache_control on messages without flag', async () => {
		const result = await mapMessage({ role: 'user', content: 'Hello' })
		expect(result).toEqual({ role: 'user', content: 'Hello' })
	})
})

// ============================================================================
// End-to-end buildHttpRequest with cache breakpoints
// ============================================================================
//
// Covers the bug scenarios that the old provider-level `applyCacheBreakpoints`
// silently no-op'd on: pure tool_result target, assistant with tool_use last,
// and the agent-side pipeline (applyCacheBreakpoint + mergeConsecutiveMessages).

type AnyBlock = { type: string; cache_control?: { type: 'ephemeral' }; [key: string]: unknown }
type AnthropicMessage = { role: string; content: AnyBlock[] }

const testModel = ModelId('claude-haiku-4-5-20251001')

const buildRequest = (messages: LLMMessage[]): RawInferenceRequest => ({
	model: testModel,
	systemPrompt: 'You are helpful.',
	messages,
})

const getBodyMessages = (body: unknown): AnthropicMessage[] => {
	const b = body as { messages: AnthropicMessage[] }
	return b.messages
}

describe('AnthropicProvider buildHttpRequest cache placement', () => {
	test('pure tool_result target: cache_control lands on outer tool_result block', async () => {
		const messages = applyCacheBreakpoint([
			{ role: 'user', content: 'What is the weather?' },
			{
				role: 'assistant',
				content: '',
				toolCalls: [{ id: ToolCallId('call_1'), name: 'get_weather', input: { city: 'Prague' } }],
			},
			{ role: 'tool', toolCallId: ToolCallId('call_1'), content: 'Sunny, 22°C' },
		], 0)

		const http = await createProvider().buildHttpRequest(buildRequest(messages))
		const msgs = getBodyMessages(http.body)

		// Last message is the merged user containing the tool_result
		const last = msgs[msgs.length - 1]
		expect(last.role).toBe('user')
		expect(Array.isArray(last.content)).toBe(true)
		const lastBlock = last.content[last.content.length - 1]
		expect(lastBlock.type).toBe('tool_result')
		expect(lastBlock.cache_control).toEqual({ type: 'ephemeral' })
	})

	test('consecutive tool_results merged: cache_control lands on LAST merged tool_result', async () => {
		const messages = applyCacheBreakpoint([
			{ role: 'user', content: 'Check two cities' },
			{
				role: 'assistant',
				content: '',
				toolCalls: [
					{ id: ToolCallId('call_1'), name: 'get_weather', input: { city: 'Prague' } },
					{ id: ToolCallId('call_2'), name: 'get_weather', input: { city: 'London' } },
				],
			},
			{ role: 'tool', toolCallId: ToolCallId('call_1'), content: 'Sunny' },
			{ role: 'tool', toolCallId: ToolCallId('call_2'), content: 'Rainy' },
		], 0)

		const http = await createProvider().buildHttpRequest(buildRequest(messages))
		const msgs = getBodyMessages(http.body)

		const last = msgs[msgs.length - 1]
		expect(last.role).toBe('user')
		// Two tool_results merged into one user message
		expect(last.content.length).toBe(2)
		expect(last.content[0].type).toBe('tool_result')
		expect(last.content[1].type).toBe('tool_result')
		expect(last.content[0].cache_control).toBeUndefined()
		// cache_control is on the LAST tool_result (the target message's block after merge)
		expect(last.content[1].cache_control).toEqual({ type: 'ephemeral' })
	})

	test('assistant [text, tool_use, tool_use] target: cache_control lands on LAST tool_use', async () => {
		const messages = applyCacheBreakpoint([
			{ role: 'user', content: 'Check weather and search' },
			{
				role: 'assistant',
				content: 'Let me check both',
				toolCalls: [
					{ id: ToolCallId('call_1'), name: 'get_weather', input: { city: 'Prague' } },
					{ id: ToolCallId('call_2'), name: 'search', input: { query: 'weather' } },
				],
			},
			{ role: 'tool', toolCallId: ToolCallId('call_1'), content: 'Sunny' },
			{ role: 'tool', toolCallId: ToolCallId('call_2'), content: 'Found results' },
		], 2)

		const http = await createProvider().buildHttpRequest(buildRequest(messages))
		const msgs = getBodyMessages(http.body)

		const assistant = msgs[msgs.length - 2]
		expect(assistant.role).toBe('assistant')
		expect(assistant.content.length).toBe(3) // text + 2 tool_use
		expect(assistant.content[0].type).toBe('text')
		expect(assistant.content[0].cache_control).toBeUndefined()
		expect(assistant.content[1].type).toBe('tool_use')
		expect(assistant.content[1].cache_control).toBeUndefined()
		// cache_control lands on the LAST block (last tool_use), not the first text block
		expect(assistant.content[2].type).toBe('tool_use')
		expect(assistant.content[2].cache_control).toEqual({ type: 'ephemeral' })
	})

	test('ephemeral suffix: breakpoint at idx-1, ephemeral user merges after as uncached suffix', async () => {
		const history: LLMMessage[] = [
			{ role: 'user', content: 'Initial question' },
			{
				role: 'assistant',
				content: '',
				toolCalls: [{ id: ToolCallId('call_1'), name: 'get_weather', input: { city: 'Prague' } }],
			},
			{ role: 'tool', toolCallId: ToolCallId('call_1'), content: 'Sunny' },
			// simulate agent.ts pushing ephemeral session context last
			{ role: 'user', content: '<session-context>plugin status</session-context>' },
		]
		const messages = applyCacheBreakpoint(history, 1) // uncachedSuffixCount = 1 (ephemeral tail)

		const http = await createProvider().buildHttpRequest(buildRequest(messages))
		const msgs = getBodyMessages(http.body)

		// mergeConsecutiveMessages folds the tool_result and ephemeral into one user message
		const last = msgs[msgs.length - 1]
		expect(last.role).toBe('user')
		// Content: [tool_result (cached), text (ephemeral, uncached)]
		expect(last.content.length).toBe(2)
		expect(last.content[0].type).toBe('tool_result')
		expect(last.content[0].cache_control).toEqual({ type: 'ephemeral' })
		expect(last.content[1].type).toBe('text')
		// Ephemeral comes AFTER the cache checkpoint, so it's fresh each call
		expect(last.content[1].cache_control).toBeUndefined()
	})

	test('stable prefix + tail: TWO cache_control blocks survive into the HTTP body', async () => {
		// Mirrors the agent flow: an immutable preamble followed by a churning
		// conversation tail. applyCacheBreakpoint with cachedPrefixCount marks
		// BOTH the last preamble message and the tail — both must reach the wire.
		// Roles alternate so mergeConsecutiveMessages doesn't fold them together.
		const messages = applyCacheBreakpoint(
			[
				{ role: 'user', content: 'preamble part A' },
				{ role: 'assistant', content: 'preamble part B' }, // last preamble msg → prefix breakpoint
				{ role: 'user', content: 'conversation turn' },
				{ role: 'assistant', content: 'tail reply' }, // tail breakpoint
				{ role: 'user', content: 'tail continuation' },
			],
			1, // one uncached user suffix → tailIdx = 3
			undefined,
			2, // cachedPrefixCount → prefixIdx = 1
		)

		const http = await createProvider().buildHttpRequest(buildRequest(messages))
		const msgs = getBodyMessages(http.body)

		expect(msgs.length).toBe(5)
		// Prefix breakpoint on the last preamble message
		const prefix = msgs[1]
		expect(prefix.role).toBe('assistant')
		expect(prefix.content[prefix.content.length - 1].cache_control).toEqual({ type: 'ephemeral' })
		// Tail breakpoint on the final message
		const tail = msgs[3]
		expect(tail.role).toBe('assistant')
		expect(tail.content[tail.content.length - 1].cache_control).toEqual({ type: 'ephemeral' })
		// Messages between the two breakpoints stay uncached
		expect(msgs[0].content[msgs[0].content.length - 1].cache_control).toBeUndefined()
		expect(msgs[2].content[msgs[2].content.length - 1].cache_control).toBeUndefined()
	})

	test('no flag on any message: only system prompt has cache_control', async () => {
		const http = await createProvider().buildHttpRequest(buildRequest([
			{ role: 'user', content: 'What is 2+2?' },
			{ role: 'assistant', content: '4' },
			{ role: 'user', content: 'And 3+3?' },
		]))
		const msgs = getBodyMessages(http.body)

		for (const msg of msgs) {
			for (const block of msg.content) {
				expect(block.cache_control).toBeUndefined()
			}
		}
		// System still has cache_control (hardcoded in provider)
		const system = (http.body as { system: AnyBlock[] }).system
		expect(system[0].cache_control).toEqual({ type: 'ephemeral' })
	})
})

// ============================================================================
// Stop Reason Mapping
// ============================================================================

describe('AnthropicProvider stop reason mapping', () => {
	test('maps end_turn to stop', () => {
		expect(mapStopReason('end_turn')).toBe('stop')
	})

	test('maps tool_use to tool_calls', () => {
		expect(mapStopReason('tool_use')).toBe('tool_calls')
	})

	test('maps max_tokens to length', () => {
		expect(mapStopReason('max_tokens')).toBe('length')
	})

	test('maps null to stop', () => {
		expect(mapStopReason(null)).toBe('stop')
	})

	test('maps unknown reason to stop', () => {
		expect(mapStopReason('something_new')).toBe('stop')
	})
})

// ============================================================================
// Error Mapping
// ============================================================================

describe('provider error mapping', () => {
	const abortError = () => {
		const err = new Error('aborted')
		err.name = 'AbortError'
		return err
	}

	test('maps a caller-initiated AbortError to aborted', () => {
		expect(mapProviderError(abortError()).type).toBe('aborted')
	})

	test('maps the same AbortError to timeout when our timeout fired', () => {
		const result = mapProviderError(abortError(), { timedOut: true })
		expect(result.type).toBe('timeout')
		expect(isRetryableLLMError(result)).toBe(true)
	})

	test('an aborted request stays non-retryable', () => {
		expect(isRetryableLLMError(mapProviderError(abortError()))).toBe(false)
	})

	test('maps unknown error to network_error', () => {
		const result = mapProviderError(new Error('something'))
		expect(result.type).toBe('network_error')
		expect(result.message).toBe('something')
	})

	test('maps string error', () => {
		const result = mapProviderError('boom')
		expect(result.type).toBe('network_error')
		expect(result.message).toBe('boom')
	})
})

describe('AnthropicProvider request timeout', () => {
	type ProviderFetch = NonNullable<AnthropicConfig['fetch']>

	const abortError = () => {
		const error = new Error('aborted')
		error.name = 'AbortError'
		return error
	}

	/** Provider whose fetch never settles on its own — only the abort signal ends it. */
	const stallingProvider = (timeout: number, deferAbortRejection = false) => {
		let onFetchCalled: () => void
		const fetchCalled = new Promise<void>((resolve) => {
			onFetchCalled = resolve
		})
		let releaseRejection = () => {}
		const fetchFn: ProviderFetch = (_input, init) => {
			onFetchCalled()
			return new Promise((_resolve, reject) => {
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
		const provider = new AnthropicProvider({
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
		const provider = new AnthropicProvider({
			apiKey: 'test-key',
			timeout,
			imageProcessor: { resolveContent: async (content) => content },
			fetch: fetchFn,
		})
		return { provider, bodyReadStarted, releaseBodyFailure: () => releaseBodyFailure() }
	}

	const request = { messages: [LLMMessageFactory.user('hi')], model: ModelId('claude-opus-4-6'), systemPrompt: '' }
	// Never touched — a plain-text message resolves no file:// URLs — but the type requires it.
	const fileStore = new SessionFileStore('/tmp/roj-anthropic-test', undefined, false, createNodeFileSystem(), 'session')
	const contextWith = (signal: AbortSignal): InferenceContext => ({
		sessionId: 'session-1',
		agentId: 'agent-1',
		signal,
		fileStore,
	})

	test('reports a stalled provider as timeout, not aborted', async () => {
		const result = await stallingProvider(10).provider.inference(request)
		expect(result.ok).toBe(false)
		if (result.ok) return
		expect(result.error.type).toBe('timeout')
		expect(isRetryableLLMError(result.error)).toBe(true)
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

// ============================================================================
// Model Routing (canHandle / normalizeModel)
// ============================================================================

describe('AnthropicProvider model routing', () => {
	test('handles anthropic/ prefixed models', () => {
		expect(provider.canHandle('anthropic/claude-sonnet-4.5')).toBe(true)
		expect(provider.canHandle('anthropic/claude-haiku-4.5')).toBe(true)
		expect(provider.canHandle('anthropic/claude-3.5-haiku')).toBe(true)
	})

	test('handles claude- prefixed models without vendor prefix', () => {
		expect(provider.canHandle('claude-sonnet-4-5-20250514')).toBe(true)
		expect(provider.canHandle('claude-3-5-haiku-20241022')).toBe(true)
	})

	test('does not handle non-Anthropic models', () => {
		expect(provider.canHandle('openai/gpt-4o')).toBe(false)
		expect(provider.canHandle('google/gemini-pro')).toBe(false)
		expect(provider.canHandle('meta-llama/llama-3')).toBe(false)
	})

	test('strips anthropic/ prefix and converts dots to dashes', () => {
		expect(provider.normalizeModel('anthropic/claude-opus-4.6')).toBe('claude-opus-4-6')
		expect(provider.normalizeModel('anthropic/claude-sonnet-4.5')).toBe('claude-sonnet-4-5')
		expect(provider.normalizeModel('anthropic/claude-haiku-4.5')).toBe('claude-haiku-4-5')
	})

	test('converts dots to dashes without prefix', () => {
		expect(provider.normalizeModel('claude-opus-4.6')).toBe('claude-opus-4-6')
	})

	test('keeps model ID as-is when already in Anthropic format', () => {
		expect(provider.normalizeModel('claude-sonnet-4-5-20250514')).toBe('claude-sonnet-4-5-20250514')
		expect(provider.normalizeModel('claude-opus-4-6')).toBe('claude-opus-4-6')
	})
})

// ============================================================================
// PDF documents
// ============================================================================

describe('AnthropicProvider document mapping', () => {
	const pdf = { mediaType: 'application/pdf' as const, data: 'JVBERi0xLjQK', filename: 'scan.pdf' }
	const documentBlock = { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: 'JVBERi0xLjQK' }, title: 'scan.pdf' }

	test('maps a user document to a base64 document block', async () => {
		const http = await createProvider().buildHttpRequest(buildRequest([{
			role: 'user',
			content: [{ type: 'document', document: pdf }, { type: 'text', text: 'Transcribe it.' }],
		}]))

		expect(http.body).toMatchObject({
			messages: [{ role: 'user', content: [documentBlock, { type: 'text', text: 'Transcribe it.' }] }],
		})
	})

	test('a document without a filename gets no title', async () => {
		const http = await createProvider().buildHttpRequest(buildRequest([{
			role: 'user',
			content: [{ type: 'document', document: { mediaType: 'application/pdf', data: 'JVBERi0xLjQK' } }],
		}]))

		expect(http.body).toMatchObject({
			messages: [{ content: [{ type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: 'JVBERi0xLjQK' } }] }],
		})
		expect(JSON.stringify(http.body)).not.toContain('"title"')
	})

	test('maps a document inside a tool result', async () => {
		const result = await mapMessage({
			role: 'tool',
			content: [{ type: 'document', document: pdf }],
			toolCallId: ToolCallId('tc_1'),
		})

		expect(result).toEqual({
			role: 'user',
			content: [{ type: 'tool_result', tool_use_id: 'tc_1', content: [documentBlock], is_error: undefined }],
		})
	})

	test('reads a stored document from the file store for every request', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'roj-anthropic-document-'))
		const path = '.documents/scan.pdf'
		mkdirSync(join(dir, '.documents'))
		writeFileSync(join(dir, path), Buffer.from('JVBERi0xLjQK', 'base64'))
		const context: InferenceContext = {
			sessionId: 'session-1',
			agentId: 'agent-1',
			fileStore: new SessionFileStore(dir, undefined, false, createNodeFileSystem()),
		}
		const request = buildRequest([{
			role: 'user',
			content: [{ type: 'document', document: { mediaType: 'application/pdf', path, byteLength: 9, filename: 'scan.pdf' } }],
		}])

		const first = await createProvider().buildHttpRequest(request, context)
		const second = await createProvider().buildHttpRequest(request, context)
		rmSync(dir, { recursive: true, force: true })

		expect(first.body).toMatchObject({ messages: [{ role: 'user', content: [documentBlock] }] })
		expect(second.body).toEqual(first.body)
	})

	test('a stored document without a file store to read it from is sent as a note', async () => {
		const http = await createProvider().buildHttpRequest(buildRequest([{
			role: 'user',
			content: [{ type: 'document', document: { mediaType: 'application/pdf', path: '/gone/scan.pdf', byteLength: 9 } }],
		}]))

		expect(http.body).toMatchObject({
			messages: [{ content: [{ type: 'text', text: '[Document unavailable: /gone/scan.pdf - no file store to read it from]' }] }],
		})
	})

	test('sends only the newest documents that fit the request budget', async () => {
		// 9 MB each: two exceed the 16 MB budget, so only the newer one is sent.
		const data = 'A'.repeat(12 * 1024 * 1024)
		const http = await createProvider().buildHttpRequest(buildRequest([
			{ role: 'user', content: [{ type: 'document', document: { mediaType: 'application/pdf', data, filename: 'old.pdf' } }] },
			{ role: 'assistant', content: 'Read it.' },
			{ role: 'user', content: [{ type: 'document', document: { mediaType: 'application/pdf', data, filename: 'new.pdf' } }] },
		]))

		expect(http.body).toMatchObject({
			messages: [
				{ content: [{ type: 'text', text: expect.stringContaining('[Document omitted: application/pdf "old.pdf", 9437184 bytes, over the request budget') }] },
				{ role: 'assistant' },
				{ content: [{ type: 'document', title: 'new.pdf' }] },
			],
		})
	})

	test('a cache breakpoint on a message ending with a document lands on the document block', async () => {
		const http = await createProvider().buildHttpRequest(buildRequest(applyCacheBreakpoint([{
			role: 'user',
			content: [{ type: 'text', text: 'Read this.' }, { type: 'document', document: pdf }],
		}], 0)))

		expect(http.body).toMatchObject({
			messages: [{
				content: [{ type: 'text', text: 'Read this.' }, { ...documentBlock, cache_control: { type: 'ephemeral' } }],
			}],
		})
	})
})

describe('AnthropicProvider error response', () => {
	test('keeps the status and the error object, and drops the rest of the body', async () => {
		const provider = new AnthropicProvider({
			apiKey: 'test-key',
			imageProcessor: { resolveContent: async (content) => content },
			fetch: async () => new Response(JSON.stringify({
				type: 'error',
				error: { type: 'invalid_request_error', message: 'image exceeds 5 MB maximum' },
				request_id: 'req_123',
			}), { status: 400 }),
		})
		const result = await provider.inference({
			messages: [LLMMessageFactory.user('hi')],
			model: ModelId('claude-sonnet-4-5'),
			systemPrompt: '',
		})
		if (result.ok) throw new Error('expected the request to fail')

		expect(result.error.type).toBe('invalid_request')
		expect(result.error.message).toBe('image exceeds 5 MB maximum')
		expect(result.error.providerError?.statusCode).toBe(400)
		expect(JSON.parse(result.error.providerError?.body ?? '')).toEqual({ type: 'invalid_request_error', message: 'image exceeds 5 MB maximum' })
	})
})

describe('AnthropicProvider usage and cost', () => {
	const metricsOf = async (model: string, usage: Record<string, unknown>) => {
		const provider = new AnthropicProvider({
			apiKey: 'test-key',
			imageProcessor: { resolveContent: async (content) => content },
			fetch: async () => Response.json({ id: 'msg_1', type: 'message', role: 'assistant', model, stop_reason: 'end_turn', content: [{ type: 'text', text: 'ok' }], usage }),
		})
		const result = await provider.inference({ messages: [LLMMessageFactory.user('hi')], model: ModelId(model), systemPrompt: '' })
		if (!result.ok) throw new Error(result.error.message)
		return result.value.metrics
	}

	test('counts the cached part of the prompt as prompt tokens', async () => {
		const metrics = await metricsOf('claude-sonnet-4-5', { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 1000, cache_creation_input_tokens: 200 })

		expect(metrics).toMatchObject({ promptTokens: 1210, completionTokens: 5, totalTokens: 1215, cachedTokens: 1000, cacheWriteTokens: 200 })
	})

	test('charges a cache write by how long the entry lives', async () => {
		const written = { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 1_000_000 }

		expect((await metricsOf('claude-sonnet-4-5', written)).cost).toBeCloseTo(3.75, 6)
		expect((await metricsOf('claude-sonnet-4-5', { ...written, cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 1_000_000 } })).cost).toBeCloseTo(6, 6)
		expect((await metricsOf('claude-sonnet-4-5', { ...written, cache_creation: { ephemeral_5m_input_tokens: 400_000, ephemeral_1h_input_tokens: 600_000 } })).cost).toBeCloseTo(5.1, 6)
	})

	test('prices a model by its version', async () => {
		const usage = { input_tokens: 1_000_000, output_tokens: 1_000_000, cache_read_input_tokens: 1_000_000 }

		expect((await metricsOf('claude-opus-4-6', usage)).cost).toBeCloseTo(30.5, 6)
		expect((await metricsOf('claude-opus-5-6', usage)).cost).toBeCloseTo(24.2, 6)
		expect((await metricsOf('claude-fable-5-1', usage)).cost).toBeCloseTo(60.25, 6)
		expect((await metricsOf('claude-unknown-9', usage)).cost).toBeUndefined()
	})

	test('uses the higher prices of a long prompt when cached tokens make it long', async () => {
		expect((await metricsOf('claude-haiku-5-5', { input_tokens: 100_000, output_tokens: 0 })).cost).toBeCloseTo(0.01, 6)
		expect((await metricsOf('claude-haiku-5-5', { input_tokens: 100_000, output_tokens: 0, cache_read_input_tokens: 100_000 })).cost).toBeCloseTo(0.055, 6)
	})
})
