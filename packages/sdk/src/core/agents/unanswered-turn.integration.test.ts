import { describe, expect, it } from 'bun:test'
import z from 'zod/v4'
import { agentStopSchema } from '~/core/agents/state.js'
import { MockLLMProvider } from '~/core/llm/mock.js'
import type { InferenceRequest, InferenceResponse } from '~/core/llm/provider.js'
import { llmEvents } from '~/core/llm/state.js'
import { ToolCallId } from '~/core/tools/schema.js'
import { agentStatusPlugin, agentStoppedNotificationSchema } from '~/plugins/agent-status/plugin.js'
import { limitsGuardPlugin, selectAgentCounters } from '~/plugins/limits-guard/plugin.js'
import { createMultiAgentPreset, createTestPreset, TestHarness, type TestSession } from '~/testing/index.js'

const answer = (response: Partial<InferenceResponse>): InferenceResponse => ({
	content: null,
	toolCalls: [],
	finishReason: 'stop',
	metrics: MockLLMProvider.defaultMetrics(),
	...response,
})

const EMPTY = answer({})
const callTool = (name: string, input: unknown) => answer({ toolCalls: [{ id: ToolCallId(`call-${name}`), name, input }], finishReason: 'tool_calls' })

const waitUntil = async (condition: () => boolean, what: string) => {
	const deadline = Date.now() + 4_000
	while (!condition()) {
		if (Date.now() > deadline) throw new Error(`Timed out waiting until ${what}`)
		await Bun.sleep(5)
	}
}

/** A session whose provider gives `answers` in order and then the last one again. */
const startSession = async (answers: InferenceResponse[]) => {
	const requests: InferenceRequest[] = []
	const preset = createTestPreset()
	const harness = new TestHarness({
		presets: [{ ...preset, orchestrator: { ...preset.orchestrator, errorResumeBackoff: { baseDelayMs: 1, maxDelayMs: 1 } } }],
		systemPlugins: [agentStatusPlugin, limitsGuardPlugin],
		mockHandler: (request) => {
			requests.push({ ...request, messages: [...request.messages] })
			return answers[Math.min(requests.length, answers.length) - 1]
		},
	})
	const session = await harness.createSession('test')
	return { harness, session, requests, answers }
}

const agentStatus = (session: TestSession) => session.state.agents.get(session.getEntryAgentId()!)?.status
const liveStops = (session: TestSession) =>
	session.getNotifications()
		.filter((n) => n.pluginName === 'agent-status' && n.type === 'agentStopped')
		.map((n) => agentStoppedNotificationSchema.parse(n.payload))
const listedStops = async (session: TestSession) => {
	const result = await session.callPluginMethod('sessions.get', {})
	if (!result.ok) throw new Error(result.error.message)
	return z.object({ stoppedAgents: z.array(agentStopSchema) }).parse(result.value).stoppedAgents
}
const lastRequestText = (requests: InferenceRequest[]) => JSON.stringify(requests.at(-1)?.messages)

describe('a turn the model does not answer', () => {
	for (const finishReason of ['stop', 'length'] as const) {
		it(`reports an answer that stays empty (${finishReason}) and answers the next message`, async () => {
			const { harness, session, requests, answers } = await startSession([answer({ finishReason })])

			await session.sendMessage('Add a chapter')
			await waitUntil(() => agentStatus(session) === 'errored', 'the agent errored')
			await Bun.sleep(50)

			expect(requests).toHaveLength(3)
			expect(liveStops(session)).toMatchObject([{ kind: 'errored', inferenceFailure: { errorType: 'empty_response', model: 'mock' } }])
			expect(await listedStops(session)).toMatchObject([{ kind: 'errored', inferenceFailure: { errorType: 'empty_response' } }])

			answers.push(answer({ content: 'Added' }))
			await session.sendAndWaitForIdle('Try again')
			expect(requests).toHaveLength(4)
			expect(lastRequestText(requests)).toContain('Try again')
			expect(await listedStops(session)).toEqual([])
			expect(liveStops(session)).toHaveLength(1)
			await harness.shutdown()
		})
	}

	for (const finishReason of ['refusal', 'content_filter'] as const) {
		it(`reports ${finishReason} after one request, also when it cut off some text`, async () => {
			const { harness, session, requests, answers } = await startSession([answer({ finishReason, content: 'The first half of' })])

			await session.sendMessage('Add a chapter')
			await waitUntil(() => agentStatus(session) === 'errored', 'the agent errored')
			await Bun.sleep(50)

			expect(requests).toHaveLength(1)
			expect(liveStops(session)).toMatchObject([{ kind: 'errored', inferenceFailure: { errorType: finishReason } }])

			answers.push(answer({ content: 'Added' }))
			await session.sendAndWaitForIdle('Something else')
			expect(await listedStops(session)).toEqual([])
			// The model gets neither the refused message nor the cut-off text again.
			expect(lastRequestText(requests)).not.toContain('Add a chapter')
			expect(lastRequestText(requests)).not.toContain('The first half of')
			await harness.shutdown()
		})
	}

	it('does not repeat a refused turn on its own when it also carried tool results', async () => {
		const { harness, session, requests } = await startSession([callTool('unknown_tool', {}), answer({ finishReason: 'refusal' })])

		await session.sendMessage('Look at the page')
		await waitUntil(() => agentStatus(session) === 'errored', 'the agent errored')
		expect(requests).toHaveLength(2)

		await session.sendMessage('Try again')
		await waitUntil(() => liveStops(session).length === 2, 'the second failure was reported')
		await Bun.sleep(50)
		expect(requests).toHaveLength(3)
		await harness.shutdown()
	})

	it('reports an empty answer after a tool that told the user nothing', async () => {
		const { harness, session, requests } = await startSession([callTool('unknown_tool', {}), EMPTY])

		await session.sendMessage('Look at the page')
		await waitUntil(() => agentStatus(session) === 'errored', 'the agent errored')
		expect(requests).toHaveLength(4)
		expect(liveStops(session)).toMatchObject([{ inferenceFailure: { errorType: 'empty_response' } }])
		await harness.shutdown()
	})

	it('takes an empty answer after a message to the user as the end of the turn', async () => {
		const { harness, session } = await startSession([callTool('tell_user', { message: 'Added' }), EMPTY])

		await session.sendAndWaitForIdle('Add a chapter')
		expect(agentStatus(session)).toBe('pending')
		expect(liveStops(session)).toEqual([])
		expect(await session.getEventsByType(llmEvents, 'inference_failed')).toEqual([])
		await harness.shutdown()
	})

	it('takes an empty answer after starting a sub-agent as waiting for it', async () => {
		let entryCalls = 0
		const harness = new TestHarness({
			presets: [createMultiAgentPreset([{ name: 'worker', system: 'Worker agent.', tools: [], agents: [] }], { orchestratorSystem: 'Orchestrator agent.' })],
			systemPlugins: [agentStatusPlugin],
			mockHandler: (request) => {
				if (!request.systemPrompt.includes('Orchestrator agent.')) return answer({ content: 'WAITING' })
				entryCalls++
				return entryCalls === 1 ? callTool('start_worker', { message: 'Do work' }) : EMPTY
			},
		})
		const session = await harness.createSession('test')
		await session.sendAndWaitForIdle('Start')
		expect(liveStops(session)).toEqual([])
		await harness.shutdown()
	})

	it('counts the cost of a refused answer', async () => {
		const { harness, session } = await startSession([answer({ finishReason: 'refusal', metrics: { ...MockLLMProvider.defaultMetrics(), cost: 0.25 } })])

		await session.sendMessage('Add a chapter')
		await waitUntil(() => agentStatus(session) === 'errored', 'the agent errored')
		expect(selectAgentCounters(session.state, session.getEntryAgentId()!).costSpent).toBe(0.25)
		await harness.shutdown()
	})
})
