import { afterEach, describe, expect, it } from 'bun:test'
import z from 'zod/v4'
import { COMMUNICATOR_ROLE } from '~/core/agents/agent-roles.js'
import { AgentId, agentIdSchema } from '~/core/agents/schema.js'
import { agentEvents, agentStopSchema } from '~/core/agents/state.js'
import { MemoryEventStore } from '~/core/events/memory.js'
import { withSessionId } from '~/core/events/test-helpers.js'
import { MockLLMProvider } from '~/core/llm/mock.js'
import type { InferenceRequest } from '~/core/llm/provider.js'
import type { SessionId } from '~/core/sessions/schema.js'
import { MessageId } from '~/plugins/mailbox/schema.js'
import { mailboxEvents } from '~/plugins/mailbox/state.js'
import { userChatEvents } from '~/plugins/user-chat/plugin.js'
import { ChatMessageId } from '~/plugins/user-chat/schema.js'
import { workerEvents, workerPlugin } from '~/plugins/workers/index.js'
import { WorkerId } from '~/plugins/workers/worker.js'
import { createTestPreset, TestHarness, type TestSession } from '~/testing/index.js'

const harnesses: TestHarness[] = []
afterEach(async () => {
	for (const harness of harnesses.splice(0)) await harness.shutdown()
})

const WORKER = { name: 'worker', system: 'You are the worker.', tools: [], agents: ['helper'] }
const HELPER = { name: 'helper', system: 'You are the helper.', tools: [], agents: [] }
const REASON = 'The preset no longer defines the agent'

/** A runtime over `eventStore` whose preset defines `agents`; `requests` are the calls it makes. */
function start(eventStore: MemoryEventStore, agents = [WORKER, HELPER]) {
	const requests: InferenceRequest[] = []
	const harness = new TestHarness({
		eventStore,
		systemPlugins: [workerPlugin],
		presets: [createTestPreset({ orchestratorSystem: 'You are the lead.', agents, plugins: [workerPlugin.configure({ workers: [] })] })],
		llmProvider: new MockLLMProvider((request) => {
			requests.push(request)
			return { content: 'Fine.', toolCalls: [], finishReason: 'stop', metrics: MockLLMProvider.defaultMetrics() }
		}),
	})
	harnesses.push(harness)
	return {
		harness,
		callsOf: (role: 'lead' | 'worker' | 'helper') => requests.filter((request) => request.systemPrompt.includes(`You are the ${role}.`)),
	}
}

const spawn = async (session: TestSession, definitionName: string, parentId: AgentId): Promise<AgentId> => {
	const result = await session.callPluginMethod('agents.spawn', { definitionName, parentId })
	if (!result.ok) throw new Error(result.error.message)
	return z.object({ agentId: agentIdSchema }).parse(result.value).agentId
}

const waitUntil = async (condition: () => boolean, what: string) => {
	const deadline = Date.now() + 4_000
	while (!condition()) {
		if (Date.now() > deadline) throw new Error(`Timed out waiting until ${what}`)
		await Bun.sleep(5)
	}
}

const entryOf = (session: TestSession): AgentId => {
	const entry = session.getEntryAgentId()
	if (!entry) throw new Error('Expected entry agent')
	return entry
}

/** A stored session with some history, a worker and the worker's helper. `busy` leaves the worker with an unanswered message. */
async function storedSession({ busy }: { busy: boolean }) {
	const eventStore = new MemoryEventStore()
	const { harness, callsOf } = start(eventStore)
	const session = await harness.createSession('test')
	await session.sendAndWaitForIdle('Plan the page')
	const leadId = entryOf(session)
	const workerId = await spawn(session, 'worker', leadId)
	const helperId = await spawn(session, 'helper', workerId)
	await session.sendMessageToAgent(workerId, 'Write the intro')
	await session.waitForIdle()
	if (busy) {
		// Sent while paused and resumed in the log alone, so no runtime ever answered it.
		await session.pauseAgent(workerId)
		await waitUntil(() => callsOf('lead').length === 2, 'the lead read about the pause')
		await session.sendMessageToAgent(workerId, 'Write the summary')
		await eventStore.append(session.sessionId, withSessionId(session.sessionId, agentEvents.create('agent_resumed', { agentId: workerId })))
	}
	await harness.shutdown()
	return { eventStore, sessionId: session.sessionId, leadId, workerId, helperId }
}

/** What `sessions.get` lists as stopped. */
const stopsOf = async (session: TestSession) => {
	const result = await session.callPluginMethod('sessions.get', {})
	if (!result.ok) throw new Error(result.error.message)
	return z.object({ stoppedAgents: z.array(agentStopSchema) }).parse(result.value).stoppedAgents
}
const append = async (eventStore: MemoryEventStore, sessionId: SessionId, ...events: Parameters<typeof withSessionId>[1][]) => {
	for (const event of events) await eventStore.append(sessionId, withSessionId(sessionId, event))
}
const mentions = (requests: InferenceRequest[], text: string) => JSON.stringify(requests.at(-1)?.messages ?? []).split(text).length - 1
const reportsIn = async (eventStore: MemoryEventStore, session: TestSession) =>
	(await eventStore.load(session.sessionId)).filter((event) => event.type === 'mailbox_message' && JSON.stringify(event).includes(REASON))

describe('a stored session whose agent is not in the preset any more', () => {
	it('opens with its history, shows the agent as paused with the reason, runs the others and closes', async () => {
		const { eventStore, sessionId, workerId, helperId } = await storedSession({ busy: false })
		const { harness, callsOf } = start(eventStore, [HELPER])
		const session = await harness.openSession(sessionId)

		expect(session.state.agents.get(workerId)?.conversationHistory.length).toBeGreaterThan(0)
		expect(await stopsOf(session)).toMatchObject([{ agentId: workerId, kind: 'paused', message: expect.stringContaining(REASON) }])

		await session.sendMessage('Go on')
		await session.sendMessageToAgent(helperId, 'Check the links')
		await waitUntil(() => callsOf('lead').length > 0 && callsOf('helper').length > 0, 'the other agents answered')
		expect(callsOf('worker')).toHaveLength(0)
		// It finished before it went missing, so its parent waits for nothing.
		expect(await reportsIn(eventStore, session)).toHaveLength(0)

		await session.close()
		const closed = await harness.openSession(sessionId)
		expect(closed.state.status).toBe('closed')
		expect(await stopsOf(closed)).toHaveLength(1)
	})

	it('tells the parent once that the agent stopped, over later loads too', async () => {
		const { eventStore, sessionId } = await storedSession({ busy: true })
		const first = start(eventStore, [HELPER])
		await first.harness.openSession(sessionId)
		await waitUntil(() => first.callsOf('lead').length === 1, 'the lead read the report')
		expect(mentions(first.callsOf('lead'), REASON)).toBe(1)
		await first.harness.shutdown()

		const second = start(eventStore, [HELPER])
		const session = await second.harness.openSession(sessionId)
		await Bun.sleep(50)
		expect(second.callsOf('lead')).toHaveLength(0)
		expect(await reportsIn(eventStore, session)).toHaveLength(1)
	})

	it('goes on with the agent once a later preset defines it again', async () => {
		const { eventStore, sessionId, workerId } = await storedSession({ busy: true })
		const without = start(eventStore, [HELPER])
		const session = await without.harness.openSession(sessionId)
		await waitUntil(() => without.callsOf('lead').length === 1, 'the lead read the report')
		const pauses = (await eventStore.load(session.sessionId)).filter((event) => event.type === 'agent_paused')
		expect(JSON.stringify(pauses)).not.toContain(REASON)
		await without.harness.shutdown()

		const again = start(eventStore)
		const reopened = await again.harness.openSession(sessionId)
		await waitUntil(() => again.callsOf('worker').length === 1, 'the worker went on')
		await waitUntil(() => reopened.state.agents.get(workerId)?.status === 'pending', 'the worker finished')
		expect(mentions(again.callsOf('worker'), 'Write the summary')).toBe(1)
		expect(await stopsOf(reopened)).toHaveLength(0)
	})

	it('reports a second absence after the agent worked in between', async () => {
		const { eventStore, sessionId, workerId } = await storedSession({ busy: true })
		const without = start(eventStore, [HELPER])
		await without.harness.openSession(sessionId)
		await waitUntil(() => without.callsOf('lead').length === 1, 'the lead read the report')
		await without.harness.shutdown()
		const again = start(eventStore)
		const session = await again.harness.openSession(sessionId)
		await waitUntil(() => again.callsOf('worker').length === 1, 'the worker went on')
		await session.waitForIdle()
		await again.harness.shutdown()
		// An answer is due again: resumed in the log, never run.
		await eventStore.append(sessionId, withSessionId(sessionId, agentEvents.create('agent_resumed', { agentId: workerId })))

		const gone = start(eventStore, [HELPER])
		await gone.harness.openSession(sessionId)
		await waitUntil(() => gone.callsOf('lead').length === 1, 'the lead read the second report')
	})

	it('refuses to resume or rewind the agent and says why', async () => {
		const { eventStore, sessionId, workerId } = await storedSession({ busy: false })
		const session = await start(eventStore, [HELPER]).harness.openSession(sessionId)

		for (const [method, input] of [['agents.resume', { agentId: workerId }], ['agents.rewind', { agentId: workerId, messageIndex: 0 }]] as const) {
			const result = await session.callPluginMethod(method, input)
			expect(result).toMatchObject({ ok: false, error: { message: expect.stringContaining(REASON) } })
		}
		await expect(session.resumeAgent(workerId)).rejects.toThrow(REASON)
		expect(session.state.agents.get(workerId)?.status).toBe('paused')
	})

	it('refuses work from the parent, but keeps what a child reports and passes the stop on to the grandparent', async () => {
		const { eventStore, sessionId, leadId, workerId, helperId } = await storedSession({ busy: false })
		const { harness, callsOf } = start(eventStore, [HELPER])
		const session = await harness.openSession(sessionId)

		const fromParent = await session.callPluginMethod('mailbox.send', { fromAgentId: leadId, toAgentId: workerId, content: 'One more thing' })
		expect(fromParent).toMatchObject({ ok: false, error: { message: expect.stringContaining(REASON) } })

		const fromChild = await session.callPluginMethod('mailbox.send', { fromAgentId: helperId, toAgentId: workerId, content: 'Links are fine' })
		expect(fromChild.ok).toBe(true)
		await waitUntil(() => callsOf('lead').length === 1, 'the lead read the report')
		expect(mentions(callsOf('lead'), REASON)).toBe(1)
	})

	it('wakes nobody on a load that holds interrupted work, and tells the parent once the user writes', async () => {
		const { eventStore, sessionId } = await storedSession({ busy: true })
		const { harness, callsOf } = start(eventStore, [HELPER])
		await harness.sessionManager.loadAllSessions({ resume: false })
		const session = await harness.openSession(sessionId)
		await Bun.sleep(50)
		expect(callsOf('lead')).toHaveLength(0)

		await session.sendMessage('Go on')
		await waitUntil(() => mentions(callsOf('lead'), REASON) === 1, 'the lead read the report')
	})

	it('tells the lead when the chain below it is gone and only the end of it has work', async () => {
		const { eventStore, sessionId, workerId, helperId } = await storedSession({ busy: false })
		await append(eventStore, sessionId, agentEvents.create('agent_resumed', { agentId: helperId }))
		const { harness, callsOf } = start(eventStore, [])
		const session = await harness.openSession(sessionId)
		await waitUntil(() => callsOf('lead').length === 1, 'the lead read the report')
		expect(mentions(callsOf('lead'), `child-paused agent=\\"${workerId}`)).toBe(1)
		expect(await reportsIn(eventStore, session)).toHaveLength(1)
	})

	it.each([
		['a question the user has not answered', (workerId: AgentId) => [
			userChatEvents.create('user_question_asked', { agentId: workerId, messageId: ChatMessageId('m90'), question: 'Which tone?', inputType: { type: 'text' } }),
		]],
		['a question the user has not answered, but wrote to the lead since', (workerId: AgentId, leadId: AgentId) => [
			userChatEvents.create('user_question_asked', { agentId: workerId, messageId: ChatMessageId('m90'), question: 'Which tone?', inputType: { type: 'text' } }),
			userChatEvents.create('user_chat_message_received', { agentId: leadId, messageId: ChatMessageId('m91'), content: 'How is it going?', timestamp: Date.now() }),
			userChatEvents.create('user_chat_messages_consumed', { agentId: leadId, messageIds: [ChatMessageId('m91')] }),
		]],
		['a message from the user it has not read', (workerId: AgentId) => [
			userChatEvents.create('user_chat_message_received', { agentId: workerId, messageId: ChatMessageId('m90'), content: 'Shorter, please', timestamp: Date.now() }),
		]],
		['a background worker', (workerId: AgentId) => [
			workerEvents.create('worker_started', { workerId: WorkerId('w1'), agentId: workerId, workerType: 'crawl', config: {} }),
		]],
	])('tells the parent when the agent ended its turn with %s', async (_what, eventsFor) => {
		const { eventStore, sessionId, leadId, workerId } = await storedSession({ busy: false })
		await append(eventStore, sessionId, ...eventsFor(workerId, leadId))
		const { harness, callsOf } = start(eventStore, [HELPER])
		await harness.openSession(sessionId)
		await waitUntil(() => mentions(callsOf('lead'), REASON) === 1, 'the lead read the report')
	})

	it.each([['before', [WORKER, HELPER]], ['after', [HELPER]]])(
		'keeps the hold over a later load when the definition was gone %s it',
		async (_when, agentsOfHeldLoad) => {
			const { eventStore, sessionId, leadId, workerId } = await storedSession({ busy: true })
			const held = start(eventStore, agentsOfHeldLoad)
			await held.harness.sessionManager.loadAllSessions({ resume: false })
			expect((await held.harness.openSession(sessionId)).state.agents.get(leadId)?.status).not.toBe('paused')
			await held.harness.shutdown()

			const without = start(eventStore, [HELPER])
			const session = await without.harness.openSession(sessionId)
			await Bun.sleep(50)
			expect(without.callsOf('lead')).toHaveLength(0)
			await without.harness.shutdown()

			const again = start(eventStore)
			await again.harness.openSession(sessionId)
			await Bun.sleep(50)
			expect(again.callsOf('worker')).toHaveLength(0)
			await again.harness.shutdown()

			const last = start(eventStore, [HELPER])
			const released = await last.harness.openSession(sessionId)
			await released.sendMessage('Go on')
			await waitUntil(() => mentions(last.callsOf('lead'), REASON) === 1, 'the lead read the report')
			expect(released.state.agents.get(workerId)?.status).toBe('paused')
			expect(await reportsIn(eventStore, session)).toHaveLength(1)
		},
	)

	it('keeps the hold over a later load when only a background worker of the agent was held', async () => {
		const { eventStore, sessionId, workerId } = await storedSession({ busy: false })
		await append(eventStore, sessionId, workerEvents.create('worker_started', { workerId: WorkerId('w1'), agentId: workerId, workerType: 'crawl', config: {} }))
		const held = start(eventStore, [HELPER])
		await held.harness.sessionManager.loadAllSessions({ resume: false })
		await held.harness.shutdown()

		const later = start(eventStore, [HELPER])
		const session = await later.harness.openSession(sessionId)
		await Bun.sleep(50)
		expect(later.callsOf('lead')).toHaveLength(0)
		await session.sendMessage('Go on')
		await waitUntil(() => mentions(later.callsOf('lead'), REASON) === 1, 'the lead read the report')
	})

	it('goes on with a held agent that comes back after the user released the hold', async () => {
		const { eventStore, sessionId } = await storedSession({ busy: true })
		const without = start(eventStore, [HELPER])
		await without.harness.sessionManager.loadAllSessions({ resume: false })
		const session = await without.harness.openSession(sessionId)
		await session.sendMessage('Go on')
		await waitUntil(() => mentions(without.callsOf('lead'), REASON) === 1, 'the lead read the report')
		expect(await stopsOf(session)).toHaveLength(1)
		await without.harness.shutdown()

		const again = start(eventStore)
		await again.harness.openSession(sessionId)
		await waitUntil(() => again.callsOf('worker').length === 1, 'the worker went on')
	})

	it('tells the parent once when two children report to the agent at the same time', async () => {
		const { eventStore, sessionId, workerId, helperId } = await storedSession({ busy: false })
		const { harness } = start(eventStore, [HELPER])
		const session = await harness.openSession(sessionId)
		const send = () => session.callPluginMethod('mailbox.send', { fromAgentId: helperId, toAgentId: workerId, content: 'Links are fine' })
		await Promise.all([send(), send()])
		expect(await reportsIn(eventStore, session)).toHaveLength(1)
	})

	it('reports again when the agent is gone before it started on new work', async () => {
		const { eventStore, sessionId, leadId, workerId } = await storedSession({ busy: true })
		const without = start(eventStore, [HELPER])
		await without.harness.openSession(sessionId)
		await waitUntil(() => without.callsOf('lead').length === 1, 'the lead read the report')
		await without.harness.shutdown()
		await append(eventStore, sessionId, mailboxEvents.create('mailbox_message', {
			toAgentId: workerId,
			message: { id: MessageId('m900'), from: leadId, content: 'Another try', timestamp: Date.now(), consumed: false },
		}))

		const gone = start(eventStore, [HELPER])
		await gone.harness.openSession(sessionId)
		await waitUntil(() => gone.callsOf('lead').length === 1, 'the lead read the second report')
	})

	it('refuses to start an agent under it', async () => {
		const { eventStore, sessionId, workerId } = await storedSession({ busy: false })
		const session = await start(eventStore, [HELPER]).harness.openSession(sessionId)
		const spawned = await session.callPluginMethod('agents.spawn', { definitionName: 'helper', parentId: workerId, message: 'Go' })
		expect(spawned).toMatchObject({ ok: false, error: { message: expect.stringContaining(REASON) } })
	})

	it('refuses a message of the orchestrator to a communicator the preset does not have', async () => {
		const { eventStore, sessionId, leadId } = await storedSession({ busy: false })
		await append(eventStore, sessionId, agentEvents.create('agent_spawned', { agentId: AgentId('communicator_1'), definitionName: COMMUNICATOR_ROLE, parentId: null }))
		const session = await start(eventStore).harness.openSession(sessionId)
		const sent = await session.callPluginMethod('mailbox.send', { fromAgentId: leadId, toAgentId: 'communicator_1', content: 'Tell the user' })
		expect(sent).toMatchObject({ ok: false, error: { message: expect.stringContaining(REASON) } })
	})

	it('can be forked', async () => {
		const { eventStore, sessionId, workerId } = await storedSession({ busy: true })
		const { harness } = start(eventStore, [HELPER])
		const events = await eventStore.load(sessionId)
		const fork = await harness.sessionManager.forkSession(sessionId, events.length - 1)
		if (!fork.ok) throw new Error(fork.error.message)
		expect(fork.value.state.agents.get(workerId)).toMatchObject({ status: 'paused', pauseMessage: expect.stringContaining(REASON) })
	})
})
