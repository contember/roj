import { afterEach, describe, expect, it } from 'bun:test'
import z from 'zod/v4'
import type { DebounceCallback } from '~/core/agents/debounce.js'
import { AgentId } from '~/core/agents/schema.js'
import { getAgentStop } from '~/core/agents/state.js'
import { MockLLMProvider } from '~/core/llm/mock.js'
import type { InferenceRequest, InferenceResponse, LLMError } from '~/core/llm/provider.js'
import { definePlugin } from '~/core/plugins/plugin-builder.js'
import { createTool } from '~/core/tools/definition.js'
import { ToolCallId } from '~/core/tools/schema.js'
import { Ok } from '~/lib/utils/result.js'
import { mailboxEvents } from '~/plugins/mailbox/state.js'
import { createTestPreset, TestHarness, type TestSession } from '~/testing/index.js'

const WORKER = AgentId('worker_1')

const harnesses: TestHarness[] = []
afterEach(async () => {
	for (const harness of harnesses.splice(0)) await harness.shutdown()
})

const waitUntil = async (condition: () => boolean | Promise<boolean>, what: string) => {
	const deadline = Date.now() + 4_000
	while (!(await condition())) {
		if (Date.now() > deadline) throw new Error(`Timed out waiting until ${what}`)
		await Bun.sleep(5)
	}
}

const say = (content: string | null): InferenceResponse => ({ content, toolCalls: [], finishReason: 'stop', metrics: MockLLMProvider.defaultMetrics() })
const call = (name: string, input: unknown): InferenceResponse => ({ ...say(null), toolCalls: [{ id: ToolCallId(`call-${name}`), name, input }], finishReason: 'tool_calls' })
const REJECTED: LLMError = { type: 'invalid_request', message: 'Provider returned error', providerError: { statusCode: 400, body: '{}' } }

type HookName = 'hasPendingMessages' | 'getPendingMessages' | 'beforeDequeue' | 'markConsumed' | 'markRejected'

/** A source with one note, queued as soon as the tool runs. `broken` is the hook that throws until it is mended. */
class NoteSource {
	pending = false
	broken: HookName | undefined
	readonly calls: Record<HookName, number> = { hasPendingMessages: 0, getPendingMessages: 0, beforeDequeue: 0, markConsumed: 0, markRejected: 0 }

	private enter(hook: HookName): void {
		if (!this.pending) return
		this.calls[hook]++
		if (this.broken === hook) throw new Error('the queue is down')
	}

	readonly plugin = definePlugin('notes')
		.dequeue({
			hasPendingMessages: () => {
				this.enter('hasPendingMessages')
				return this.pending
			},
			getPendingMessages: () => {
				this.enter('getPendingMessages')
				return this.pending ? { messages: [{ role: 'user', content: 'Mind the deadline' }], token: 'note' } : null
			},
			markConsumed: async () => {
				this.enter('markConsumed')
				this.pending = false
			},
			markRejected: async () => {
				this.enter('markRejected')
				this.pending = false
				return true
			},
		})
		.beforeDequeue(() => {
			this.enter('beforeDequeue')
			return null
		})
		.build()
}

interface Options {
	debounceCallback?: DebounceCallback
	notes?: NoteSource
	replies?: Array<InferenceResponse | LLMError>
	onTool?: () => void
	/** Runs as the request that carries the tool results is sent. */
	onAnswer?: () => void
}

/** The entry agent, or its worker, reads a page and then gives `replies`. */
async function setUp(reader: 'entry' | 'worker', { debounceCallback, notes, replies = [say('Done')], onTool, onAnswer }: Options) {
	const readPage = createTool({
		name: 'read_page',
		description: 'Read',
		input: z.object({}),
		execute: async () => {
			onTool?.()
			return Ok('Text of the page')
		},
	})
	const requests: InferenceRequest[] = []
	let parentAsked = false
	const base = createTestPreset({ agents: [{ name: 'worker', system: 'Worker agent.', tools: [readPage], agents: [] }] })
	const harness = new TestHarness({
		presets: [{ ...base, orchestrator: { ...base.orchestrator, tools: [readPage], debounceCallback, checkIntervalMs: 5 } }],
		llmProvider: new MockLLMProvider((request) => {
			if (reader === 'worker' && !request.systemPrompt.includes('Worker agent.')) {
				if (parentAsked) return say('WAITING')
				parentAsked = true
				return call('start_worker', { message: 'Summarize the page' })
			}
			requests.push({ ...request, messages: [...request.messages] })
			if (requests.length === 2) onAnswer?.()
			const reply = requests.length === 1 ? call('read_page', {}) : replies[Math.min(requests.length - 2, replies.length - 1)]
			if ('type' in reply) throw reply
			return reply
		}),
		systemPlugins: notes ? [notes.plugin] : [],
	})
	harnesses.push(harness)
	const session = await harness.createSession('test')
	await session.sendMessage('Summarize the page')
	return { harness, session, requests }
}

const entryState = (session: TestSession) => {
	const agent = session.state.agents.get(session.getEntryAgentId() ?? AgentId('none'))
	if (!agent) throw new Error('Expected an entry agent')
	return agent
}

const lastAnswer = (session: TestSession) => entryState(session).conversationHistory.at(-1)?.content

const breakAfterTool = (hook: HookName) => {
	const notes = new NoteSource()
	return {
		notes,
		onTool: () => {
			notes.pending = true
			notes.broken = hook
		},
	}
}

describe('a debounceCallback', () => {
	const failing: Array<[string, DebounceCallback]> = [
		['throws', () => {
			throw new Error('the rate limiter is down')
		}],
		['rejects', () => Promise.reject(new Error('the rate limiter is down'))],
	]
	it.each(failing)('that %s does not stop the agent', async (_, debounceCallback) => {
		const { harness, session, requests } = await setUp('entry', { debounceCallback })
		await waitUntil(() => entryState(session).completionHandled === true && lastAnswer(session) === 'Done', 'the agent finished')
		expect(requests).toHaveLength(2)
		expect(await harness.sessionManager.getStats()).toMatchObject({ pendingAgents: 0, processingAgents: 0 })
	})

	it('that decides by the waiting time alone lets the agent go on after a tool call', async () => {
		const waited: number[] = []
		const { session } = await setUp('entry', {
			debounceCallback: ({ oldestWaitingMs, pendingToolResults }) => {
				if (pendingToolResults.length === 0) return 'process_now'
				waited.push(oldestWaitingMs)
				return oldestWaitingMs > 50 ? 'process_now' : 'wait'
			},
		})
		await waitUntil(() => lastAnswer(session) === 'Done', 'the agent finished')
		expect(waited.length).toBeGreaterThan(1)
		expect(waited[0]).toBeLessThanOrEqual(50)
	})
})

describe('a failing dequeue hook', () => {
	const beforeCall: HookName[] = ['getPendingMessages', 'beforeDequeue']
	it.each(beforeCall)('%s: the agent with finished tool results pauses with the error, and the next message makes it go on', async (hook) => {
		const { notes, onTool } = breakAfterTool(hook)
		const { harness, session, requests } = await setUp('entry', { notes, onTool })
		await waitUntil(() => entryState(session).status === 'paused', 'the agent paused')
		// Longer than the debounce, so a retry would show.
		await Bun.sleep(100)

		expect(getAgentStop(entryState(session))).toMatchObject({ kind: 'paused', reason: 'handler', message: `Plugin 'notes' ${hook} hook failed: the queue is down` })
		expect(notes.calls[hook]).toBe(1)
		expect(requests).toHaveLength(1)
		expect(entryState(session).pendingToolResults).toHaveLength(1)
		expect(await harness.sessionManager.getStats()).toMatchObject({ pendingAgents: 0, processingAgents: 0 })

		notes.broken = undefined
		await session.sendMessage('Go on')
		await waitUntil(() => entryState(session).completionHandled === true, 'the agent finished')
		const history = JSON.stringify(entryState(session).conversationHistory)
		for (const input of ['Text of the page', 'Mind the deadline', 'Go on']) expect(history.split(input)).toHaveLength(2)
	})

	it('hasPendingMessages: the agent pauses when input came while it answered its tool results', async () => {
		const { notes, onTool } = breakAfterTool('hasPendingMessages')
		const { session, requests } = await setUp('entry', { notes, onAnswer: onTool })
		await waitUntil(() => entryState(session).status === 'paused', 'the agent paused')
		expect(entryState(session).pauseMessage).toBe("Plugin 'notes' hasPendingMessages hook failed: the queue is down")
		expect(lastAnswer(session)).toBe('Done')
		expect(requests).toHaveLength(2)
	})

	it('markConsumed: the agent pauses after the answer instead of answering the same input again', async () => {
		const { notes, onTool } = breakAfterTool('markConsumed')
		const { session, requests } = await setUp('entry', { notes, onTool })
		await waitUntil(() => entryState(session).status === 'paused', 'the agent paused')
		await Bun.sleep(100)
		expect(entryState(session).pauseMessage).toBe("Plugin 'notes' markConsumed hook failed: the queue is down")
		expect(lastAnswer(session)).toBe('Done')
		expect(requests).toHaveLength(2)
	})

	it('markRejected: a resumed agent sends the rejected turn again once', async () => {
		const { notes, onTool } = breakAfterTool('markRejected')
		const { session, requests } = await setUp('entry', { notes, onTool, replies: [REJECTED, say('Done')] })
		await waitUntil(() => entryState(session).status === 'paused', 'the agent paused')
		expect(entryState(session).pauseMessage).toBe("Plugin 'notes' markRejected hook failed: the queue is down")

		notes.broken = undefined
		await session.resumeAgent(entryState(session).id)
		await waitUntil(() => lastAnswer(session) === 'Done', 'the agent finished')
		expect(requests).toHaveLength(3)
		const history = JSON.stringify(entryState(session).conversationHistory)
		for (const input of ['Text of the page', 'Mind the deadline']) expect(history.split(input)).toHaveLength(2)
	})

	it('tells the parent of a sub-agent', async () => {
		const { notes, onTool } = breakAfterTool('getPendingMessages')
		const { session } = await setUp('worker', { notes, onTool })
		await waitUntil(() => session.state.agents.get(WORKER)?.status === 'paused', 'the worker paused')
		await waitUntil(async () => {
			const reports = await session.getEventsByType(mailboxEvents, 'mailbox_message')
			return reports.some(({ message }) => message.from === WORKER && message.content.includes("Plugin 'notes' getPendingMessages hook failed"))
		}, 'the parent was told')
	})
})
