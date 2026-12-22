import { describe, expect, it } from 'bun:test'
import z from 'zod/v4'
import { agentStopSchema } from '~/core/agents/state.js'
import { MockLLMProvider } from '~/core/llm/mock.js'
import type { InferenceRequest, InferenceResponse, LLMError } from '~/core/llm/provider.js'
import { llmEvents } from '~/core/llm/state.js'
import { definePlugin } from '~/core/plugins/index.js'
import { createTool } from '~/core/tools/definition.js'
import { ToolCallId } from '~/core/tools/schema.js'
import { Ok } from '~/lib/utils/result.js'
import { agentStatusPlugin, agentStoppedNotificationSchema } from '~/plugins/agent-status/plugin.js'
import { limitsGuardPlugin, selectAgentCounters } from '~/plugins/limits-guard/plugin.js'
import { createTestPreset, TestHarness, type TestSession } from '~/testing/index.js'

type Reply = InferenceResponse | LLMError

const answer = (response: Partial<InferenceResponse>): InferenceResponse => ({
	content: null,
	toolCalls: [],
	finishReason: 'stop',
	metrics: MockLLMProvider.defaultMetrics(),
	...response,
})
const callTools = (...names: string[]) =>
	answer({ toolCalls: names.map((name) => ({ id: ToolCallId(`call-${name}`), name, input: name === 'tell_user' ? { message: 'On it' } : {} })), finishReason: 'tool_calls' })

const EMPTY = answer({})
const ANSWERED = answer({ content: 'Added' })
const REFUSED: LLMError = { type: 'refusal', message: 'The model refused to answer', metrics: { ...MockLLMProvider.defaultMetrics(), cost: 0.25 } }
const FILTERED: LLMError = { type: 'content_filter', message: 'The filter stopped the answer' }
const OUTAGE: LLMError = { type: 'server_error', message: 'Overloaded', retryAfterMs: 1 }

const testTool = (name: string) => createTool({ name, description: name, input: z.object({}), execute: async () => Ok('Text of the page') })

/** Input of a source that, like uploads, can leave rejected input out, but that also wakes the agent by itself. */
const attachment = { pending: false, rejected: 0 }
const attachmentPlugin = definePlugin('test-attachment')
	.dequeue<string>({
		hasPendingMessages: () => attachment.pending,
		getPendingMessages: () => attachment.pending ? { messages: [{ role: 'user', content: 'Attached file' }], token: 'file' } : null,
		markConsumed: async () => {
			attachment.pending = false
		},
		markRejected: async () => {
			attachment.pending = false
			attachment.rejected++
			return true
		},
	})
	.build()

const waitUntil = async (condition: () => boolean, what: string) => {
	const deadline = Date.now() + 4_000
	while (!condition()) {
		if (Date.now() > deadline) throw new Error(`Timed out waiting until ${what}`)
		await Bun.sleep(5)
	}
}

/** A session whose provider gives `replies` in order and then the last one again. */
const startSession = async (...replies: Reply[]) => {
	const requests: InferenceRequest[] = []
	const llmProvider = new MockLLMProvider((request) => {
		requests.push({ ...request, messages: [...request.messages] })
		const reply = replies[Math.min(requests.length, replies.length) - 1]
		if ('type' in reply) throw reply
		return reply
	})
	const base = createTestPreset()
	const presets = [{
		...base,
		orchestrator: { ...base.orchestrator, tools: [testTool('read_page'), testTool('worker_export_start')], errorResumeBackoff: { baseDelayMs: 1, maxDelayMs: 1 } },
	}]
	const options = { presets, llmProvider, systemPlugins: [agentStatusPlugin, limitsGuardPlugin, attachmentPlugin] }
	const harness = new TestHarness(options)
	const session = await harness.createSession('test')
	const status = () => session.state.agents.get(session.getEntryAgentId()!)?.status
	return {
		harness,
		session,
		requests,
		replies,
		status,
		restart: () => new TestHarness({ ...options, eventStore: harness.eventStore }),
		/** Sends a message and waits for the failure it ends in, then long enough for a retry nobody asked for. */
		sendAndFail: async (text: string) => {
			const before = liveStops(session).length
			await session.sendMessage(text)
			await waitUntil(() => liveStops(session).length > before && status() === 'errored', 'the failure was reported')
			await Bun.sleep(50)
		},
	}
}

const liveStops = (session: TestSession) =>
	session.getNotifications()
		.filter((n) => n.pluginName === 'agent-status' && n.type === 'agentStopped')
		.map((n) => agentStoppedNotificationSchema.parse(n.payload))
const listedStops = async (session: { callPluginMethod: (method: string, input: unknown) => ReturnType<TestSession['callPluginMethod']> }) => {
	const result = await session.callPluginMethod('sessions.get', {})
	if (!result.ok) throw new Error(result.error.message)
	return z.object({ stoppedAgents: z.array(agentStopSchema) }).parse(result.value).stoppedAgents
}
const lastRequestText = (requests: InferenceRequest[]) => JSON.stringify(requests.at(-1)?.messages)

describe('a turn the model does not answer', () => {
	for (const finishReason of ['stop', 'length'] as const) {
		it(`reports an answer that stays empty (${finishReason}); the next message can refer to the unanswered one`, async () => {
			const { harness, session, requests, replies, sendAndFail } = await startSession(answer({ finishReason }))

			await sendAndFail('Add a chapter')
			expect(requests).toHaveLength(3)
			expect(liveStops(session)).toMatchObject([{ kind: 'errored', inferenceFailure: { errorType: 'empty_response', model: 'mock' } }])
			expect(await listedStops(session)).toMatchObject([{ kind: 'errored', inferenceFailure: { errorType: 'empty_response' } }])

			replies.push(ANSWERED)
			await session.sendAndWaitForIdle('Try again')
			expect(requests).toHaveLength(4)
			expect(lastRequestText(requests).split('Add a chapter')).toHaveLength(2)
			expect(lastRequestText(requests)).toContain('Try again')
			expect(await listedStops(session)).toEqual([])
			expect(liveStops(session)).toHaveLength(1)
			await harness.shutdown()
		})
	}

	for (const failure of [REFUSED, FILTERED]) {
		it(`reports ${failure.type} after one request and does not send the message again`, async () => {
			const { harness, session, requests, replies, sendAndFail } = await startSession(failure)

			await sendAndFail('Add a chapter')
			expect(requests).toHaveLength(1)
			expect(liveStops(session)).toMatchObject([{ kind: 'errored', inferenceFailure: { errorType: failure.type } }])

			replies.push(ANSWERED)
			await session.sendAndWaitForIdle('Something else')
			expect(await listedStops(session)).toEqual([])
			expect(lastRequestText(requests)).not.toContain('Add a chapter')
			await harness.shutdown()
		})
	}

	it('leaves a refused tool result out, so the next message is answered', async () => {
		const { harness, session, requests, replies, sendAndFail } = await startSession(callTools('read_page'), REFUSED)

		await sendAndFail('Look at the page')
		expect(requests).toHaveLength(2)
		expect(lastRequestText(requests)).toContain('Text of the page')

		replies.push(ANSWERED)
		await session.sendAndWaitForIdle('Go on')
		expect(requests).toHaveLength(3)
		const results = requests[2].messages.filter((message) => message.role === 'tool')
		expect(results.map((message) => message.content)).toEqual(['content omitted: the provider rejected it: refusal'])
		await harness.shutdown()
	})

	it('leaves refused input out at a source that supports it', async () => {
		const { harness, requests, sendAndFail } = await startSession(REFUSED)
		Object.assign(attachment, { pending: true, rejected: 0 })

		await sendAndFail('Describe the file')
		expect(requests).toHaveLength(1)
		expect(attachment).toEqual({ pending: false, rejected: 1 })
		await harness.shutdown()
	})

	it('does not repeat the turn after a restart, and still lists the failure', async () => {
		const { harness, session, requests, sendAndFail, restart } = await startSession(callTools('read_page'), REFUSED)
		await sendAndFail('Look at the page')
		await harness.shutdown()

		const restarted = restart()
		await restarted.sessionManager.loadAllSessions()
		const reloaded = await restarted.sessionManager.getSession(session.sessionId)
		if (!reloaded.ok) throw new Error(reloaded.error.message)
		await Bun.sleep(100)
		expect(requests).toHaveLength(2)
		expect(await listedStops(reloaded.value)).toMatchObject([{ inferenceFailure: { errorType: 'refusal' } }])
		await restarted.shutdown()
	})

	it('reports an outage that follows a refusal', async () => {
		const { harness, session, replies, sendAndFail } = await startSession(REFUSED)
		await sendAndFail('Add a chapter')

		replies.push(OUTAGE)
		await sendAndFail('Something else')
		expect(liveStops(session).map((stop) => stop.inferenceFailure?.errorType)).toEqual(['refusal', 'server_error'])
		await harness.shutdown()
	})

	it('counts the cost of a refused answer once', async () => {
		const { harness, session, sendAndFail } = await startSession(REFUSED)
		await sendAndFail('Add a chapter')
		expect(selectAgentCounters(session.state, session.getEntryAgentId()!).costSpent).toBe(0.25)
		await harness.shutdown()
	})

	for (const tools of [['read_page'], ['tell_user', 'read_page']]) {
		it(`reports an empty answer to the result of ${tools.join(' and ')}`, async () => {
			const { harness, session, requests, sendAndFail } = await startSession(callTools(...tools), EMPTY)
			await sendAndFail('Look at the page')
			expect(requests).toHaveLength(4)
			expect(liveStops(session)).toMatchObject([{ inferenceFailure: { errorType: 'empty_response' } }])
			await harness.shutdown()
		})
	}

	for (const tools of [['tell_user'], ['tell_user', 'worker_export_start']]) {
		it(`takes an empty answer after ${tools.join(' and ')} as the end of the turn`, async () => {
			const { harness, session, status } = await startSession(callTools(...tools), EMPTY)
			await session.sendAndWaitForIdle('Add a chapter')
			expect(status()).toBe('pending')
			expect(liveStops(session)).toEqual([])
			expect(await session.getEventsByType(llmEvents, 'inference_failed')).toEqual([])
			await harness.shutdown()
		})
	}
})
