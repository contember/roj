import { describe, expect, test } from 'bun:test'
import { OpenRouterProvider } from './openrouter.js'
import { ModelId } from './schema.js'

const costOf = async (usage: Record<string, unknown>) => {
	const result = await new OpenRouterProvider({
		apiKey: 'test-key',
		imageProcessor: { resolveContent: async (content) => content },
		fetch: async () =>
			Response.json({
				id: 'gen-1',
				model: 'test/model',
				choices: [{ message: { content: 'Hi' }, finish_reason: 'stop' }],
				usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12, ...usage },
			}),
	}).inference({ model: ModelId('test/model'), systemPrompt: 'Test', messages: [{ role: 'user', content: 'Hello' }] })
	if (!result.ok) throw new Error(result.error.message)
	return result.value.metrics.cost
}

describe('OpenRouter cost', () => {
	test("with the account's own provider key it is the fee plus the provider's price", async () => {
		expect(await costOf({ cost: 0.25, is_byok: true, cost_details: { upstream_inference_cost: 4 } })).toBe(4.25)
		expect(await costOf({ cost: 0, is_byok: true, cost_details: { upstream_inference_cost: 4 } })).toBe(4)
		expect(await costOf({ cost: 0.25, is_byok: true, cost_details: { upstream_inference_cost: null } })).toBe(0.25)
	})

	test('without such a key it is the reported cost, also when the answer details the provider price', async () => {
		expect(await costOf({ cost: 4, is_byok: false, cost_details: { upstream_inference_cost: 4 } })).toBe(4)
		expect(await costOf({ cost: 4 })).toBe(4)
		expect(await costOf({})).toBeUndefined()
	})
})
