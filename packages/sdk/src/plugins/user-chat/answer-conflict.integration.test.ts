import { afterEach, describe, expect, it } from 'bun:test'
import z from 'zod/v4'
import { MemoryEventStore } from '~/core/events/memory.js'
import type { DomainEvent } from '~/core/events/types.js'
import type { SessionId } from '~/core/sessions/schema.js'
import { createTestPreset, TestHarness } from '~/testing/index.js'
import { userChatEvents } from './plugin.js'

class SlowEventStore extends MemoryEventStore {
	override async appendBatch(sessionId: SessionId, events: DomainEvent[]): Promise<void> {
		await Bun.sleep(5)
		await super.appendBatch(sessionId, events)
	}
	override async append(sessionId: SessionId, event: DomainEvent): Promise<void> {
		await this.appendBatch(sessionId, [event])
	}
}

describe('an answer to a question that was already answered', () => {
	const harnesses: TestHarness[] = []
	afterEach(async () => {
		for (const harness of harnesses.splice(0)) await harness.shutdown()
	})

	const conflict = { ok: false, error: { type: 'user_chat_answer_conflict', httpStatus: 409 } }

	async function asked() {
		const eventStore = new SlowEventStore()
		const start = () => {
			const harness = new TestHarness({ presets: [createTestPreset()], eventStore })
			harnesses.push(harness)
			return harness
		}
		const harness = start()
		const session = await harness.createSession('test')
		const agentId = session.getEntryAgentId()
		if (!agentId) throw new Error('Expected entry agent')
		// Nothing reads the answers, so the log holds exactly what was accepted.
		await session.pauseAgent(agentId, 'Inspect accepted answers')
		expect((await session.callPluginMethod('user-chat.askQuestion', { agentId, question: 'Which colours?', inputType: { type: 'text' } })).ok).toBe(true)
		const [{ messageId: questionId }] = await session.getEventsByType(userChatEvents, 'user_question_asked')
		const answer = (value: unknown) => session.callPluginMethod('user-chat.answerQuestion', { agentId, questionId, answer: value })
		const accepted = async () => (await session.getEventsByType(userChatEvents, 'user_chat_answer_received')).map((event) => event.answerValue)
		const reopen = async (owner: TestHarness) => {
			const reopened = await owner.sessionManager.getSession(session.sessionId)
			if (!reopened.ok) throw new Error(reopened.error.message)
			return (value: unknown) => reopened.value.callPluginMethod('user-chat.answerQuestion', { agentId, questionId, answer: value })
		}
		return { session, harness, answer, accepted, start, reopen }
	}

	it.each([
		['a text', 'Blue', 'Green'],
		['choices', ['red', 'blue'], ['red']],
		['a confirmation', true, false],
		['no value', undefined, 'Green'],
	])('refuses a changed one and confirms a repeated one: %s', async (_kind, first, changed) => {
		const { answer, accepted } = await asked()
		expect(await answer(first)).toEqual({ ok: true, value: {} })
		expect(await answer(changed)).toMatchObject(conflict)
		expect(await answer(first)).toEqual({ ok: true, value: {} })
		expect(await accepted()).toEqual([first])
	})

	it('confirms the same choices picked in another order', async () => {
		const { answer, accepted } = await asked()
		expect((await answer(['red', 'blue'])).ok).toBe(true)
		expect(await answer(['blue', 'red'])).toEqual({ ok: true, value: {} })
		expect(await accepted()).toEqual([['red', 'blue']])
	})

	it('decides between answers that come while the first is being stored', async () => {
		const { answer, accepted } = await asked()
		const results = await Promise.all([answer('Blue'), answer('Green'), answer('Blue')])
		expect(results).toMatchObject([{ ok: true }, conflict, { ok: true }])
		expect(await accepted()).toEqual(['Blue'])
	})

	it('refuses a changed one in a closed session too', async () => {
		const { session, harness, answer, accepted, reopen } = await asked()
		expect((await answer('Blue')).ok).toBe(true)
		await session.close()
		const closed = await reopen(harness)
		expect(await closed('Green')).toMatchObject(conflict)
		expect(await closed('Blue')).toEqual({ ok: true, value: {} })
		expect(await accepted()).toEqual(['Blue'])
	})

	it('compares with the answer stored before a restart', async () => {
		const { harness, answer, start, reopen } = await asked()
		expect((await answer(['red', 'blue'])).ok).toBe(true)
		await harness.shutdown()
		const again = await reopen(start())
		expect(await again(['red'])).toMatchObject(conflict)
		expect(await again(['red', 'blue'])).toEqual({ ok: true, value: {} })
	})
})

it('raises the revision of the message list with every change, and keeps it over a restart', async () => {
	const eventStore = new MemoryEventStore()
	const harness = new TestHarness({ presets: [createTestPreset()], eventStore })
	const restarted = new TestHarness({ presets: [createTestPreset()], eventStore })
	try {
		const session = await harness.createSession('test')
		const agentId = session.getEntryAgentId()
		if (!agentId) throw new Error('Expected entry agent')
		await session.pauseAgent(agentId, 'Nothing else changes the list')
		const listSchema = z.object({ messages: z.array(z.unknown()), revision: z.number() })
		const list = async () => {
			const result = await session.callPluginMethod('user-chat.getMessages', { sessionId: session.sessionId })
			if (!result.ok) throw new Error(result.error.message)
			return listSchema.parse(result.value)
		}
		const revisions = [(await list()).revision]
		for (const change of [
			() => session.callPluginMethod('user-chat.sendMessage', { agentId, content: 'Hello' }),
			() => session.callPluginMethod('user-chat.tellUser', { agentId, message: 'Hi', format: 'text' }),
			() => session.callPluginMethod('user-chat.askQuestion', { agentId, question: 'Which?', inputType: { type: 'text' } }),
			async () => {
				const [{ messageId: questionId }] = await session.getEventsByType(userChatEvents, 'user_question_asked')
				return session.callPluginMethod('user-chat.answerQuestion', { agentId, questionId, answer: 'Blue' })
			},
		]) {
			expect((await change()).ok).toBe(true)
			revisions.push((await list()).revision)
		}
		expect(revisions).toEqual([...new Set(revisions)].sort((a, b) => a - b))

		const before = await list()
		await harness.shutdown()
		const reopened = await restarted.sessionManager.getSession(session.sessionId)
		if (!reopened.ok) throw new Error(reopened.error.message)
		expect(await reopened.value.callPluginMethod('user-chat.getMessages', { sessionId: session.sessionId })).toEqual({ ok: true, value: before })
	} finally {
		await harness.shutdown()
		await restarted.shutdown()
	}
})
