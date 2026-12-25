import { afterEach, describe, expect, it } from 'bun:test'
import { MemoryEventStore } from '~/core/events/memory.js'
import { createTestPreset, TestHarness } from '~/testing/index.js'
import { userChatEvents } from './plugin.js'

describe('an answer to a question that was already answered', () => {
	const harnesses: TestHarness[] = []
	afterEach(async () => {
		for (const harness of harnesses.splice(0)) await harness.shutdown()
	})

	const conflict = { ok: false, error: { type: 'user_chat_answer_conflict', httpStatus: 409 } }

	async function asked() {
		const eventStore = new MemoryEventStore()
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
