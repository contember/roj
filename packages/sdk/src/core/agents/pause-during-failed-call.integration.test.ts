import { afterEach, describe, expect, it } from 'bun:test'
import z from 'zod/v4'
import { AgentId } from '~/core/agents/schema.js'
import { MockLLMProvider } from '~/core/llm/mock.js'
import type { InferenceRequest, InferenceResponse, LLMError } from '~/core/llm/provider.js'
import { definePlugin, type PluginDefinition } from '~/core/plugins/plugin-builder.js'
import { createTool } from '~/core/tools/definition.js'
import { ToolCallId } from '~/core/tools/schema.js'
import { Ok } from '~/lib/utils/result.js'
import { mailboxEvents } from '~/plugins/mailbox/state.js'
import { createTestPreset, TestHarness, type TestSession } from '~/testing/index.js'

const WORKER = AgentId('worker_1')

type Reply = InferenceResponse | LLMError

const say = (content: string | null): InferenceResponse => ({ content, toolCalls: [], finishReason: 'stop', metrics: MockLLMProvider.defaultMetrics() })
const call = (name: string, input: unknown): InferenceResponse =>
	({ ...say(null), toolCalls: [{ id: ToolCallId(`call-${name}`), name, input }], finishReason: 'tool_calls' })

const OUTAGE: LLMError = { type: 'server_error', message: 'Bad gateway', retryAfterMs: 1 }
const REJECTED: LLMError = { type: 'invalid_request', message: 'Provider returned error', providerError: { statusCode: 400, body: '{}' } }
const REFUSED: LLMError = { type: 'refusal', message: 'The model refused to answer' }

const waitUntil = async (condition: () => boolean | Promise<boolean>, what: string) => {
	const deadline = Date.now() + 4_000
	while (!(await condition())) {
		if (Date.now() > deadline) throw new Error(`Timed out waiting until ${what}`)
		await Bun.sleep(5)
	}
}

const readPage = createTool({ name: 'read_page', description: 'Read', input: z.object({}), execute: async () => Ok('Text of the page') })
const harnesses: TestHarness[] = []
afterEach(async () => {
	for (const harness of harnesses.splice(0)) await harness.shutdown()
})

/** A session whose agent `paused` is paused while its request number `during` is with the provider; every reply list repeats its last one. */
async function setUp(
	{ paused, during, entry, worker = [], plugin }: { paused: 'entry' | 'worker'; during: number; entry: Reply[]; worker?: Reply[]; plugin?: PluginDefinition<string, void, void> },
) {
	const requests: Record<'entry' | 'worker', InferenceRequest[]> = { entry: [], worker: [] }
	const replies = { entry, worker }
	let session: TestSession | undefined
	const llmProvider = new MockLLMProvider(async (request) => {
		const who = request.systemPrompt.includes('Worker agent.') ? 'worker' : 'entry'
		requests[who].push({ ...request, messages: [...request.messages] })
		const asked = requests[who].length
		if (who === paused && asked === during) {
			if (!session) throw new Error('No session yet')
			await session.pauseAgent(who === 'worker' ? WORKER : entryOf(session), 'Hold on')
		}
		const reply = replies[who][Math.min(asked, replies[who].length) - 1]
		if ('type' in reply) throw reply
		return reply
	})
	const backoff = { errorResumeBackoff: { baseDelayMs: 1, maxDelayMs: 1 } }
	const base = createTestPreset({
		agents: [{ name: 'worker', system: 'Worker agent.', tools: [readPage], agents: [], ...backoff }],
	})
	const preset = { ...base, orchestrator: { ...base.orchestrator, tools: [readPage], ...backoff } }
	const harness = new TestHarness({ presets: [preset], llmProvider, systemPlugins: plugin ? [plugin] : [] })
	harnesses.push(harness)
	session = await harness.createSession('test')
	return { session, requests, replies }
}

const entryOf = (session: TestSession): AgentId => {
	const id = session.getEntryAgentId()
	if (!id) throw new Error('Expected an entry agent')
	return id
}

const eventsOf = async (session: TestSession, type: string, agentId: AgentId) =>
	(await session.getEventsByType(type)).filter((event) => 'agentId' in event && event.agentId === agentId)

async function expectPauseKept(session: TestSession, agentId: AgentId, failures = 1) {
	await waitUntil(async () => (await eventsOf(session, 'inference_failed', agentId)).length === failures, 'the call failed')
	// Longer than the error backoff, so a retry the agent starts by itself would show.
	await Bun.sleep(100)
	expect(session.state.agents.get(agentId)).toMatchObject({ status: 'paused', pauseReason: 'manual', pauseMessage: 'Hold on' })
	expect(await eventsOf(session, 'inference_failed', agentId)).toHaveLength(failures)
	expect(await eventsOf(session, 'agent_paused', agentId)).toHaveLength(1)
}

describe('a pause made while a model call runs that then fails', () => {
	const kinds = [
		['an outage', OUTAGE, 5],
		['a rejected request', REJECTED, 1],
		['a refusal', REFUSED, 1],
		['an empty answer', say(null), 3],
	] as const

	for (const [name, failure, attempts] of kinds) {
		it(`${name}: stays, and a resume sends the message again`, async () => {
			const { session, requests, replies } = await setUp({ paused: 'entry', during: 1, entry: [failure] })
			const agentId = entryOf(session)
			await session.sendMessage('Summarize the page')
			await expectPauseKept(session, agentId)
			expect(requests.entry).toHaveLength(attempts)

			replies.entry = [say('Summary done')]
			await session.resumeAgent(agentId)
			await waitUntil(() => session.state.agents.get(agentId)?.turnNumber === 1, 'the turn was answered')
			expect(requests.entry).toHaveLength(attempts + 1)
			const history = session.state.agents.get(agentId)?.conversationHistory ?? []
			expect(history.map((message) => message.role)).toEqual(['user', 'assistant'])
			expect(JSON.stringify(history[0])).toContain('Summarize the page')
		})

		it(`${name}: stays, and a resume sends the tool results again`, async () => {
			const { session, requests, replies } = await setUp({ paused: 'entry', during: 2, entry: [call('read_page', {}), failure] })
			const agentId = entryOf(session)
			await session.sendMessage('Summarize the page')
			await expectPauseKept(session, agentId)

			replies.entry = [say('Summary done')]
			await session.resumeAgent(agentId)
			await waitUntil(() => session.state.agents.get(agentId)?.turnNumber === 2, 'the turn was answered')
			expect(requests.entry).toHaveLength(1 + attempts + 1)
			expect(JSON.stringify(requests.entry.at(-1)?.messages)).toContain('Text of the page')
		})
	}

	it('is not replaced by a pause an onError hook asks for', async () => {
		let asked = 0
		const pausesOnError = definePlugin('pauses-on-error').hook('onError', async () => {
			asked++
			return { action: 'pause', reason: 'on error' }
		}).build()
		const { session } = await setUp({ paused: 'entry', during: 1, entry: [REJECTED], plugin: pausesOnError })
		await session.sendMessage('Summarize the page')
		await expectPauseKept(session, entryOf(session))
		expect(asked).toBe(1)
	})

	it('is not replaced by the pause after three rejections, which comes when the resumed turn is rejected again', async () => {
		const { session } = await setUp({ paused: 'entry', during: 4, entry: [call('read_page', {}), REJECTED] })
		const agentId = entryOf(session)
		await session.sendMessage('Summarize the page')
		for (const failures of [1, 2]) {
			await waitUntil(() => session.state.agents.get(agentId)?.status === 'errored', 'the turn was rejected')
			expect(await eventsOf(session, 'inference_failed', agentId)).toHaveLength(failures)
			await session.resumeAgent(agentId)
		}
		await expectPauseKept(session, agentId, 3)

		await session.resumeAgent(agentId)
		await waitUntil(() => session.state.agents.get(agentId)?.pauseReason === 'limit', 'the rejected turn paused it')
		expect(await eventsOf(session, 'inference_failed', agentId)).toHaveLength(4)
	})

	it('tells the parent of a refusal without the advice for a closed turn, as a resume runs the turn', async () => {
		const { session, requests, replies } = await setUp({ paused: 'worker', during: 1, entry: [call('start_worker', { message: 'Summarize the page' }), say('WAITING')], worker: [REFUSED] })
		await session.sendMessage('Start')
		await expectPauseKept(session, WORKER)
		const reports = (await session.getEventsByType(mailboxEvents, 'mailbox_message')).filter((e) => e.message.from === WORKER).map((e) => e.message.content)
		expect(reports).toContain('Agent encountered an error: The model refused to answer')

		replies.worker = [say('Summary done')]
		expect((await session.callPluginMethod('agents.resume', { agentId: WORKER })).ok).toBe(true)
		await waitUntil(() => session.state.agents.get(WORKER)?.turnNumber === 1, 'the turn was answered')
		expect(requests.worker).toHaveLength(2)
	})
})
