import { expect, it } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import z from 'zod/v4'
import { LLMLogger } from '~/core/llm/logger.js'
import { MockLLMProvider } from '~/core/llm/mock.js'
import { llmEvents } from '~/core/llm/state.js'
import { createTool } from '~/core/tools/definition.js'
import { ToolCallId } from '~/core/tools/schema.js'
import { Ok } from '~/lib/utils/result.js'
import { createNodeFileSystem, createTestPreset, TestHarness } from '~/testing/index.js'

it('a session whose call log was deleted during a turn finishes the turn and keeps the cost of every call', async () => {
	const basePath = await mkdtemp(join(tmpdir(), 'roj-call-log-'))
	const deleteLog = createTool({
		name: 'delete_log',
		description: 'Deletes the call log',
		input: z.object({}),
		execute: async (_input, context) => {
			await rm(join(basePath, 'sessions', context.sessionId, 'calls'), { recursive: true })
			return Ok('Deleted')
		},
	})
	const base = createTestPreset()
	const harness = new TestHarness({
		presets: [{ ...base, orchestrator: { ...base.orchestrator, tools: [deleteLog] } }],
		llmProvider: MockLLMProvider.withSequence([
			{ toolCalls: [{ id: ToolCallId('call-1'), name: 'delete_log', input: {} }], metrics: { ...MockLLMProvider.defaultMetrics(), cost: 0.25 } },
			{ content: 'Done', toolCalls: [], metrics: { ...MockLLMProvider.defaultMetrics(), cost: 0.5 } },
		]),
		llmLogger: new LLMLogger({ basePath, enabled: true, fs: createNodeFileSystem() }),
	})
	try {
		const session = await harness.createSession('test')
		await session.sendAndWaitForIdle('Go')

		const completed = await session.getEventsByType(llmEvents, 'inference_completed')
		expect(completed.map((event) => event.metrics.cost)).toEqual([0.25, 0.5])
		expect(session.state.agents.get(session.getEntryAgentId()!)?.status).toBe('pending')
	} finally {
		await harness.shutdown()
		await rm(basePath, { recursive: true, force: true })
	}
})
