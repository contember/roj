import { describe, expect, test } from 'bun:test'
import { AnthropicProvider } from './anthropic.js'
import { OpenRouterProvider } from './openrouter.js'
import type { InferenceRequest } from './provider.js'
import { ModelId } from './schema.js'

const imageProcessor = { resolveContent: async <T>(content: T) => content }
const request: InferenceRequest = { model: ModelId('test/model'), systemPrompt: 'Test', messages: [{ role: 'user', content: 'Hello' }] }
const respondWith = (body: unknown) => async () => Response.json(body)

const openRouter = (choice: Record<string, unknown>) =>
	new OpenRouterProvider({
		apiKey: 'test-key',
		imageProcessor,
		fetch: respondWith({ id: 'gen-1', model: 'test/model', choices: [choice], usage: { prompt_tokens: 10, completion_tokens: 0, total_tokens: 10 } }),
	}).inference(request)

const anthropic = (stopReason: string, content: unknown[]) =>
	new AnthropicProvider({
		apiKey: 'test-key',
		imageProcessor,
		fetch: respondWith({ id: 'msg-1', type: 'message', role: 'assistant', model: 'claude-test', content, stop_reason: stopReason, usage: { input_tokens: 10, output_tokens: 0 } }),
	}).inference(request)

describe('finish reasons of an answer that cannot be used', () => {
	test('Anthropic: a refusal is not a normal stop', async () => {
		expect(await anthropic('refusal', [])).toMatchObject({ ok: true, value: { content: null, finishReason: 'refusal' } })
		expect(await anthropic('end_turn', [])).toMatchObject({ ok: true, value: { content: null, finishReason: 'stop' } })
	})

	test('OpenRouter: a content filter stop is not a normal stop', async () => {
		expect(await openRouter({ message: { content: '' }, finish_reason: 'content_filter' })).toMatchObject({ ok: true, value: { finishReason: 'content_filter' } })
	})

	test('OpenRouter: a refusal is recognized by its message and by the native reason', async () => {
		expect(await openRouter({ message: { content: null, refusal: 'I cannot help with that.' }, finish_reason: 'stop' }))
			.toMatchObject({ ok: true, value: { content: 'I cannot help with that.', finishReason: 'refusal' } })
		expect(await openRouter({ message: { content: null }, finish_reason: 'stop', native_finish_reason: 'refusal' }))
			.toMatchObject({ ok: true, value: { finishReason: 'refusal' } })
		expect(await openRouter({ message: { content: 'Hi', refusal: null }, finish_reason: 'stop', native_finish_reason: 'end_turn' }))
			.toMatchObject({ ok: true, value: { content: 'Hi', finishReason: 'stop' } })
	})

	test('OpenRouter: a provider failure without an answer is a retryable error', async () => {
		expect(await openRouter({ message: { content: '' }, finish_reason: 'error', error: { message: 'Upstream overloaded' } }))
			.toMatchObject({ ok: false, error: { type: 'server_error', message: 'Upstream overloaded' } })
		expect(await openRouter({ message: { content: 'Partial' }, finish_reason: 'error' }))
			.toMatchObject({ ok: true, value: { content: 'Partial', finishReason: 'error' } })
	})
})
