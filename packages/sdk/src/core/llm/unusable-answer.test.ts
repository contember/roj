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

describe('answers that cannot be used', () => {
	test('Anthropic: a refusal is an error that keeps the usage and the raw answer', async () => {
		const refused = await anthropic('refusal', [{ type: 'text', text: 'The first half of' }])
		expect(refused).toMatchObject({ ok: false, error: { type: 'refusal', metrics: { promptTokens: 10 } } })
		expect(JSON.stringify(refused)).toContain('The first half of')
		expect(await anthropic('end_turn', [])).toMatchObject({ ok: true, value: { content: null, finishReason: 'stop' } })
	})

	test('OpenRouter: a content filter stop is an error, also when it cut off some text', async () => {
		expect(await openRouter({ message: { content: 'The first half of' }, finish_reason: 'content_filter' }))
			.toMatchObject({ ok: false, error: { type: 'content_filter', metrics: { promptTokens: 10 } } })
	})

	test('OpenRouter: a refusal is recognized by its message and by the native reason', async () => {
		expect(await openRouter({ message: { content: null, refusal: 'I cannot help with that.' }, finish_reason: 'stop' }))
			.toMatchObject({ ok: false, error: { type: 'refusal', message: 'The model refused to answer: I cannot help with that.' } })
		expect(await openRouter({ message: { content: null }, finish_reason: 'stop', native_finish_reason: 'refusal' }))
			.toMatchObject({ ok: false, error: { type: 'refusal' } })
		expect(await openRouter({ message: { content: 'Hi', refusal: null }, finish_reason: 'stop', native_finish_reason: 'end_turn' }))
			.toMatchObject({ ok: true, value: { content: 'Hi', finishReason: 'stop' } })
	})

	test('OpenRouter: a provider failure without an answer is a retryable error', async () => {
		expect(await openRouter({ message: { content: '' }, finish_reason: 'error', error: { message: 'Upstream overloaded' } }))
			.toMatchObject({ ok: false, error: { type: 'server_error', message: 'Upstream overloaded', metrics: { promptTokens: 10 } } })
		expect(await openRouter({ message: { content: 'Partial' }, finish_reason: 'error' }))
			.toMatchObject({ ok: true, value: { content: 'Partial', finishReason: 'error' } })
	})
})
