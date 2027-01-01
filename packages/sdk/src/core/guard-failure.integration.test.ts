import { afterEach, describe, expect, it } from 'bun:test'
import z from 'zod/v4'
import { agentEvents } from '~/core/agents/state.js'
import { EventAppendError } from '~/core/events/event-store.js'
import { MemoryEventStore } from '~/core/events/memory.js'
import type { DomainEvent } from '~/core/events/types.js'
import { MockLLMProvider } from '~/core/llm/mock.js'
import type { InferenceRequest } from '~/core/llm/provider.js'
import { definePlugin } from '~/core/plugins/plugin-builder.js'
import type { SessionId } from '~/core/sessions/schema.js'
import { createTool } from '~/core/tools/definition.js'
import { ToolCallId } from '~/core/tools/schema.js'
import { toolEvents } from '~/core/tools/state.js'
import { pluginWakeKey } from '~/core/wake-key.js'
import { Ok } from '~/lib/utils/result.js'
import type { LiveScheduler, WakeHandler } from '~/platform/scheduler.js'
import { limitsEvents, limitsGuardPlugin } from '~/plugins/limits-guard/plugin.js'
import { mailboxPlugin } from '~/plugins/mailbox/plugin.js'
import { createMultiAgentPreset, createTestPreset, TestHarness } from '~/testing/index.js'

const SECRET = 'postgres://admin:hunter2@10.0.0.7/billing'

/** A server that closes every connection without an answer, as an outage does in the middle of a request. */
async function lostConnection(): Promise<never> {
	const server = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data: (socket) => void socket.terminate() } })
	try {
		await fetch(`http://127.0.0.1:${server.port}/internal/paid?token=hunter2`)
	} finally {
		server.stop(true)
	}
	throw new Error('the connection was expected to fail')
}

const failures: Array<{ name: string; fail: () => Promise<null> }> = [
	{
		name: 'throws at once',
		fail: () => {
			throw new Error(SECRET)
		},
	},
	{
		name: 'rejects late',
		fail: async () => {
			await new Promise((resolve) => setTimeout(resolve, 30))
			throw new Error(SECRET)
		},
	},
	{ name: 'loses its connection', fail: lostConnection },
	{
		name: 'throws something that is not an error',
		fail: async () => {
			throw { toString: () => { throw new Error(SECRET) } }
		},
	},
]

const INTERNALS = /hunter2|10\.0\.0\.7|127\.0\.0\.1|secret-guard|ECONN|socket|connection|\.ts:\d+/i

const harnesses: TestHarness[] = []
const track = (harness: TestHarness): TestHarness => {
	harnesses.push(harness)
	return harness
}
afterEach(async () => {
	await Promise.all(harnesses.splice(0).map((harness) => harness.shutdown()))
})

const callThenFinish = (requests: InferenceRequest[] = []) =>
	new MockLLMProvider((request) => {
		requests.push(request)
		return {
			content: requests.length === 1 ? null : 'Done',
			toolCalls: requests.length === 1
				? [{ id: ToolCallId('guarded'), name: 'build', input: {} }, { id: ToolCallId('free'), name: 'look', input: {} }]
				: [],
			finishReason: 'stop',
			metrics: MockLLMProvider.defaultMetrics(),
		}
	})

function toolPreset(runs: string[]) {
	const preset = createTestPreset()
	preset.orchestrator.tools = ['build', 'look'].map((name) =>
		createTool({
			name,
			description: name,
			input: z.object({}),
			execute: async () => {
				runs.push(name)
				return Ok(`${name} ran`)
			},
		})
	)
	return preset
}

describe('a guard that fails', () => {
	describe('beforeToolCall', () => {
		for (const { name, fail } of failures) {
			it(`${name} → the tool does not run, and the agent goes on without seeing why`, async () => {
				const runs: string[] = []
				const requests: InferenceRequest[] = []
				const guard = definePlugin('secret-guard').hook('beforeToolCall', async (ctx) => ctx.toolCall.name === 'build' ? fail() : null).build()
				const harness = track(new TestHarness({ presets: [toolPreset(runs)], llmProvider: callThenFinish(requests), systemPlugins: [guard] }))

				const session = await harness.createSession('test')
				await session.sendAndWaitForIdle('Build it')

				expect(runs).toEqual(['look'])
				const failed = await session.getEventsByType(toolEvents, 'tool_failed')
				expect(failed.map((event) => event.toolCallId)).toEqual([ToolCallId('guarded')])
				expect(failed[0]!.error).toContain('Tool not run')
				expect(requests).toHaveLength(2)
				expect(JSON.stringify(requests[1]!.messages)).toContain('Tool not run')
				expect(JSON.stringify(requests[1]!.messages)).not.toMatch(INTERNALS)
				expect(JSON.stringify(await session.getEvents())).not.toMatch(INTERNALS)
			})
		}

		it('because the session shuts down → the call waits for the next load', async () => {
			const runs: string[] = []
			const entered = Promise.withResolvers<void>()
			const lost = Promise.withResolvers<null>()
			const eventStore = new MemoryEventStore()
			let asked = 0
			const guard = definePlugin('secret-guard').hook('beforeToolCall', async (ctx) => {
				if (ctx.toolCall.name !== 'build' || ++asked > 1) return null
				entered.resolve()
				return lost.promise
			}).build()
			const llmProvider = callThenFinish()
			const first = track(new TestHarness({ presets: [toolPreset(runs)], llmProvider, eventStore, systemPlugins: [guard] }))
			const session = await first.createSession('test')
			await session.sendMessage('Build it')
			await entered.promise
			const down = first.shutdown()
			lost.reject(new Error(SECRET))
			await down

			expect(runs).toEqual([])
			expect(await eventStore.getEventsByType(session.sessionId, 'tool_failed')).toHaveLength(0)

			const second = track(new TestHarness({ presets: [toolPreset(runs)], llmProvider, eventStore, systemPlugins: [guard] }))
			const reloaded = await second.openSession(session.sessionId)
			await reloaded.waitForIdle()
			expect(runs).toEqual(['build', 'look'])
		})
	})

	it('beforeToolCall that returns nothing → the tool runs, as the check did not fail', async () => {
		const runs: string[] = []
		// What a plugin without types can do.
		const silent: () => Promise<null> = async () => JSON.parse('{}').nothing
		const harness = track(new TestHarness({
			presets: [toolPreset(runs)],
			llmProvider: callThenFinish(),
			systemPlugins: [definePlugin('untyped').hook('beforeToolCall', silent).build()],
		}))
		const session = await harness.createSession('test')
		await session.sendAndWaitForIdle('Build it')

		expect(runs).toEqual(['build', 'look'])
	})

	describe('beforeMethod on the report of a child to its parent', () => {
		const ends = [
			{ name: 'failed', report: 'Agent encountered an error' },
			{ name: 'paused', report: 'child-paused' },
			{ name: 'completed', report: 'Task completed.' },
		]
		type Gate = () => Promise<{ action: 'deny'; reason: string } | null>
		const deny: Gate = async () => ({ action: 'deny', reason: 'no' })
		const run = async (end: string, ...gates: Gate[]) => {
			let childRan = false
			const parentRequests: InferenceRequest[] = []
			const preset = createMultiAgentPreset([{ name: 'worker', system: 'Worker agent.', tools: [], agents: [] }], { orchestratorSystem: 'Parent agent.' })
			if (end === 'completed') preset.agents[0]!.plugins = [mailboxPlugin.configureAgent({ sendCompletionMessage: true })]
			const harness = track(new TestHarness({
				presets: [preset],
				mockHandler: (request) => {
					const metrics = MockLLMProvider.defaultMetrics()
					if (request.systemPrompt.includes('Parent agent.')) {
						parentRequests.push(request)
						const toolCalls = parentRequests.length === 1 ? [{ id: ToolCallId('start'), name: 'start_worker', input: { message: 'Work' } }] : []
						return { content: toolCalls.length > 0 ? null : 'Ok', toolCalls, finishReason: 'stop', metrics }
					}
					childRan = true
					if (end === 'failed') throw { type: 'invalid_request', message: 'refused by the model' }
					return { content: 'Done', toolCalls: [], finishReason: 'stop', metrics }
				},
				systemPlugins: [
					...gates.map((gate, index) =>
						definePlugin(`secret-guard-${index}`).sessionHook('beforeMethod', async (ctx) => childRan && ctx.method === 'mailbox.send' ? gate() : null).build()
					),
					definePlugin('pauser').hook('afterInference', async (ctx) => end === 'paused' && ctx.parentId !== null ? { action: 'pause', reason: 'enough' } : null).build(),
				],
			}))
			const session = await harness.createSession('test')
			await session.sendMessage('Start')
			return { session, reports: () => JSON.stringify(parentRequests.at(-1)?.messages ?? []) }
		}
		const settle = async (done: () => boolean, timeoutMs: number) => {
			const deadline = Date.now() + timeoutMs
			while (Date.now() < deadline && !done()) await new Promise((resolve) => setTimeout(resolve, 10))
		}

		for (const { name, report } of ends) {
			it(`fails while the child ${name} → the parent reads the report`, async () => {
				const { reports } = await run(name, lostConnection)
				await settle(() => reports().includes(report), 3000)
				expect(reports()).toContain(report)
				expect(reports()).not.toMatch(/hunter2|secret-guard/)
			})

			it(`refuses while the child ${name} → the parent is not told`, async () => {
				const { reports } = await run(name, deny)
				await settle(() => reports().includes(report), 400)
				expect(reports()).not.toContain(report)
			})
		}

		it('fails before another one refuses → the refusal holds', async () => {
			const { reports } = await run('failed', lostConnection, deny)
			await settle(() => reports().includes('Agent encountered an error'), 400)
			expect(reports()).not.toContain('Agent encountered an error')
		})
	})

	it('beforeMethod on the first message of a new agent → the error names the agent that exists', async () => {
		const guard = definePlugin('secret-guard').sessionHook('beforeMethod', async (ctx) => ctx.method === 'mailbox.send' ? lostConnection() : null).build()
		const harness = track(new TestHarness({
			presets: [createMultiAgentPreset([{ name: 'worker', system: 'Worker agent.', tools: [], agents: [] }])],
			llmProvider: MockLLMProvider.withFixedResponse({ content: 'Ok', toolCalls: [] }),
			systemPlugins: [guard],
		}))
		const session = await harness.createSession('test')
		const result = await session.callPluginMethod('agents.spawn', { definitionName: 'worker', parentId: session.getEntryAgentId(), message: 'Work' })

		expect(result).toMatchObject({ ok: false, error: { type: 'method_guard_failed', message: expect.stringContaining('Agent worker_1 was created') } })
	})

	describe('beforeMethod', () => {
		const setUp = async (fail: () => Promise<null>, scheduler?: LiveScheduler) => {
			let calls = 0
			const guarded = definePlugin('guarded')
				.method('spend', {
					input: z.object({}),
					output: z.object({}),
					handler: async () => {
						calls++
						return Ok({})
					},
				})
				.build()
			const guard = definePlugin('secret-guard').sessionHook('beforeMethod', async (ctx) => ctx.method === 'guarded.spend' ? fail() : null).build()
			const harness = track(new TestHarness({
				presets: [createTestPreset()],
				llmProvider: MockLLMProvider.withFixedResponse({ content: 'Ok', toolCalls: [] }),
				systemPlugins: [guarded, guard],
				...(scheduler && { scheduler }),
			}))
			return { harness, session: await harness.createSession('test'), calls: () => calls }
		}

		for (const { name, fail } of failures) {
			it(`${name} → the method is not called, and the error does not say why`, async () => {
				const { session, calls } = await setUp(fail)

				const result = await session.callPluginMethod('guarded.spend', {})

				expect(calls()).toBe(0)
				expect(result).toMatchObject({ ok: false, error: { type: 'method_guard_failed', httpStatus: 503 } })
				expect(JSON.stringify(result)).not.toMatch(INTERNALS)
			})
		}

		it('on a wake → the wake is not acknowledged, so the host delivers it again', async () => {
			let failing = true
			const { harness, session, calls } = await setUp(async () => {
				if (failing) throw new Error(SECRET)
				return null
			})
			const key = pluginWakeKey(session.sessionId, 'guarded', 'spend')

			await expect(harness.sessionManager.dispatchWake(key)).rejects.toThrow('guarded.spend was not called')
			expect(calls()).toBe(0)

			failing = false
			await harness.sessionManager.dispatchWake(key)
			expect(calls()).toBe(1)
		})

		it('on a wake of a live scheduler, which keeps none → the wake is armed again until the guard works', async () => {
			let deliver: WakeHandler = () => {}
			const armed: Array<{ key: string; delayMs: number }> = []
			let failing = true
			const { session, calls } = await setUp(async () => {
				if (failing) throw new Error(SECRET)
				return null
			}, {
				onWake: (handler) => void (deliver = handler),
				wake: async (key, delayMs) => void armed.push({ key, delayMs }),
				cancel: async () => {},
			})
			const key = pluginWakeKey(session.sessionId, 'guarded', 'spend')

			await deliver(key)
			expect(armed).toEqual([{ key, delayMs: 30_000 }])

			failing = false
			await deliver(key)
			expect(calls()).toBe(1)
			expect(armed).toHaveLength(1)
		})
	})

	describe('beforeInference', () => {
		/** Refuses the first write of one event and says that nothing was stored, so the session goes on. */
		class LossyEventStore extends MemoryEventStore {
			lost = 0
			constructor(private readonly isLost: (event: DomainEvent) => boolean) {
				super()
			}
			protected override async doAppend(sessionId: SessionId, event: DomainEvent): Promise<void> {
				if (this.lost === 0 && this.isLost(event)) {
					this.lost++
					throw new EventAppendError(sessionId, new Error(SECRET))
				}
				await super.doAppend(sessionId, event)
			}
		}

		const overBudget = async (eventStore: LossyEventStore) => {
			let calls = 0
			const harness = track(new TestHarness({
				eventStore,
				presets: [createTestPreset({ orchestratorPlugins: [limitsGuardPlugin.configureAgent({ limits: { maxCost: 0.5 } })] })],
				mockHandler: () => {
					calls++
					return {
						content: null,
						toolCalls: [{ id: ToolCallId(`call-${calls}`), name: 'tell_user', input: { message: `Turn ${calls}` } }],
						finishReason: 'stop',
						metrics: MockLLMProvider.defaultMetricsWithCost(0.5),
					}
				},
				systemPlugins: [limitsGuardPlugin],
			}))
			const session = await harness.createSession('test')
			await session.sendMessage('Start')
			const deadline = Date.now() + 2000
			while (Date.now() < deadline && eventStore.lost === 0) await new Promise((resolve) => setTimeout(resolve, 5))
			await new Promise((resolve) => setTimeout(resolve, 100))
			expect(eventStore.lost).toBe(1)
			return { session, calls: () => calls }
		}

		it('of the budget guard → the agent pauses before the model call', async () => {
			const { session, calls } = await overBudget(new LossyEventStore((event) => event.type === 'budget_exceeded'))

			expect(calls()).toBe(1)
			expect(session.state.agents.get(session.getEntryAgentId()!)?.status).toBe('paused')
			const [paused] = await session.getEventsByType(agentEvents, 'agent_paused')
			expect(paused!.message).toContain('Budget check failed')
			expect(JSON.stringify(await session.getEvents())).not.toMatch(INTERNALS)
		})

		it('of the store behind a pause of the budget guard → the agent pauses all the same', async () => {
			const { session, calls } = await overBudget(new LossyEventStore((event) => event.type === 'handler_completed' && JSON.stringify(event).includes('budget exceeded')))

			expect(await session.getEventsByType(limitsEvents, 'budget_exceeded')).toHaveLength(1)
			expect(calls()).toBe(1)
			const agentId = session.getEntryAgentId()!
			expect(session.state.agents.get(agentId)).toMatchObject({ status: 'paused', pauseMessage: expect.stringContaining('budget exceeded') })
			await session.resumeAgent(agentId)
		})

		it('of any other plugin → the model is called as before', async () => {
			const broken = definePlugin('secret-guard').hook('beforeInference', async () => {
				throw new Error(SECRET)
			}).build()
			const harness = track(new TestHarness({
				presets: [createTestPreset()],
				llmProvider: MockLLMProvider.withFixedResponse({ content: 'Ok', toolCalls: [] }),
				systemPlugins: [broken],
			}))
			const session = await harness.createSession('test')
			await session.sendAndWaitForIdle('Hello')

			expect(session.state.agents.get(session.getEntryAgentId()!)?.conversationHistory.at(-1)).toMatchObject({ role: 'assistant', content: 'Ok' })
		})
	})

	it('a host that fails to send the agent status does not stop the tools', async () => {
		const runs: string[] = []
		let duringTool = false
		const harness = track(new TestHarness({
			presets: [toolPreset(runs)],
			llmProvider: callThenFinish(),
			systemPlugins: [
				// Runs before agent-status, so only its beforeToolCall meets the broken host.
				definePlugin('before-status').order(1).hook('beforeToolCall', async () => {
					duringTool = true
					return null
				}).build(),
			],
			onUserOutput: () => {
				if (!duringTool) return
				duringTool = false
				throw new Error(SECRET)
			},
		}))
		const session = await harness.createSession('test')
		await session.sendAndWaitForIdle('Build it')

		expect(runs).toEqual(['build', 'look'])
	})
})
