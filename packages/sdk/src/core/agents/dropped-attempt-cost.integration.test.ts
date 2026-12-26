import { describe, expect, it } from 'bun:test'
import { MockLLMProvider } from '~/core/llm/mock.js'
import type { InferenceResponse, LLMError } from '~/core/llm/provider.js'
import { llmEvents } from '~/core/llm/state.js'
import { definePlugin } from '~/core/plugins/index.js'
import { limitsGuardPlugin, selectAgentCounters } from '~/plugins/limits-guard/plugin.js'
import { selectSessionStats } from '~/plugins/session-stats/index.js'
import { createTestPreset, TestHarness, type TestSession } from '~/testing/index.js'

type Reply = InferenceResponse | LLMError

const answer = (content: string, cost: number): InferenceResponse => ({
	content,
	toolCalls: [],
	finishReason: 'stop',
	metrics: MockLLMProvider.defaultMetricsWithCost(cost),
})
const failure = (cost?: number): LLMError => ({
	type: 'server_error',
	message: 'The provider failed while answering',
	retryAfterMs: 1,
	metrics: cost === undefined ? undefined : MockLLMProvider.defaultMetricsWithCost(cost),
})

const retryDrafts = definePlugin('retry-drafts')
	.hook('afterInference', async (ctx) => ctx.response.content === 'Draft' ? { action: 'retry' } : null)
	.build()

const startSession = async (...replies: Reply[]) => {
	let calls = 0
	const harness = new TestHarness({
		presets: [createTestPreset()],
		systemPlugins: [limitsGuardPlugin, retryDrafts],
		llmProvider: new MockLLMProvider(() => {
			const reply = replies[calls++]
			if (reply === undefined) throw new Error('No reply left')
			if ('type' in reply) throw reply
			return reply
		}),
	})
	return { harness, session: await harness.createSession('test') }
}

/** What the session stats and the budget counters say was spent. */
const spent = (session: TestSession) => {
	const entryAgentId = session.getEntryAgentId()
	if (!entryAgentId) throw new Error('Expected entry agent')
	const stats = selectSessionStats(session.state)
	const budget = selectAgentCounters(session.state, entryAgentId)
	return { cost: stats.totalCost, calls: stats.llmCalls, budgetCost: budget.costSpent, budgetTokens: budget.tokensUsed }
}

describe('the cost of an attempt whose answer was dropped', () => {
	it('counts every empty answer before the one that is kept', async () => {
		const { harness, session } = await startSession(answer('', 0.25), answer('', 0.5), answer('Done', 1))
		await session.sendAndWaitForIdle('Hi')
		expect(spent(session)).toEqual({ cost: 1.75, calls: 3, budgetCost: 1.75, budgetTokens: 450 })
		await harness.shutdown()
	})

	it('counts every empty answer of a turn that ends without one', async () => {
		const { harness, session } = await startSession(answer('', 0.25), answer('', 0.5), answer('', 1))
		await session.sendMessage('Hi')
		const deadline = Date.now() + 4_000
		while ((await session.getEventsByType(llmEvents, 'inference_failed')).length === 0) {
			if (Date.now() > deadline) throw new Error('Timed out waiting for the failure')
			await Bun.sleep(5)
		}
		expect(spent(session)).toEqual({ cost: 1.75, calls: 3, budgetCost: 1.75, budgetTokens: 450 })
		await harness.shutdown()
	})

	it('counts an answer an afterInference hook sent back', async () => {
		const { harness, session } = await startSession(answer('Draft', 0.25), answer('Done', 0.5))
		await session.sendAndWaitForIdle('Hi')
		expect(spent(session)).toEqual({ cost: 0.75, calls: 2, budgetCost: 0.75, budgetTokens: 300 })
		await harness.shutdown()
	})

	it('counts a failed attempt the provider billed, and not one without a bill', async () => {
		const { harness, session } = await startSession(failure(0.25), failure(), answer('Done', 0.5))
		await session.sendAndWaitForIdle('Hi')
		expect(spent(session)).toEqual({ cost: 0.75, calls: 2, budgetCost: 0.75, budgetTokens: 300 })
		await harness.shutdown()
	})
})
