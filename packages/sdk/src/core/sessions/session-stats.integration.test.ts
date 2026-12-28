import { afterEach, describe, expect, it } from 'bun:test'
import z from 'zod/v4'
import type { AgentId } from '~/core/agents/schema.js'
import type { MemoryEventStore } from '~/core/events/memory.js'
import { MockLLMProvider } from '~/core/llm/mock.js'
import type { InferenceResponse, LLMError } from '~/core/llm/provider.js'
import type { InterruptedWorkHold } from '~/core/sessions/session-manager.js'
import { createTool } from '~/core/tools/definition.js'
import { ToolCallId } from '~/core/tools/schema.js'
import { Ok } from '~/lib/utils/result.js'
import { createTimerScheduler, type LiveScheduler } from '~/platform/scheduler.js'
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

const say = (content: string | null): InferenceResponse => ({ content, toolCalls: [], finishReason: 'stop', metrics: MockLLMProvider.defaultMetrics() })
const readPageCall: InferenceResponse = { ...say(null), toolCalls: [{ id: ToolCallId('call-1'), name: 'read_page', input: {} }], finishReason: 'tool_calls' }
const REJECTED: LLMError = { type: 'invalid_request', message: 'Provider returned error' }

/** Delivers wakes like the default scheduler, except that while `stopped` it keeps them until `release`. */
class StoppableScheduler implements LiveScheduler {
	stopped = false
	private readonly inner = createTimerScheduler()
	private readonly kept = new Set<string>()

	onWake(handler: (key: string) => void | Promise<void>): void {
		this.inner.onWake(handler)
	}
	async wake(key: string, delayMs: number): Promise<void> {
		if (this.stopped) this.kept.add(key)
		else await this.inner.wake(key, delayMs)
	}
	async cancel(key: string): Promise<void> {
		this.kept.delete(key)
		await this.inner.cancel(key)
	}
	async release(): Promise<void> {
		this.stopped = false
		for (const key of this.kept) await this.inner.wake(key, 0)
		this.kept.clear()
	}
}

/** The first request calls a tool, every later one gets `next`. The scheduler stops as the tool runs. */
function createHarness(options: { next?: InferenceResponse | LLMError; eventStore?: MemoryEventStore; holdInterruptedWork?: InterruptedWorkHold } = {}) {
	const { next = say('Done'), ...harnessOptions } = options
	const scheduler = new StoppableScheduler()
	const readPage = createTool({
		name: 'read_page',
		description: 'Read',
		input: z.object({}),
		execute: async () => {
			scheduler.stopped = true
			return Ok('Text of the page')
		},
	})
	let asked = 0
	const llmProvider = new MockLLMProvider(() => {
		const reply = ++asked === 1 ? readPageCall : next
		if ('type' in reply) throw reply
		return reply
	})
	const base = createTestPreset()
	const preset = { ...base, orchestrator: { ...base.orchestrator, tools: [readPage] } }
	const harness = new TestHarness({ presets: [preset], llmProvider, scheduler, ...harnessOptions })
	harnesses.push(harness)
	return { harness, scheduler }
}

const entryOf = (session: TestSession): AgentId => {
	const id = session.getEntryAgentId()
	if (!id) throw new Error('Expected an entry agent')
	return id
}

const entryState = (session: TestSession) => session.state.agents.get(entryOf(session))

const workingAgents = async (harness: TestHarness) => {
	const { pendingAgents, processingAgents } = await harness.sessionManager.getStats()
	return { pendingAgents, processingAgents }
}

/** An agent whose tool has finished and whose next inference has not started. */
async function betweenSteps(options: { next?: InferenceResponse | LLMError } = {}) {
	const { harness, scheduler } = createHarness(options)
	const session = await harness.createSession('test')
	await session.sendMessage('Summarize the page')
	await waitUntil(() => entryState(session)?.pendingToolResults.length === 1, 'the tool finished')
	expect(entryState(session)?.status).toBe('pending')
	return { harness, scheduler, session }
}

const NOBODY = { pendingAgents: 0, processingAgents: 0 }

describe('getStats', () => {
	it('counts an agent between two steps of a turn as pending, and not once it is finished', async () => {
		const { harness, scheduler, session } = await betweenSteps()
		expect(await workingAgents(harness)).toEqual({ pendingAgents: 1, processingAgents: 0 })

		await scheduler.release()
		await waitUntil(() => entryState(session)?.completionHandled === true, 'the agent finished')
		expect(await workingAgents(harness)).toEqual(NOBODY)
	})

	const holds: Array<[string, InterruptedWorkHold]> = [['restored', { restored: true }], ['idle', { idleForMs: 1 }]]
	it.each(holds)('does not count the interrupted work of a session held as %s', async (_, holdInterruptedWork) => {
		const source = await betweenSteps()
		await source.harness.shutdown()
		await Bun.sleep(5)

		const { harness } = createHarness({ eventStore: source.harness.eventStore, holdInterruptedWork })
		await harness.sessionManager.loadAllSessions()
		const session = await harness.openSession(source.session.sessionId)
		expect(entryState(session)).toMatchObject({ status: 'paused', pauseResumesOnInput: true })
		expect(entryState(session)?.pendingToolResults).toHaveLength(1)
		expect(await workingAgents(harness)).toEqual(NOBODY)
	})

	it('does not count an agent paused between two steps', async () => {
		const { harness, session } = await betweenSteps()
		await session.pauseAgent(entryOf(session))
		expect(entryState(session)?.pendingToolResults).toHaveLength(1)
		expect(await workingAgents(harness)).toEqual(NOBODY)
	})

	it('does not count an agent whose next step failed', async () => {
		const { harness, scheduler, session } = await betweenSteps({ next: REJECTED })
		await scheduler.release()
		await waitUntil(() => entryState(session)?.status === 'errored', 'the next step failed')
		expect(entryState(session)?.pendingToolResults).toHaveLength(1)
		expect(await workingAgents(harness)).toEqual(NOBODY)
	})

	it('does not count an agent of a closed session', async () => {
		const { harness, session } = await betweenSteps()
		await session.close()
		// Resident again, as a client that opens the closed session leaves it.
		const closed = await harness.openSession(session.sessionId)
		expect(entryState(closed)).toMatchObject({ status: 'pending' })
		expect(entryState(closed)?.pendingToolResults).toHaveLength(1)
		expect(await workingAgents(harness)).toEqual(NOBODY)
	})
})
