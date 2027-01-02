import { describe, expect, it } from 'bun:test'
import z from 'zod/v4'
import { AgentId } from '~/core/agents/schema.js'
import { agentStopSchema, getAgentStop } from '~/core/agents/state.js'
import { MockLLMProvider } from '~/core/llm/mock.js'
import type { LLMError } from '~/core/llm/provider.js'
import { llmEvents } from '~/core/llm/state.js'
import { definePlugin } from '~/core/plugins/index.js'
import type { PluginNotification } from '~/core/plugins/plugin-builder.js'
import { ToolCallId } from '~/core/tools/schema.js'
import { limitsGuardPlugin } from '~/plugins/limits-guard/plugin.js'
import { createMultiAgentPreset, createTestPreset, type TestSession, TestHarness } from '~/testing/index.js'
import { type AgentStoppedNotification, agentStatusPlugin } from './plugin.js'

type StatusPayload = { sessionId: string; agentId: string; status: string; definitionName?: string; timestamp: number }

const agentStatusNotifications = (session: TestSession): StatusPayload[] =>
	session.getNotifications()
		.filter((n: PluginNotification) => n.pluginName === 'agent-status' && n.type === 'agentStatus')
		.map((n) => n.payload as StatusPayload)

const agentStoppedNotifications = (session: TestSession): AgentStoppedNotification[] =>
	session.getNotifications()
		.filter((n: PluginNotification) => n.pluginName === 'agent-status' && n.type === 'agentStopped')
		.map((n) => n.payload as AgentStoppedNotification)

async function waitForAgentStatus(session: TestSession, agentId: AgentId, status: string, timeoutMs = 5000): Promise<void> {
	const deadline = Date.now() + timeoutMs
	while (Date.now() < deadline) {
		const agentState = session.state.agents.get(agentId)
		if (agentState?.status === status) return
		await new Promise((r) => setTimeout(r, 10))
	}
	throw new Error(`waitForAgentStatus timed out after ${timeoutMs}ms (wanted ${status}) for agent ${agentId}`)
}

describe('agent-status plugin', () => {
	describe('agentStatus (existing behavior)', () => {
		it('emits thinking on start and idle on completion', async () => {
			const harness = new TestHarness({
				presets: [createTestPreset()],
				systemPlugins: [agentStatusPlugin],
				llmProvider: MockLLMProvider.withFixedResponse({ content: 'Done', toolCalls: [] }),
			})

			const session = await harness.createSession('test')
			const entryAgentId = session.getEntryAgentId()!
			await session.sendAndWaitForIdle('Hello')

			const statuses = agentStatusNotifications(session).map((p) => p.status)
			expect(statuses).toContain('thinking')
			expect(statuses).toContain('idle')

			// No abnormal-terminal notification for a normal completion.
			expect(agentStoppedNotifications(session)).toHaveLength(0)

			await harness.shutdown()
		})
	})

	describe('agentStopped on pause', () => {
		it('manual pause → agentStopped kind:paused reason:manual with message', async () => {
			let orchestratorCalls = 0
			const harness = new TestHarness({
				presets: [createMultiAgentPreset(
					[{ name: 'worker', system: 'Worker agent.', tools: [], agents: [] }],
					{ orchestratorSystem: 'Orchestrator agent.' },
				)],
				systemPlugins: [agentStatusPlugin],
				mockHandler: (request) => {
					if (request.systemPrompt.includes('Orchestrator')) {
						orchestratorCalls++
						if (orchestratorCalls === 1) {
							return {
								content: null,
								toolCalls: [{ id: ToolCallId('tc1'), name: 'start_worker', input: { message: 'Work' } }],
								finishReason: 'stop',
								metrics: MockLLMProvider.defaultMetrics(),
							}
						}
						return { content: 'Done', toolCalls: [], finishReason: 'stop', metrics: MockLLMProvider.defaultMetrics() }
					}
					return { content: 'Worker done', toolCalls: [], finishReason: 'stop', metrics: MockLLMProvider.defaultMetrics() }
				},
			})

			const session = await harness.createSession('test')
			await session.sendAndWaitForIdle('Start')

			// Manual pause via Session.pauseAgent, which runs onPause hooks.
			const innerSession = (session as unknown as { session: { pauseAgent: (id: AgentId, message?: string) => Promise<{ ok: boolean }> } }).session
			const result = await innerSession.pauseAgent(AgentId('worker_1'), 'Pausing for review')
			expect(result.ok).toBe(true)

			const stopped = agentStoppedNotifications(session).filter((n) => n.agentId === 'worker_1')
			expect(stopped).toHaveLength(1)
			expect(stopped[0].kind).toBe('paused')
			expect(stopped[0].reason).toBe('manual')
			expect(stopped[0].message).toBe('Pausing for review')
			expect(stopped[0].definitionName).toBe('worker')
			expect(typeof stopped[0].timestamp).toBe('number')

			// idle agentStatus still emitted alongside.
			expect(agentStatusNotifications(session).some((p) => p.agentId === 'worker_1' && p.status === 'idle')).toBe(true)

			await harness.shutdown()
		})

		it('limits-guard hard limit → agentStopped kind:paused with reason and message', async () => {
			let inferenceCount = 0
			const harness = new TestHarness({
				presets: [createTestPreset({
					orchestratorSystem: 'Test agent.',
					orchestratorPlugins: [limitsGuardPlugin.configureAgent({ limits: { maxTurns: 2 } })],
				})],
				systemPlugins: [agentStatusPlugin, limitsGuardPlugin],
				mockHandler: () => {
					inferenceCount++
					return {
						content: null,
						toolCalls: [{ id: ToolCallId(`tc${inferenceCount}`), name: 'tell_user', input: { message: `Turn ${inferenceCount}` } }],
						finishReason: 'stop',
						metrics: MockLLMProvider.defaultMetrics(),
					}
				},
			})

			const session = await harness.createSession('test')
			const entryAgentId = session.getEntryAgentId()!
			await session.sendMessage('Start')
			await waitForAgentStatus(session, entryAgentId, 'paused')

			const stopped = agentStoppedNotifications(session).filter((n) => n.agentId === String(entryAgentId))
			expect(stopped.length).toBeGreaterThanOrEqual(1)
			expect(stopped[0].kind).toBe('paused')
			// limits-guard pauses via beforeInference {action:'pause'} → reason 'handler',
			// with the human-readable budget detail in `message`.
			expect(stopped[0].reason).toBe('handler')
			expect(stopped[0].message).toBeTruthy()
			expect(stopped[0].resumesOnInput).toBe(false)

			await harness.shutdown()
		})

		it('a loop limit → the stop says that the next message resumes the agent', async () => {
			let calls = 0
			const harness = new TestHarness({
				presets: [createTestPreset({ orchestratorPlugins: [limitsGuardPlugin.configureAgent({ limits: { maxRepeatedToolCalls: 2 } })] })],
				systemPlugins: [agentStatusPlugin, limitsGuardPlugin],
				mockHandler: () => ({
					content: null,
					toolCalls: [{ id: ToolCallId(`tc${++calls}`), name: 'tell_user', input: { message: 'Same' } }],
					finishReason: 'stop',
					metrics: MockLLMProvider.defaultMetrics(),
				}),
			})
			const session = await harness.createSession('test')
			const entryAgentId = session.getEntryAgentId()!
			await session.sendMessage('Start')
			await waitForAgentStatus(session, entryAgentId, 'paused')

			expect(agentStoppedNotifications(session).at(-1)).toMatchObject({ kind: 'paused', resumesOnInput: true })
			expect(getAgentStop(session.state.agents.get(entryAgentId)!)).toMatchObject({ kind: 'paused', resumesOnInput: true })

			await harness.shutdown()
		})
	})

	describe('agentStopped on error', () => {
		it('non-retryable LLM error → agentStopped kind:errored with message', async () => {
			const harness = new TestHarness({
				presets: [createTestPreset()],
				systemPlugins: [agentStatusPlugin],
				llmProvider: MockLLMProvider.withError({
					type: 'invalid_request',
					message: 'Bad request',
					statusCode: 400,
					providerError: { statusCode: 400, body: '{"message":"Bad request"}' },
				}),
			})

			const session = await harness.createSession('test')
			const entryAgentId = session.getEntryAgentId()!
			await session.sendMessage('Trigger error')
			await waitForAgentStatus(session, entryAgentId, 'errored')

			const stopped = agentStoppedNotifications(session).filter((n) => n.agentId === String(entryAgentId))
			expect(stopped).toHaveLength(1)
			expect(stopped[0].kind).toBe('errored')
			expect(stopped[0].reason).toBeUndefined()
			expect(stopped[0].message).toBe('Bad request')
			expect(stopped[0].inferenceFailure).toEqual({
				errorType: 'invalid_request',
				model: 'mock',
				providerError: { statusCode: 400, body: '{"message":"Bad request"}' },
			})
			expect(stopped[0].definitionName).toBeDefined()

			await harness.shutdown()
		})
	})

	describe('failures, retries and recovery', () => {
		type Status = StatusPayload & { stop?: { kind: string; willRetry?: boolean; message?: string } | null }
		const statuses = (session: TestSession, agentId: string) =>
			agentStatusNotifications(session).filter((status) => status.agentId === agentId).map((status) => {
				const { stop } = status as Status
				return [status.status, stop === undefined ? 'missing' : stop === null ? null : { willRetry: stop.willRetry, message: stop.message }] as const
			})

		const sessionInfoSchema = z.object({
			stoppedAgents: z.array(agentStopSchema),
			workingAgents: z.array(z.object({ agentId: z.string(), definitionName: z.string() })),
		})
		async function sessionInfo(session: { callPluginMethod: (method: string, input: unknown) => Promise<{ ok: true; value: unknown } | { ok: false; error: { message: string } }> }) {
			const result = await session.callPluginMethod('sessions.get', {})
			if (!result.ok) throw new Error(result.error.message)
			return sessionInfoSchema.parse(result.value)
		}

		async function until(reached: () => boolean): Promise<void> {
			const deadline = Date.now() + 5_000
			while (!reached()) {
				if (Date.now() > deadline) throw new Error('Not reached in time')
				await Bun.sleep(2)
			}
		}

		const quickRetries = () => {
			const preset = createTestPreset()
			return { ...preset, orchestrator: { ...preset.orchestrator, errorResumeBackoff: { baseDelayMs: 20, maxDelayMs: 40 } } }
		}
		const outage = { type: 'server_error', message: 'Bad gateway', retryAfterMs: 1 } satisfies LLMError
		const tellUser = (id: string) => ({
			content: null,
			toolCalls: [{ id: ToolCallId(id), name: 'tell_user', input: { message: 'I start' } }],
			finishReason: 'stop' as const,
			metrics: MockLLMProvider.defaultMetrics(),
		})
		const done = { content: 'Done', toolCalls: [], finishReason: 'stop' as const, metrics: MockLLMProvider.defaultMetrics() }

		it('reports every failed attempt of an outage and the recovery, but agentStopped and idle only once', async () => {
			let step = 0
			const harness = new TestHarness({
				presets: [quickRetries()],
				systemPlugins: [agentStatusPlugin],
				// Two failed attempts of five requests, then a silent tool step and the end.
				mockHandler: () => {
					step++
					if (step <= 10) throw outage
					return step === 11 ? tellUser('tc1') : done
				},
			})
			const session = await harness.createSession('test')
			const agentId = String(session.getEntryAgentId())
			await session.sendAndWaitForIdle('Hello', { timeoutMs: 10_000 })

			const failing = { willRetry: true, message: 'Bad gateway' }
			expect(statuses(session, agentId)).toEqual([
				['thinking', null], // onStart
				['thinking', null],
				['idle', failing],
				['thinking', failing],
				['error', failing],
				['thinking', failing],
				['thinking', null], // recovered
				['thinking', null], // tool call
				['thinking', null], // last step
				['idle', null],
			])
			expect(agentStoppedNotifications(session)).toMatchObject([{ kind: 'errored', willRetry: true }])
			await harness.shutdown()
		})

		it('a failure behind a tool call says that the agent does not retry, and its restart by a message is work, not a stop', async () => {
			let step = 0
			let asked: Awaited<ReturnType<typeof sessionInfo>> | undefined
			const harness = new TestHarness({
				presets: [quickRetries()],
				systemPlugins: [agentStatusPlugin],
				mockHandler: async () => {
					step++
					if (step === 1) return tellUser('tc1')
					if (step <= 6) throw outage
					asked ??= await sessionInfo(session)
					return done
				},
			})
			const session = await harness.createSession('test')
			const agentId = String(session.getEntryAgentId())
			await session.sendMessage('Hello')
			await until(() => session.state.agents.get(AgentId(agentId))?.status === 'errored' && session.state.agents.get(AgentId(agentId))?.completionHandled === true)

			const stopped = { willRetry: false, message: 'Bad gateway' }
			expect(statuses(session, agentId).slice(-2)).toEqual([['idle', stopped], ['idle', stopped]])
			expect(await sessionInfo(session)).toMatchObject({ workingAgents: [], stoppedAgents: [{ kind: 'errored', willRetry: false }] })

			const before = agentStatusNotifications(session).length
			await session.sendAndWaitForIdle('Go on')
			expect(statuses(session, agentId).slice(before)).toEqual([['thinking', null], ['idle', null]])
			expect(asked).toMatchObject({ workingAgents: [{ agentId }], stoppedAgents: [] })
			expect(await sessionInfo(session)).toEqual({ workingAgents: [], stoppedAgents: [] })
			await harness.shutdown()
		})

		it('a message that waits when the request behind a tool call fails makes the agent go on by itself', async () => {
			let step = 0
			const harness = new TestHarness({
				presets: [quickRetries()],
				systemPlugins: [agentStatusPlugin],
				mockHandler: async () => {
					step++
					if (step === 1) return tellUser('tc1')
					if (step === 2) await session.sendMessage('One more thing')
					if (step <= 6) throw outage
					return done
				},
			})
			const session = await harness.createSession('test')
			await session.sendAndWaitForIdle('Hello', { timeoutMs: 10_000 })
			expect(agentStoppedNotifications(session)).toMatchObject([{ willRetry: true }])
			await harness.shutdown()
		})

		it('sessions.get lists an agent whose own retry runs both as working and as stopped', async () => {
			let step = 0
			let asked: Awaited<ReturnType<typeof sessionInfo>> | undefined
			const harness = new TestHarness({
				presets: [quickRetries()],
				systemPlugins: [agentStatusPlugin],
				mockHandler: async () => {
					step++
					if (step <= 5) throw outage
					asked ??= await sessionInfo(session)
					return done
				},
			})
			const session = await harness.createSession('test')
			await session.sendAndWaitForIdle('Hello', { timeoutMs: 10_000 })
			expect(asked).toMatchObject({
				workingAgents: [{ agentId: session.getEntryAgentId() }],
				stoppedAgents: [{ agentId: session.getEntryAgentId(), kind: 'errored', willRetry: true }],
			})
			await harness.shutdown()
		})

		it('a stop is not listed while plugins prepare the request of a new message', async () => {
			let step = 0
			const asked: Awaited<ReturnType<typeof sessionInfo>>[] = []
			const slowStart = definePlugin('slow-start').hook('beforeInference', async () => {
				asked.push(await sessionInfo(session))
				return null
			}).build()
			const harness = new TestHarness({
				presets: [quickRetries()],
				systemPlugins: [agentStatusPlugin, slowStart],
				mockHandler: () => {
					step++
					if (step === 1) throw { type: 'invalid_request', message: 'Bad request' } satisfies LLMError
					return done
				},
			})
			const session = await harness.createSession('test')
			await session.sendMessage('Hello')
			await until(() => agentStoppedNotifications(session).length === 1)
			expect(agentStoppedNotifications(session)[0].willRetry).toBe(false)
			await session.sendAndWaitForIdle('Again')
			expect(asked).toHaveLength(2)
			expect(asked[1].stoppedAgents).toEqual([])
			await harness.shutdown()
		})

		it('a pause during a retry that gets through stays the last thing reported', async () => {
			let step = 0
			const harness = new TestHarness({
				presets: [quickRetries()],
				systemPlugins: [agentStatusPlugin],
				mockHandler: async () => {
					step++
					if (step <= 5) throw outage
					await session.pauseAgent(session.getEntryAgentId()!, 'Hold on')
					return done
				},
			})
			const session = await harness.createSession('test')
			await session.sendMessage('Hello')
			await until(() => session.state.agents.get(session.getEntryAgentId()!)?.turnNumber === 1)
			await Bun.sleep(20)
			expect(agentStatusNotifications(session).at(-1)).toMatchObject({ status: 'idle', stop: { kind: 'paused' } })
			await harness.shutdown()
		})

		it('a message that comes during a call the model refuses makes the agent go on by itself', async () => {
			let step = 0
			const harness = new TestHarness({
				presets: [quickRetries()],
				systemPlugins: [agentStatusPlugin],
				mockHandler: async () => {
					step++
					if (step > 1) return done
					await session.sendMessage('Something else')
					throw { type: 'refusal', message: 'The model refused to answer' } satisfies LLMError
				},
			})
			const session = await harness.createSession('test')
			await session.sendAndWaitForIdle('Hello')
			expect(agentStoppedNotifications(session)).toMatchObject([{ willRetry: true }])
			expect(step).toBe(2)
			await harness.shutdown()
		})

		it('input a plugin holds back does not count as a retry once the agent rests', async () => {
			let failed = false
			const gate = definePlugin('gate').hook('onError', async () => {
				failed = true
				return null
			}).beforeDequeue(() => failed ? { action: 'hold' } : null).build()
			const harness = new TestHarness({
				presets: [quickRetries()],
				systemPlugins: [agentStatusPlugin, gate],
				mockHandler: () => { throw outage },
			})
			const session = await harness.createSession('test')
			const agentId = session.getEntryAgentId()!
			await session.sendMessage('Hello')
			await until(() => failed && session.state.agents.get(agentId)?.completionHandled === true)
			expect(agentStatusNotifications(session).at(-1)).toMatchObject({ status: 'idle', stop: { willRetry: false } })
			expect(await sessionInfo(session)).toMatchObject({ workingAgents: [], stoppedAgents: [{ willRetry: false }] })
			await harness.shutdown()
		})

		for (const [cutOff, failures] of [['the first call', 0], ["the agent's own retry", 5]] as const) {
			it(`a session closed during ${cutOff} goes on after a reopen, and then nobody is listed`, async () => {
				let step = 0
				const cutOffCall = Promise.withResolvers<typeof done>()
				const harness = new TestHarness({
					presets: [quickRetries()],
					systemPlugins: [agentStatusPlugin],
					mockHandler: () => {
						step++
						if (step <= failures) throw outage
						return step === failures + 1 ? cutOffCall.promise : done
					},
				})
				const session = await harness.createSession('test')
				const agentId = session.getEntryAgentId()!
				await session.sendMessage('Hello')
				await until(() => step === failures + 1)
				expect((await session.callPluginMethod('sessions.close', {})).ok).toBe(true)
				cutOffCall.reject({ type: 'aborted', message: 'Closed' } satisfies LLMError)

				const loaded = await harness.sessionManager.getSession(session.sessionId)
				if (!loaded.ok) throw new Error(loaded.error.message)
				expect((await loaded.value.callPluginMethod('sessions.reopen', {})).ok).toBe(true)
				await until(() => step === failures + 2 && loaded.value.state.agents.get(agentId)?.completionHandled === true)
				expect(await sessionInfo(loaded.value)).toMatchObject({ workingAgents: [], stoppedAgents: [] })
				await harness.shutdown()
			})
		}

		it('a resume by hand during the backoff is work, and one that finds nothing to run keeps the stop', async () => {
			let step = 0
			const slowRetries = quickRetries()
			slowRetries.orchestrator.errorResumeBackoff = { baseDelayMs: 60_000, maxDelayMs: 60_000 }
			const harness = new TestHarness({
				presets: [slowRetries],
				systemPlugins: [agentStatusPlugin],
				mockHandler: () => {
					step++
					if (step <= 5) throw outage
					if (step === 6) return done
					throw { type: 'invalid_request', message: 'Bad request' } satisfies LLMError
				},
			})
			const session = await harness.createSession('test')
			const agentId = session.getEntryAgentId()!
			const agent = () => session.state.agents.get(agentId)
			await session.sendMessage('Hello')
			await until(() => agent()?.status === 'errored')
			const before = agentStatusNotifications(session).length
			await session.resumeAgent(agentId)
			await until(() => agent()?.completionHandled === true)
			expect(statuses(session, String(agentId)).slice(before)).toEqual([['thinking', null], ['idle', null]])

			await session.sendMessage('Again')
			await until(() => agent()?.status === 'errored' && agent()?.completionHandled === true)
			await session.resumeAgent(agentId)
			await until(() => agent()?.status === 'pending' && agent()?.completionHandled === true)
			expect(agentStatusNotifications(session).at(-1)).toMatchObject({ status: 'idle', stop: { willRetry: false } })
			expect(await sessionInfo(session)).toMatchObject({ workingAgents: [], stoppedAgents: [{ willRetry: false }] })
			await harness.shutdown()
		})

		it('no agent of a closed session works', async () => {
			const answer = Promise.withResolvers<never>()
			const harness = new TestHarness({
				presets: [createTestPreset()],
				systemPlugins: [agentStatusPlugin],
				mockHandler: () => answer.promise,
			})
			const session = await harness.createSession('test')
			await session.sendMessage('Hello')
			await until(() => session.state.agents.get(session.getEntryAgentId()!)?.status === 'inferring')
			expect((await sessionInfo(session)).workingAgents).toHaveLength(1)
			const closed = await session.callPluginMethod('sessions.close', {})
			expect(closed.ok).toBe(true)
			answer.reject({ type: 'aborted', message: 'The session closed' } satisfies LLMError)
			const stored = await harness.sessionManager.getSession(session.sessionId)
			if (!stored.ok) throw new Error(stored.error.message)
			// The call ended without an event, so the stored agent still infers.
			expect(stored.value.state.agents.get(AgentId('orchestrator_1'))?.status).toBe('inferring')
			expect((await sessionInfo(stored.value)).workingAgents).toEqual([])
			await harness.shutdown()
		})

		it('sessions.get lists a working sub-agent whose orchestrator is at rest', async () => {
			let asked: Awaited<ReturnType<typeof sessionInfo>> | undefined
			let orchestratorSteps = 0
			const harness = new TestHarness({
				presets: [createMultiAgentPreset([{ name: 'worker', system: 'Worker agent.', tools: [], agents: [] }], { orchestratorSystem: 'Orchestrator agent.' })],
				systemPlugins: [agentStatusPlugin],
				mockHandler: async (request) => {
					if (request.systemPrompt.includes('Orchestrator')) {
						orchestratorSteps++
						return orchestratorSteps === 1
							? { content: null, toolCalls: [{ id: ToolCallId('tc1'), name: 'start_worker', input: { message: 'Work' } }], finishReason: 'stop', metrics: MockLLMProvider.defaultMetrics() }
							: done
					}
					await until(() => orchestratorSteps === 2 && session.state.agents.get(session.getEntryAgentId()!)?.completionHandled === true)
					asked = await sessionInfo(session)
					return done
				},
			})
			const session = await harness.createSession('test')
			await session.sendAndWaitForIdle('Start')
			expect(asked).toEqual({ stoppedAgents: [], workingAgents: [{ agentId: 'worker_1', definitionName: 'worker' }] })
			await harness.shutdown()
		})
	})

	describe('stopped agents in sessions.get', () => {
		const sessionInfoSchema = z.object({ stoppedAgents: z.array(agentStopSchema) })

		/** What a client reads when it (re)loads the page. */
		async function stoppedAgents(session: { callPluginMethod: (method: string, input: unknown) => Promise<{ ok: true; value: unknown } | { ok: false; error: { message: string } }> }) {
			const result = await session.callPluginMethod('sessions.get', {})
			if (!result.ok) throw new Error(result.error.message)
			return sessionInfoSchema.parse(result.value).stoppedAgents
		}

		const withoutSession = ({ sessionId: _sessionId, ...stop }: AgentStoppedNotification) => stop

		const retryPreset = (baseDelayMs: number) => {
			const preset = createTestPreset()
			return { ...preset, orchestrator: { ...preset.orchestrator, errorResumeBackoff: { baseDelayMs, maxDelayMs: 60_000 } } }
		}

		it('lists an errored agent as its agentStopped notification reported it, across a server restart, until a turn commits', async () => {
			let failing = true
			const presets = [retryPreset(1)]
			const llmProvider = new MockLLMProvider(() => {
				if (failing) throw { type: 'invalid_request', message: 'Bad request', statusCode: 400, providerError: { statusCode: 400, body: '{"message":"Bad request"}' } }
				return { content: 'Answered', toolCalls: [], finishReason: 'stop', metrics: MockLLMProvider.defaultMetrics() }
			})
			const first = new TestHarness({ presets, systemPlugins: [agentStatusPlugin], llmProvider })
			const session = await first.createSession('test')
			const entryAgentId = session.getEntryAgentId()!
			await session.sendMessage('Trigger error')
			await waitForAgentStatus(session, entryAgentId, 'errored')

			const live = agentStoppedNotifications(session)
			expect(live).toHaveLength(1)
			const [failure] = await session.getEventsByType(llmEvents, 'inference_failed')
			const expected = [{ ...withoutSession(live[0]), timestamp: failure.timestamp }]
			expect(await stoppedAgents(session)).toEqual(expected)
			expect(expected[0].inferenceFailure).toEqual({ errorType: 'invalid_request', model: 'mock', providerError: { statusCode: 400, body: '{"message":"Bad request"}' } })
			await first.shutdown()

			// The restart resets the agent to pending, but nothing answered the message that failed.
			const restarted = new TestHarness({ presets, systemPlugins: [agentStatusPlugin], llmProvider, eventStore: first.eventStore })
			await restarted.sessionManager.loadAllSessions()
			const reloaded = await restarted.sessionManager.getSession(session.sessionId)
			if (!reloaded.ok) throw new Error(reloaded.error.message)
			expect(await stoppedAgents(reloaded.value)).toEqual(expected)

			failing = false
			const sent = await reloaded.value.callPluginMethod('user-chat.sendMessage', { content: 'Try again' })
			if (!sent.ok) throw new Error(sent.error.message)
			const deadline = Date.now() + 5_000
			while (reloaded.value.state.agents.get(entryAgentId)?.inferenceError !== undefined && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10))
			expect(await stoppedAgents(reloaded.value)).toEqual([])

			await restarted.shutdown()
		})

		it('keeps the failure the error notice reported while a provider outage repeats', async () => {
			let outage = 0
			const harness = new TestHarness({
				presets: [retryPreset(200)],
				systemPlugins: [agentStatusPlugin],
				mockHandler: () => {
					outage++
					throw { type: 'server_error', message: `upstream 502 #${outage}`, retryAfterMs: 1, providerError: { statusCode: 502, body: 'bad gateway' } }
				},
			})
			const session = await harness.createSession('test')
			const entryAgentId = session.getEntryAgentId()!
			await session.sendMessage('Hello')
			await waitForAgentStatus(session, entryAgentId, 'errored')
			// Read in a backoff after its second failure (400 ms or more).
			const failedTwice = () => {
				const agent = session.state.agents.get(entryAgentId)
				return agent?.status === 'errored' && (agent.consecutiveInferenceFailures ?? 0) >= 2
			}
			const deadline = Date.now() + 5_000
			while (!failedTwice() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 5))
			expect(failedTwice()).toBe(true)

			const live = agentStoppedNotifications(session)
			expect(live).toHaveLength(1)
			const [firstFailure] = await session.getEventsByType(llmEvents, 'inference_failed')
			expect(await stoppedAgents(session)).toEqual([{ ...withoutSession(live[0]), timestamp: firstFailure.timestamp }])

			await harness.shutdown()
		})

		for (const failure of [
			{ type: 'refusal', message: 'The model refused to answer' },
			{ type: 'server_error', message: 'Bad gateway', retryAfterMs: 1 },
		] satisfies LLMError[]) {
			it(`${failure.type}: the last stop reported is the one listed, for a pause made during the failing call and after its resume`, async () => {
				let pause: (() => Promise<void>) | undefined
				const harness = new TestHarness({
					presets: [createTestPreset()],
					systemPlugins: [agentStatusPlugin],
					llmProvider: new MockLLMProvider(async () => {
						await pause?.()
						pause = undefined
						throw failure
					}),
				})
				const session = await harness.createSession('test')
				const entryAgentId = session.getEntryAgentId()!
				pause = () => session.pauseAgent(entryAgentId, 'Hold on')
				const lastReported = () => agentStoppedNotifications(session).at(-1)?.kind
				const failures = async () => (await session.getEventsByType(llmEvents, 'inference_failed')).length

				await session.sendMessage('Hello')
				for (const [failed, kind] of [[1, 'paused'], [2, 'errored']] as const) {
					const deadline = Date.now() + 5_000
					while ((await failures()) < failed && Date.now() < deadline) await Bun.sleep(5)
					await Bun.sleep(50)
					expect(await failures()).toBe(failed)
					expect((await stoppedAgents(session)).map((stop) => stop.kind)).toEqual([kind])
					expect(lastReported()).toBe(kind)
					if (kind === 'paused') await session.resumeAgent(entryAgentId)
				}
				await harness.shutdown()
			})
		}

		it('lists a paused agent after a server restart, and not once it is resumed', async () => {
			const presets = [createTestPreset()]
			const llmProvider = MockLLMProvider.withFixedResponse({ content: 'Done', toolCalls: [] })
			const first = new TestHarness({ presets, systemPlugins: [agentStatusPlugin], llmProvider })
			const session = await first.createSession('test')
			const entryAgentId = session.getEntryAgentId()!
			await session.sendAndWaitForIdle('Hello')
			const live = await first.sessionManager.getSession(session.sessionId)
			if (!live.ok) throw new Error(live.error.message)
			const paused = await live.value.pauseAgent(entryAgentId, 'Pausing for review')
			if (!paused.ok) throw new Error(paused.error.message)
			const notified = agentStoppedNotifications(session)
			expect(notified).toHaveLength(1)
			await first.shutdown()

			const restarted = new TestHarness({ presets, systemPlugins: [agentStatusPlugin], llmProvider, eventStore: first.eventStore })
			await restarted.sessionManager.loadAllSessions()
			const reloaded = await restarted.sessionManager.getSession(session.sessionId)
			if (!reloaded.ok) throw new Error(reloaded.error.message)
			expect(await stoppedAgents(reloaded.value)).toEqual([{ ...withoutSession(notified[0]), timestamp: expect.any(Number) }])
			expect((await stoppedAgents(reloaded.value))[0]).toMatchObject({ kind: 'paused', reason: 'manual', message: 'Pausing for review' })

			const resumed = await reloaded.value.resumeAgent(entryAgentId)
			if (!resumed.ok) throw new Error(resumed.error.message)
			expect(await stoppedAgents(reloaded.value)).toEqual([])

			await restarted.shutdown()
		})
	})
})
