import { describe, expect, it } from 'bun:test'
import z from 'zod/v4'
import { AgentId } from '~/core/agents/schema.js'
import { agentEvents } from '~/core/agents/state.js'
import { MemoryEventStore } from '~/core/events/memory.js'
import { withSessionId } from '~/core/events/test-helpers.js'
import type { DomainEvent } from '~/core/events/types.js'
import { MockLLMProvider } from '~/core/llm/mock.js'
import type { InferenceRequest, InferenceResponse, LLMError } from '~/core/llm/provider.js'
import type { SessionId } from '~/core/sessions/schema.js'
import { createTool } from '~/core/tools/definition.js'
import { ToolCallId } from '~/core/tools/schema.js'
import { Ok } from '~/lib/utils/result.js'
import { mailboxEvents } from '~/plugins/mailbox/state.js'
import { createTestPreset, TestHarness, type TestSession } from '~/testing/index.js'

const WORKER = AgentId('worker_1')

type Reply = InferenceResponse | LLMError

const say = (content: string | null): InferenceResponse => ({ content, toolCalls: [], finishReason: 'stop', metrics: MockLLMProvider.defaultMetrics() })
let calls = 0
const call = (name: string, input: unknown): InferenceResponse =>
	({ ...say(null), toolCalls: [{ id: ToolCallId(`call-${++calls}`), name, input }], finishReason: 'tool_calls' })

const EMPTY = say(null)
const REFUSED: LLMError = { type: 'refusal', message: 'The model refused to answer' }
const REJECTED: LLMError = { type: 'invalid_request', message: 'The provider rejected the request' }

/** Loses every write after the batch that stores a failed inference, as a process that dies there does. */
class CrashingEventStore extends MemoryEventStore {
	crashed = false

	protected override async doAppend(sessionId: SessionId, event: DomainEvent): Promise<void> {
		if (this.crashed) throw new Error('crashed')
		await super.doAppend(sessionId, event)
	}

	protected override async doAppendBatch(sessionId: SessionId, events: DomainEvent[]): Promise<void> {
		if (this.crashed) throw new Error('crashed')
		await super.doAppendBatch(sessionId, events)
		this.crashed = events.some((event) => event.type === 'inference_failed')
	}
}

const waitUntil = async (condition: () => boolean | Promise<boolean>, what: string) => {
	const deadline = Date.now() + 4_000
	while (!(await condition())) {
		if (Date.now() > deadline) throw new Error(`Timed out waiting until ${what}`)
		await Bun.sleep(5)
	}
}

const readPage = createTool({ name: 'read_page', description: 'Read', input: z.object({}), execute: async () => Ok('Text of the page') })

/** An orchestrator that starts a worker which reads a page and then gives `workerReplies`; both repeat their last reply. */
const setUp = (workerReplies: Reply[], parentReplies: Reply[] = [], eventStore = new MemoryEventStore()) => {
	const workerRequests: InferenceRequest[] = []
	const replies = { parent: [call('start_worker', { message: 'Summarize the page' }), ...parentReplies, say('WAITING')], worker: [call('read_page', {}), ...workerReplies] }
	const asked = { parent: 0, worker: 0 }
	const llmProvider = new MockLLMProvider((request) => {
		const who = request.systemPrompt.includes('Worker agent.') ? 'worker' : 'parent'
		if (who === 'worker') workerRequests.push({ ...request, messages: [...request.messages] })
		const reply = replies[who][Math.min(asked[who]++, replies[who].length - 1)]
		if ('type' in reply) throw reply
		return reply
	})
	const presets = [createTestPreset({
		agents: [{
			name: 'worker',
			system: 'Worker agent.',
			tools: [readPage],
			agents: [],
			errorResumeBackoff: { baseDelayMs: 1, maxDelayMs: 1 },
			plugins: [{ pluginName: 'mailbox', config: { sendCompletionMessage: true } }],
		}],
	})]
	return { workerRequests, replies, start: () => new TestHarness({ presets, llmProvider, eventStore }) }
}

const reportsOf = async (session: TestSession) =>
	(await session.getEventsByType(mailboxEvents, 'mailbox_message')).filter((e) => e.message.from === WORKER).map((e) => e.message.content)

describe('a sub-agent whose turn the model does not answer', () => {
	for (const [name, failures] of [['empty', [EMPTY, EMPTY, EMPTY]], ['refused', [REFUSED]]] as const) {
		it(`${name}: the parent learns of it, its resume is refused with advice, and a message makes the agent go on`, async () => {
			const { workerRequests, start } = setUp(
				[...failures, say('Summary done')],
				[say('WAITING'), call('resume_agent', { agentId: WORKER }), call('send_message', { to: WORKER, message: 'Summarize it in one line' })],
			)
			const harness = start()
			const session = await harness.createSession('test')
			await session.sendMessage('Start')
			await waitUntil(async () => (await reportsOf(session)).includes('Task completed.'), 'the worker finished')

			const reports = await reportsOf(session)
			expect(reports).toHaveLength(2)
			expect(reports[0]).toStartWith('Agent encountered an error: ')
			expect(reports[0]).toContain('There is nothing to resume')
			const parentHistory = JSON.stringify(session.state.agents.get(session.getEntryAgentId()!)?.conversationHistory)
			expect(parentHistory).toContain('The last turn of agent \\"worker_1\\" failed')
			// Page call, failed attempts and the answer: the refused resume sent nothing.
			expect(workerRequests).toHaveLength(1 + failures.length + 1)
			expect(JSON.stringify(workerRequests.at(-1)?.messages)).toContain('Summarize it in one line')
			await harness.shutdown()
		})
	}

	for (const [name, failure] of [['refused', REFUSED], ['rejected', REJECTED]] as const) {
		it(`${name}: the parent does not hear that the task is done when the agent is only rewound, and hears it once the agent did its work`, async () => {
			const { start } = setUp([failure, say('Summary done')])
			const harness = start()
			const session = await harness.createSession('test')
			await session.sendMessage('Start')
			await waitUntil(async () => (await reportsOf(session)).length === 1, 'the failure was reported')

			expect((await session.callPluginMethod('agents.rewind', { agentId: WORKER, messageIndex: 0 })).ok).toBe(true)
			await Bun.sleep(100)
			expect(await reportsOf(session)).toHaveLength(1)

			await session.callPluginMethod('mailbox.send', { toAgentId: WORKER, content: 'Summarize it in one line', debug: true })
			await waitUntil(async () => (await reportsOf(session)).length > 1, 'the worker reported its work')
			expect((await reportsOf(session)).slice(1)).toEqual(['Task completed.'])
			await harness.shutdown()
		})
	}

	it('stays silent about a rewound sub-agent after a restart too', async () => {
		const eventStore = new MemoryEventStore()
		const { start } = setUp([REFUSED], [], eventStore)
		const first = start()
		const session = await first.createSession('test')
		await session.sendMessage('Start')
		await waitUntil(async () => (await reportsOf(session)).length === 1, 'the failure was reported')
		await first.shutdown()
		await eventStore.append(session.sessionId, withSessionId(session.sessionId, agentEvents.create('agent_conversation_spliced', { agentId: WORKER, start: 0, deleteCount: 1 })))

		const second = start()
		await second.sessionManager.loadAllSessions()
		await Bun.sleep(100)
		expect(await reportsOf(session)).toHaveLength(1)
		await second.shutdown()
	})

	it('cannot be resumed from outside either, and the parent does not hear that the task is done', async () => {
		const { workerRequests, start } = setUp([REFUSED])
		const harness = start()
		const session = await harness.createSession('test')
		await session.sendMessage('Start')
		await waitUntil(async () => (await reportsOf(session)).length === 1, 'the failure was reported')

		const viaMethod = await session.callPluginMethod('agents.resume', { agentId: WORKER })
		expect(viaMethod).toMatchObject({ ok: false, error: { message: expect.stringContaining('There is nothing to resume') } })
		await expect(session.resumeAgent(WORKER)).rejects.toThrow('There is nothing to resume')
		await Bun.sleep(50)
		expect(workerRequests).toHaveLength(2)
		expect(await reportsOf(session)).toHaveLength(1)
		await harness.shutdown()
	})

	it('reports the failure after a restart when the process died before the parent heard of it', async () => {
		const eventStore = new CrashingEventStore()
		const { workerRequests, start } = setUp([REFUSED], [], eventStore)
		const first = start()
		const session = await first.createSession('test')
		await session.sendMessage('Start')
		await waitUntil(() => eventStore.crashed, 'the process died')
		await Bun.sleep(50)
		await first.shutdown().catch(() => {})
		expect(await reportsOf(session)).toEqual([])

		eventStore.crashed = false
		const second = start()
		await second.sessionManager.loadAllSessions()
		await waitUntil(async () => (await reportsOf(session)).length > 0, 'the parent heard of the failure')
		await Bun.sleep(50)
		const reports = await reportsOf(session)
		expect(reports).toHaveLength(1)
		expect(reports[0]).toStartWith('Agent encountered an error: The model refused to answer')

		// The restart made the agent pending; the refusal still says what to do instead.
		const restored = await second.sessionManager.getSession(session.sessionId)
		if (!restored.ok) throw new Error(restored.error.message)
		const refusal = { ok: false, error: { message: expect.stringContaining('There is nothing to resume') } }
		expect(await restored.value.callPluginMethod('agents.resume', { agentId: WORKER })).toMatchObject(refusal)
		expect(await restored.value.resumeAgent(WORKER)).toMatchObject(refusal)
		expect(workerRequests).toHaveLength(2)
		await second.shutdown()
	})
})
