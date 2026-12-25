import { afterEach, describe, expect, it } from 'bun:test'
import z from 'zod/v4'
import { type AgentId, agentIdSchema } from '~/core/agents/schema.js'
import { MemoryEventStore } from '~/core/events/memory.js'
import type { DomainEvent } from '~/core/events/types.js'
import { MockLLMProvider } from '~/core/llm/mock.js'
import { definePlugin, type PluginDefinition } from '~/core/plugins/plugin-builder.js'
import type { SessionId } from '~/core/sessions/schema.js'
import { mailboxEvents } from '~/plugins/mailbox/state.js'
import { createTestPreset, TestHarness, type TestSession } from '~/testing/index.js'

const harnesses: TestHarness[] = []
afterEach(async () => {
	for (const harness of harnesses.splice(0)) await harness.shutdown()
})

const waitUntil = async (condition: () => boolean, what: string) => {
	const deadline = Date.now() + 4_000
	while (!condition()) {
		if (Date.now() > deadline) throw new Error(`Timed out waiting until ${what}`)
		await Bun.sleep(5)
	}
}

const entryOf = (session: TestSession): AgentId => {
	const id = session.getEntryAgentId()
	if (!id) throw new Error('Expected an entry agent')
	return id
}

type Pause = () => Promise<void>

/** Stores a pause late, and can start one while the result of a hook is being stored. */
class SlowPauseStore extends MemoryEventStore {
	pauseArrived = false
	whileStoringHookResult: Pause | undefined
	override async append(sessionId: SessionId, event: DomainEvent): Promise<void> {
		if (event.type === 'handler_completed' && this.whileStoringHookResult) {
			void this.whileStoringHookResult()
			this.whileStoringHookResult = undefined
			await Bun.sleep(30)
		}
		await super.append(sessionId, event)
	}
	override async appendBatch(sessionId: SessionId, events: DomainEvent[]): Promise<void> {
		if (events.some((event) => event.type === 'agent_paused')) {
			this.pauseArrived = true
			await Bun.sleep(30)
		}
		await super.appendBatch(sessionId, events)
	}
}

/** A session whose plugin gets `pause`, which pauses the entry agent by hand. */
async function setUp(plugin: (pause: Pause) => PluginDefinition<string, void, void>, eventStore = new MemoryEventStore(), more: PluginDefinition<string, void, void>[] = []) {
	let calls = 0
	let session: TestSession | undefined
	const harness = new TestHarness({
		eventStore,
		presets: [createTestPreset({ agents: [{ name: 'worker', system: 'Worker agent.', tools: [], agents: [] }] })],
		llmProvider: new MockLLMProvider(() => {
			calls++
			return { content: `Answer ${calls}`, toolCalls: [], finishReason: 'stop', metrics: MockLLMProvider.defaultMetrics() }
		}),
		systemPlugins: [plugin(async () => {
			if (!session) throw new Error('No session yet')
			await session.pauseAgent(entryOf(session), 'Hold on')
		}), ...more],
	})
	harnesses.push(harness)
	session = await harness.createSession('test')
	return { session, callCount: () => calls }
}

/** The pause holds, its reason too, and the resumed agent answers the message once. */
async function expectPauseHeld(session: TestSession, callCount: () => number, callsBefore: number) {
	const agentId = entryOf(session)
	await waitUntil(() => session.state.agents.get(agentId)?.status === 'paused', 'the agent paused')
	// Longer than the debounce, so a turn that goes on would show.
	await Bun.sleep(100)
	expect(callCount()).toBe(callsBefore)
	expect(session.state.agents.get(agentId)).toMatchObject({ status: 'paused', pauseReason: 'manual', pauseMessage: 'Hold on' })
	expect(await session.getEventsByType('agent_paused')).toHaveLength(1)

	await session.resumeAgent(agentId)
	await waitUntil(() => session.state.agents.get(agentId)?.turnNumber === 1, 'the turn was answered')
	expect(callCount()).toBe(callsBefore + 1)
	const history = session.state.agents.get(agentId)?.conversationHistory ?? []
	expect(history.map((message) => message.role)).toEqual(['user', 'assistant'])
	expect(JSON.stringify(history[0]).split('Summarize the page')).toHaveLength(2)
}

describe('a pause made around a model call', () => {
	it('stays when it is made during a beforeInference hook', async () => {
		let asked = 0
		const { session, callCount } = await setUp((pause) => definePlugin('pauses-before').hook('beforeInference', async () => {
			if (++asked === 1) await pause()
			return null
		}).build())
		await session.sendMessage('Summarize the page')
		await expectPauseHeld(session, callCount, 0)
	})

	it('stays when it is still being stored as the call is about to start', async () => {
		let asked = 0
		const eventStore = new SlowPauseStore()
		const { session, callCount } = await setUp((pause) => definePlugin('pauses-before').hook('beforeInference', async () => {
			if (++asked === 1) {
				void pause()
				await waitUntil(() => eventStore.pauseArrived, 'the pause reached the store')
				expect(session.state.agents.get(entryOf(session))?.status).not.toBe('paused')
			}
			return null
		}).build(), eventStore)
		await session.sendMessage('Summarize the page')
		await expectPauseHeld(session, callCount, 0)
	})

	it('stays when an afterInference hook then asks for a retry', async () => {
		let asked = 0
		const { session, callCount } = await setUp((pause) => definePlugin('retries-after').hook('afterInference', async () => {
			if (++asked > 1) return null
			await pause()
			return { action: 'retry' }
		}).build())
		await session.sendMessage('Summarize the page')
		await expectPauseHeld(session, callCount, 1)
	})

	it('is not replaced by the pause of a hook when it is stored first', async () => {
		let asked = 0
		const eventStore = new SlowPauseStore()
		const { session, callCount } = await setUp((pause) => definePlugin('pauses-twice').hook('beforeInference', async () => {
			if (++asked > 1) return null
			eventStore.whileStoringHookResult = pause
			return { action: 'pause', reason: 'From the hook' }
		}).build(), eventStore)
		await session.sendMessage('Summarize the page')
		await expectPauseHeld(session, callCount, 0)
	})

	it('keeps the rest of the beforeInference hooks from running', async () => {
		let ran = 0
		let later = 0
		const { session, callCount } = await setUp((pause) => definePlugin('pauses-before').order(1).hook('beforeInference', async () => {
			if (++ran === 1) await pause()
			return null
		}).build(), new MemoryEventStore(), [definePlugin('runs-later').order(2).hook('beforeInference', async () => {
			later++
			return null
		}).build()])
		await session.sendMessage('Summarize the page')
		await expectPauseHeld(session, callCount, 0)
		expect(later).toBe(1)
	})

	it('is not replaced by the pause the same hook asks for', async () => {
		let asked = 0
		const { session, callCount } = await setUp((pause) => definePlugin('pauses-twice').hook('beforeInference', async () => {
			if (++asked > 1) return null
			await pause()
			return { action: 'pause', reason: 'From the hook' }
		}).build())
		await session.sendMessage('Summarize the page')
		await expectPauseHeld(session, callCount, 0)
	})
})

describe('agents.pause', () => {
	it('runs the onPause hooks once, so the parent is told once', async () => {
		const paused: Array<string | undefined> = []
		const { session } = await setUp(() => definePlugin('sees-pauses').hook('onPause', async (ctx) => {
			paused.push(ctx.reason)
			return null
		}).build())
		const spawned = await session.callPluginMethod('agents.spawn', { definitionName: 'worker', parentId: entryOf(session) })
		if (!spawned.ok) throw new Error(spawned.error.message)
		const { agentId } = z.object({ agentId: agentIdSchema }).parse(spawned.value)

		expect((await session.callPluginMethod('agents.pause', { agentId, message: 'Hold on' })).ok).toBe(true)
		expect(session.state.agents.get(agentId)).toMatchObject({ status: 'paused', pauseReason: 'manual', pauseMessage: 'Hold on' })
		expect(paused).toEqual(['Hold on'])
		const reports = (await session.getEventsByType(mailboxEvents, 'mailbox_message')).filter((event) => event.message.from === agentId)
		expect(reports.map((event) => event.message.content)).toEqual([`<child-paused agent="${agentId}">Hold on</child-paused>`])

		const again = await session.callPluginMethod('agents.pause', { agentId })
		expect(again).toMatchObject({ ok: false, error: { message: expect.stringContaining('already paused') } })
		expect(paused).toHaveLength(1)
	})

	it('pauses once when it is called twice at the same time', async () => {
		const { session } = await setUp(() => definePlugin('does-nothing').build())
		const spawned = await session.callPluginMethod('agents.spawn', { definitionName: 'worker', parentId: entryOf(session) })
		if (!spawned.ok) throw new Error(spawned.error.message)
		const { agentId } = z.object({ agentId: agentIdSchema }).parse(spawned.value)

		const results = await Promise.all(['First', 'Second'].map((message) => session.callPluginMethod('agents.pause', { agentId, message })))
		expect(results.map((result) => result.ok)).toEqual([true, false])
		expect(session.state.agents.get(agentId)?.pauseMessage).toBe('First')
		const reports = (await session.getEventsByType(mailboxEvents, 'mailbox_message')).filter((event) => event.message.from === agentId)
		expect(reports).toHaveLength(1)
	})
})
