import { describe, expect, test } from 'bun:test'
import { type AnthropicConfig, AnthropicProvider } from './anthropic.js'
import { OpenRouterProvider } from './openrouter.js'
import { LLMMessageFactory, retryAfterMs } from './provider.js'
import { ModelId } from './schema.js'

const providers = [
	{ name: 'Anthropic', create: (config: AnthropicConfig) => new AnthropicProvider(config) },
	{ name: 'OpenRouter', create: (config: AnthropicConfig) => new OpenRouterProvider(config) },
]

const request = { messages: [LLMMessageFactory.user('hi')], model: ModelId('claude-opus-4-6'), systemPrompt: '' }
const rateLimitedBody = JSON.stringify({ error: { message: 'Provider returned error', code: 429 } })

for (const fixture of providers) {
	describe(`${fixture.name} rate limit`, () => {
		const rateLimitWith = async (headers: Record<string, string>) => {
			const provider = fixture.create({
				apiKey: 'test-key',
				imageProcessor: { resolveContent: async (content) => content },
				fetch: async () => new Response(rateLimitedBody, { status: 429, headers }),
			})
			const result = await provider.inference(request)
			if (result.ok) throw new Error('expected a rate limit')
			return result.error
		}

		test('without Retry-After it asks for no fixed wait, so the retry backs off exponentially', async () => {
			const error = await rateLimitWith({})

			expect(error.type).toBe('rate_limit')
			expect(error.retryAfterMs).toBeUndefined()
		})

		test('waits as long as Retry-After asks', async () => {
			const error = await rateLimitWith({ 'retry-after': '7' })

			expect(error).toMatchObject({ type: 'rate_limit', retryAfterMs: 7000 })
		})

		test('a Retry-After of zero asks for no fixed wait, so the next request is not sent at once', async () => {
			const error = await rateLimitWith({ 'retry-after': '0' })

			expect(error.retryAfterMs).toBeUndefined()
		})
	})
}

describe('retryAfterMs', () => {
	const now = Date.parse('2026-12-05T10:00:00Z')

	test('reads delay-seconds', () => {
		expect(retryAfterMs(new Headers({ 'Retry-After': '12' }), now)).toBe(12_000)
	})

	test('reads an HTTP date as the time left until it', () => {
		expect(retryAfterMs(new Headers({ 'Retry-After': 'Sat, 05 Dec 2026 10:00:30 GMT' }), now)).toBe(30_000)
	})

	test('a date already past asks for nothing', () => {
		expect(retryAfterMs(new Headers({ 'Retry-After': 'Sat, 05 Dec 2026 09:59:00 GMT' }), now)).toBeUndefined()
	})

	test('an absent or unreadable header asks for nothing', () => {
		expect(retryAfterMs(new Headers(), now)).toBeUndefined()
		expect(retryAfterMs(new Headers({ 'Retry-After': 'soon' }), now)).toBeUndefined()
		expect(retryAfterMs(new Headers({ 'Retry-After': '-5' }), now)).toBeUndefined()
		expect(retryAfterMs(new Headers({ 'Retry-After': '9'.repeat(400) }), now)).toBeUndefined()
	})
})
