import { afterEach, describe, expect, it } from 'bun:test'
import z from 'zod/v4'
import { aggressiveDebounceCallback, batchingDebounceCallback, type DebounceCallback, defaultDebounceCallback } from '~/core/agents/debounce.js'
import { AgentId } from '~/core/agents/schema.js'
import { getAgentStop } from '~/core/agents/state.js'
import { MemoryEventStore } from '~/core/events/memory.js'
import { MockLLMProvider } from '~/core/llm/mock.js'
import type { InferenceRequest, InferenceResponse, LLMError } from '~/core/llm/provider.js'
import { llmEvents } from '~/core/llm/state.js'
import { definePlugin, type PluginDefinition } from '~/core/plugins/plugin-builder.js'
import { selectPluginState } from '~/core/sessions/reducer.js'
import { createTool } from '~/core/tools/definition.js'
import { ToolCallId } from '~/core/tools/schema.js'
import { Ok } from '~/lib/utils/result.js'
import { mailboxEvents } from '~/plugins/mailbox/state.js'
import type { UploadsState } from '~/plugins/uploads/state.js'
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

const UNAUTHORIZED: LLMError = { type: 'invalid_request', message: 'Invalid API key', providerError: { statusCode: 401, body: '{}' } }

type HookName = 'hasPendingMessages' | 'getPendingMessages' | 'beforeDequeue' | 'markConsumed' | 'markRejected'

/** A source with one note, queued as soon as the tool runs. `broken` is the hook that throws until it is mended. */
class NoteSource {
	pending = false
	broken: HookName | undefined
	error: unknown = new Error('the queue is down')
	/** Runs in the broken hook before it throws; only the async hooks wait for it. */
	beforeThrow: (() => Promise<void>) | undefined
	readonly calls: Record<HookName, number> = { hasPendingMessages: 0, getPendingMessages: 0, beforeDequeue: 0, markConsumed: 0, markRejected: 0 }

	private enter(hook: HookName): void {
		if (!this.pending) return
		this.calls[hook]++
		if (this.broken === hook) throw this.error
	}

	readonly plugin = definePlugin('notes')
		.order(1)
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
				if (this.pending) await this.beforeThrow?.()
				this.enter('markConsumed')
				this.pending = false
			},
			markRejected: async () => {
				if (this.pending) await this.beforeThrow?.()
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
	plugins?: PluginDefinition<string, void, void>[]
	eventStore?: MemoryEventStore
	replies?: Array<InferenceResponse | LLMError>
	onTool?: () => void
	/** Runs as the request that carries the tool results is sent. */
	onAnswer?: () => void
}

/** The entry agent, or its worker, reads a page and then gives `replies`. */
async function setUp(reader: 'entry' | 'worker', { debounceCallback, notes, plugins = [], eventStore, replies = [say('Done')], onTool, onAnswer }: Options) {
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
		systemPlugins: [...(notes ? [notes.plugin] : []), ...plugins],
		eventStore,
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

const timesInHistory = (session: TestSession, text: string) => JSON.stringify(entryState(session).conversationHistory).split(text).length - 1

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
		const { session } = await setUp('entry', {
			debounceCallback: ({ oldestWaitingMs, pendingToolResults }) => {
				if (pendingToolResults.length === 0) return 'process_now'
				return oldestWaitingMs > 50 ? 'process_now' : 'wait'
			},
		})
		await waitUntil(() => lastAnswer(session) === 'Done', 'the agent finished')
	})

	const byWaitingTime: Array<[string, DebounceCallback, number]> = [
		['defaultDebounceCallback', defaultDebounceCallback, 500],
		['aggressiveDebounceCallback', aggressiveDebounceCallback, 100],
		['batchingDebounceCallback', batchingDebounceCallback, 2_000],
	]
	it.each(byWaitingTime)('%s answers a plain chat message after its waiting time', async (_, debounceCallback, waitMs) => {
		const base = createTestPreset()
		let askedAt = 0
		const harness = new TestHarness({
			presets: [{ ...base, orchestrator: { ...base.orchestrator, debounceCallback, checkIntervalMs: 5 } }],
			llmProvider: new MockLLMProvider(() => {
				askedAt = Date.now()
				return say('Hello')
			}),
		})
		harnesses.push(harness)
		const session = await harness.createSession('test')
		const sentAt = Date.now()
		await session.sendMessage('Hi')
		await waitUntil(() => lastAnswer(session) === 'Hello', 'the agent answered')
		expect(askedAt - sentAt).toBeGreaterThan(waitMs / 2)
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
		for (const input of ['Text of the page', 'Mind the deadline', 'Go on']) expect(timesInHistory(session, input)).toBe(1)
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

		// At least once: only the source that failed delivers again.
		notes.broken = undefined
		await session.resumeAgent(entryState(session).id)
		await waitUntil(() => entryState(session).completionHandled === true, 'the agent finished')
		expect(requests).toHaveLength(3)
		expect(timesInHistory(session, 'Mind the deadline')).toBe(2)
		expect(timesInHistory(session, 'Summarize the page')).toBe(1)
	})

	it('markConsumed: a pause an afterInference hook asked for stays, so a message does not lift it', async () => {
		const { notes, onTool } = breakAfterTool('markConsumed')
		let turns = 0
		const approval = definePlugin('approval').hook('afterInference', async () => ++turns === 2 ? { action: 'pause', reason: 'Needs approval' } : null).build()
		const { session, requests } = await setUp('entry', { notes, onTool, plugins: [approval] })
		await waitUntil(() => entryState(session).status === 'paused', 'the agent paused')
		expect(entryState(session).pauseMessage).toBe('Needs approval')
		await session.sendMessage('Go on')
		await Bun.sleep(100)
		expect(entryState(session).status).toBe('paused')
		expect(requests).toHaveLength(2)
	})

	it('markConsumed: a hook that fails because the session shuts down leaves the agent to go on after the restart', async () => {
		const eventStore = new MemoryEventStore()
		const notes = new NoteSource()
		const inHook = Promise.withResolvers<void>()
		const closing = Promise.withResolvers<void>()
		notes.beforeThrow = async () => {
			inHook.resolve()
			await closing.promise
		}
		const connection = definePlugin('connection').sessionHook('onSessionClose', async () => {
			notes.broken = 'markConsumed'
			closing.resolve()
			// The hook fails before the agents are aborted.
			await Bun.sleep(20)
		}).build()
		const { harness, session } = await setUp('entry', { notes, eventStore, plugins: [connection], onTool: () => {
			notes.pending = true
		} })
		await inHook.promise
		await harness.shutdown()
		expect(notes.calls.markConsumed).toBe(1)
		expect((await eventStore.load(session.sessionId)).filter((event) => event.type === 'agent_paused')).toEqual([])
	})

	it('markConsumed: a file sent in a turn that a shutdown catches is not offered as unsent', async () => {
		const eventStore = new MemoryEventStore()
		const inCall = Promise.withResolvers<void>()
		const closing = Promise.withResolvers<void>()
		// Closed after uploads, whose markConsumed then refuses, and slow enough for the turn to commit.
		const slowClose = definePlugin('slow-close').order(10).sessionHook('onSessionClose', async () => {
			closing.resolve()
			await Bun.sleep(50)
		}).build()
		const harness = new TestHarness({
			eventStore,
			presets: [createTestPreset()],
			systemPlugins: [slowClose],
			llmProvider: new MockLLMProvider(async () => {
				inCall.resolve()
				await closing.promise
				return say('Read it')
			}),
		})
		harnesses.push(harness)
		const session = await harness.createSession('test')
		const fileBuffer = Buffer.from('A page')
		const upload = await session.callPluginMethod('uploads.upload', { sessionId: session.sessionId, filename: 'page.txt', mimeType: 'text/plain', size: fileBuffer.length, fileBuffer })
		expect(upload.ok).toBe(true)
		await session.sendMessage('Summarize the file')
		await inCall.promise
		await harness.shutdown()

		const restarted = new TestHarness({ eventStore, presets: [createTestPreset()], llmProvider: new MockLLMProvider(() => say('Done')) })
		harnesses.push(restarted)
		const reopened = await restarted.openSession(session.sessionId)
		expect(timesInHistory(reopened, 'page.txt')).toBeGreaterThan(0)
		// `queued` keeps it out of uploads.listPending and refuses uploads.delete.
		expect(selectPluginState<UploadsState>(reopened.state, 'uploads')?.pending).toMatchObject([{ filename: 'page.txt', queued: true }])
	})

	it('goes on when it is resumed while the onPause hooks still run', async () => {
		const { notes, onTool } = breakAfterTool('getPendingMessages')
		const inPause = Promise.withResolvers<void>()
		const release = Promise.withResolvers<void>()
		const slow = definePlugin('slow-pause').hook('onPause', async () => {
			inPause.resolve()
			await release.promise
			return null
		}).build()
		const { session } = await setUp('entry', { notes, onTool, plugins: [slow] })
		await inPause.promise
		notes.broken = undefined
		await session.resumeAgent(entryState(session).id)
		release.resolve()
		await waitUntil(() => lastAnswer(session) === 'Done', 'the agent finished')
	})

	const withoutText: Array<[string, unknown]> = [
		['value', { toString: 'invalid' }],
		['message', Object.assign(new Error('x'), { message: { toString: 'invalid' } })],
	]
	it.each(withoutText)('pauses the agent also when the thrown %s has no text', async (_, error) => {
		const { notes, onTool } = breakAfterTool('getPendingMessages')
		notes.error = error
		const { session } = await setUp('entry', { notes, onTool })
		await waitUntil(() => entryState(session).status === 'paused', 'the agent paused')
		expect(entryState(session).pauseMessage).toBe("Plugin 'notes' getPendingMessages hook failed: unknown error")
	})

	/** Input that cannot be left out, so a rejected turn consumes it; its hook throws while `broken`, after the mailbox and user-chat had their turn. */
	const lateSource = () => {
		const source = { pending: false, broken: true, consumeCalls: 0 }
		const plugin = definePlugin('reminders').order(100).dequeue({
			hasPendingMessages: () => source.pending,
			getPendingMessages: () => source.pending ? { messages: [{ role: 'user', content: 'Mind the deadline' }], token: 'reminder' } : null,
			markConsumed: async () => {
				source.consumeCalls++
				if (source.broken) throw new Error('the queue is down')
				source.pending = false
			},
		}).build()
		return { source, plugin }
	}

	describe('markConsumed in a turn the provider rejects', () => {
		const rejectTurn = async (failure: LLMError) => {
			const { source, plugin } = lateSource()
			const replies: Array<InferenceResponse | LLMError> = [failure]
			const requests: InferenceRequest[] = []
			const harness = new TestHarness({
				presets: [createTestPreset()],
				systemPlugins: [plugin],
				llmProvider: new MockLLMProvider((request) => {
					requests.push({ ...request, messages: [...request.messages] })
					const reply = replies[Math.min(requests.length, replies.length) - 1]
					if ('type' in reply) throw reply
					return reply
				}),
			})
			harnesses.push(harness)
			const session = await harness.createSession('test')
			source.pending = true
			await session.sendMessage('Summarize the page')
			await waitUntil(() => entryState(session).status === 'paused', 'the agent paused')
			// Longer than the debounce, so a retry would show.
			await Bun.sleep(100)
			return { source, replies, requests, session }
		}

		it('keeps the message of the user for the resume, and reports both failures', async () => {
			const { source, replies, requests, session } = await rejectTurn(UNAUTHORIZED)
			expect(requests).toHaveLength(1)
			expect(source.consumeCalls).toBe(1)
			expect(entryState(session).pauseMessage).toBe("Plugin 'reminders' markConsumed hook failed: the queue is down. The provider had rejected the turn: Invalid API key")
			expect(await session.getEventsByType(llmEvents, 'inference_failed')).toMatchObject([{ error: 'Invalid API key', providerError: { statusCode: 401 } }])

			source.broken = false
			replies.push(say('Done'))
			await session.resumeAgent(entryState(session).id)
			await waitUntil(() => entryState(session).completionHandled === true, 'the agent finished')
			expect(lastAnswer(session)).toBe('Done')
			for (const input of ['Summarize the page', 'Mind the deadline']) expect(timesInHistory(session, input)).toBe(1)
		})

		it('answers the user also when the hook still fails after the resume', async () => {
			const { replies, requests, session } = await rejectTurn(UNAUTHORIZED)
			replies.push(say('Done'))
			await session.resumeAgent(entryState(session).id)
			await waitUntil(() => entryState(session).status === 'paused' && lastAnswer(session) === 'Done', 'the agent answered and paused')
			await Bun.sleep(100)
			expect(timesInHistory(session, 'Summarize the page')).toBe(1)
			expect(requests).toHaveLength(2)
		})
	})

	it('markConsumed in a turn the provider rejects: a sub-agent keeps its task for the resume', async () => {
		const { source, plugin } = lateSource()
		const workerRequests: InferenceRequest[] = []
		let parentAsked = false
		const harness = new TestHarness({
			presets: [createTestPreset({ agents: [{ name: 'worker', system: 'Worker agent.', tools: [], agents: [] }] })],
			systemPlugins: [plugin],
			llmProvider: new MockLLMProvider((request) => {
				if (!request.systemPrompt.includes('Worker agent.')) {
					if (parentAsked) return say('WAITING')
					parentAsked = true
					source.pending = true
					return call('start_worker', { message: 'Paint the fence' })
				}
				workerRequests.push({ ...request, messages: [...request.messages] })
				if (workerRequests.length === 1) throw UNAUTHORIZED
				return say('Done')
			}),
		})
		harnesses.push(harness)
		const session = await harness.createSession('test')
		await session.sendMessage('Start')
		await waitUntil(() => session.state.agents.get(WORKER)?.status === 'paused', 'the worker paused')

		source.broken = false
		await session.resumeAgent(WORKER)
		await waitUntil(() => workerRequests.length === 2, 'the worker went on')
		expect(JSON.stringify(workerRequests[1].messages)).toContain('Paint the fence')
	})

	it('markConsumed after a refusal: the pause names the refusal too', async () => {
		const { source, plugin } = lateSource()
		const harness = new TestHarness({
			presets: [createTestPreset()],
			systemPlugins: [plugin],
			llmProvider: new MockLLMProvider(() => {
				throw { type: 'refusal', message: 'The model refused to answer' } satisfies LLMError
			}),
		})
		harnesses.push(harness)
		const session = await harness.createSession('test')
		source.pending = true
		await session.sendMessage('Summarize the page')
		await waitUntil(() => entryState(session).status === 'paused', 'the agent paused')
		expect(entryState(session).pauseMessage).toBe("Plugin 'reminders' markConsumed hook failed: the queue is down. The turn had no answer: The model refused to answer")
	})

	it('markRejected: a pause made while it runs does not double the turn', async () => {
		const { notes, onTool } = breakAfterTool('markRejected')
		const { session } = await setUp('entry', { notes, onTool, replies: [REJECTED, say('Done')] })
		notes.beforeThrow = async () => {
			await session.pauseAgent(entryState(session).id, 'Hold on')
		}
		await waitUntil(() => entryState(session).status === 'paused' && entryState(session).pendingMessages.length === 0, 'the agent paused')
		expect(entryState(session).pauseMessage).toBe('Hold on')

		notes.broken = undefined
		notes.beforeThrow = undefined
		await session.resumeAgent(entryState(session).id)
		await waitUntil(() => lastAnswer(session) === 'Done', 'the agent finished')
		for (const input of ['Text of the page', 'Mind the deadline']) expect(timesInHistory(session, input)).toBe(1)
	})

	it('markRejected: a resumed agent sends the rejected turn again once', async () => {
		const { notes, onTool } = breakAfterTool('markRejected')
		const { session, requests } = await setUp('entry', { notes, onTool, replies: [REJECTED, say('Done')] })
		await waitUntil(() => entryState(session).status === 'paused', 'the agent paused')
		expect(entryState(session).pauseMessage).toBe("Plugin 'notes' markRejected hook failed: the queue is down. The provider had rejected the turn: Provider returned error")

		notes.broken = undefined
		await session.resumeAgent(entryState(session).id)
		await waitUntil(() => lastAnswer(session) === 'Done', 'the agent finished')
		expect(requests).toHaveLength(3)
		for (const input of ['Text of the page', 'Mind the deadline']) expect(timesInHistory(session, input)).toBe(1)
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

describe('a failing plugin function', () => {
	type FunctionName = 'status' | 'tools' | 'systemPrompt'
	const names: FunctionName[] = ['status', 'tools', 'systemPrompt']

	const setUpBroken = async (name: FunctionName, broken: boolean, agent: 'entry' | 'worker' = 'entry') => {
		const plugin = { broken, calls: 0 }
		const run = <T>(fn: FunctionName, ctx: { agentId: AgentId }, value: T): T => {
			if (fn !== name || (ctx.agentId === WORKER) !== (agent === 'worker')) return value
			plugin.calls++
			if (plugin.broken) throw new Error('no connection')
			return value
		}
		const extension = definePlugin('extension')
			.status((ctx) => run('status', ctx, 'All well'))
			.tools((ctx) => run('tools', ctx, []))
			.systemPrompt((ctx) => run('systemPrompt', ctx, 'Be brief'))
			.build()
		return { plugin, ...await setUp(agent, { plugins: [extension] }) }
	}

	it.each(names)('%s: the entry agent pauses with the error, and the next message makes it answer', async (name) => {
		const { plugin, harness, session, requests } = await setUpBroken(name, true)
		await waitUntil(() => entryState(session).status === 'paused', 'the agent paused')
		// Longer than the debounce, so a retry would show.
		await Bun.sleep(100)
		expect(getAgentStop(entryState(session))).toMatchObject({ kind: 'paused', reason: 'handler', message: `Plugin 'extension' ${name} hook failed: no connection` })
		expect(requests).toHaveLength(0)
		const calls = plugin.calls
		await Bun.sleep(100)
		expect(plugin.calls).toBe(calls)
		expect(await harness.sessionManager.getStats()).toMatchObject({ pendingAgents: 0, processingAgents: 0 })

		plugin.broken = false
		await session.sendMessage('Go on')
		await waitUntil(() => entryState(session).completionHandled === true, 'the agent finished')
		expect(lastAnswer(session)).toBe('Done')
		for (const input of ['Summarize the page', 'Text of the page', 'Go on']) expect(timesInHistory(session, input)).toBe(1)
	})

	it.each(names)('%s: a sub-agent pauses, its parent is told, and a resume makes it go on', async (name) => {
		const { plugin, session, requests } = await setUpBroken(name, true, 'worker')
		await waitUntil(() => session.state.agents.get(WORKER)?.status === 'paused', 'the worker paused')
		await waitUntil(async () => {
			const reports = await session.getEventsByType(mailboxEvents, 'mailbox_message')
			return reports.some(({ message }) => message.from === WORKER && message.content.includes(`Plugin 'extension' ${name} hook failed`))
		}, 'the parent was told')

		plugin.broken = false
		await session.resumeAgent(WORKER)
		await waitUntil(() => session.state.agents.get(WORKER)?.completionHandled === true, 'the worker finished')
		expect(requests).toHaveLength(2)
	})

	it('tools: an agent that is already paused stays so when it is woken', async () => {
		const { plugin, session } = await setUpBroken('tools', false)
		await waitUntil(() => entryState(session).completionHandled === true, 'the agent finished')
		await session.pauseAgent(entryState(session).id, 'Hold on')
		plugin.broken = true
		await session.sendMessage('Go on')
		await Bun.sleep(100)
		expect(entryState(session)).toMatchObject({ status: 'paused', pauseMessage: 'Hold on' })
	})
})

it('hasPendingMessages that throws does not fail a load that holds interrupted work', async () => {
	const eventStore = new MemoryEventStore()
	const notes = new NoteSource()
	const { harness, session } = await setUp('entry', { notes, eventStore })
	await waitUntil(() => entryState(session).completionHandled === true, 'the agent finished')
	await harness.shutdown()

	notes.pending = true
	notes.broken = 'hasPendingMessages'
	const restored = new TestHarness({ eventStore, presets: [createTestPreset()], systemPlugins: [notes.plugin], llmProvider: new MockLLMProvider(() => say('Noted')) })
	harnesses.push(restored)
	await restored.sessionManager.loadAllSessions({ resume: false })
	const reopened = await restored.openSession(session.sessionId)
	expect(entryState(reopened)).toMatchObject({ status: 'paused', pauseResumesOnInput: true })

	notes.broken = undefined
	await reopened.sendMessage('Go on')
	await waitUntil(() => lastAnswer(reopened) === 'Noted', 'the agent answered')
	for (const input of ['Mind the deadline', 'Go on']) expect(timesInHistory(reopened, input)).toBe(1)
})
