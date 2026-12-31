import { describe, expect, test } from 'bun:test'
import { isRetryableLLMError } from '~/core/agents/retry.js'
import { type AnthropicConfig, AnthropicProvider } from './anthropic.js'
import { OpenRouterProvider } from './openrouter.js'
import { LLMMessageFactory } from './provider.js'
import { ModelId } from './schema.js'

const providers = [
	{ name: 'Anthropic', create: (config: AnthropicConfig) => new AnthropicProvider(config) },
	{ name: 'OpenRouter', create: (config: AnthropicConfig) => new OpenRouterProvider(config) },
]

for (const fixture of providers) {
	describe(`${fixture.name} answers that repeat for the same request`, () => {
		for (const { status, what } of [{ status: 404, what: 'an unknown model' }, { status: 413, what: 'a request too large' }]) {
			test(`${what} (${status}) is not retried`, async () => {
				const provider = fixture.create({
					apiKey: 'test-key',
					imageProcessor: { resolveContent: async (content) => content },
					fetch: async () => Response.json({ error: { message: 'Refused' } }, { status }),
				})
				const result = await provider.inference({ messages: [LLMMessageFactory.user('hi')], model: ModelId('claude-opus-4-6'), systemPrompt: '' })
				if (result.ok) throw new Error('expected a failure')

				expect(result.error).toMatchObject({ type: 'invalid_request', message: 'Refused', providerError: { statusCode: status } })
				expect(isRetryableLLMError(result.error)).toBe(false)
			})
		}
	})
}
