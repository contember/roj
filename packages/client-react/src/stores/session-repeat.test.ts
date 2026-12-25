import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test'
import { type ChatMessage, ChatMessageId, SessionId } from '@roj-ai/shared'
import { type PendingAttachment, useSessionStore } from './session-store.js'

interface SentMessage {
	content: string
	context?: string
	deliveryId?: string
}

/** What the agent got, by a server that recognises a repeated delivery and refuses a changed answer. */
let delivered: SentMessage[]
let receipts: Map<string, string>
let answers: Map<string, unknown>
/** Loses the next answers of the server, after it did what it was asked. */
let lostAnswers: number
/** A server from before `deliveryId` and the conflict of answers. */
let oldServer: boolean
let restore: () => void

const conflict = { ok: false, error: { type: 'user_chat_answer_conflict', message: 'The question was already answered with a different answer' } }

function receive(method: string, input: Record<string, unknown>): unknown {
	if (method === 'user-chat.sendMessage') {
		const { content, context, deliveryId } = input
		if (typeof content !== 'string') throw new Error('No content')
		const known = typeof deliveryId === 'string' && !oldServer ? receipts.get(deliveryId) : undefined
		if (known !== undefined) return { ok: true, value: { messageId: known } }
		delivered.push({ content, ...(typeof context === 'string' ? { context } : {}) })
		const messageId = `m${delivered.length}`
		if (typeof deliveryId === 'string') receipts.set(deliveryId, messageId)
		return { ok: true, value: { messageId } }
	}
	if (method === 'user-chat.answerQuestion') {
		const questionId = String(input.questionId)
		if (!answers.has(questionId)) answers.set(questionId, input.answer)
		else if (!oldServer && JSON.stringify(answers.get(questionId)) !== JSON.stringify(input.answer)) return conflict
		return { ok: true, value: {} }
	}
	if (method === 'user-chat.getMessages') {
		return { ok: true, value: { messages: questions.map((q) => (q.type === 'ask_user' && answers.has(q.questionId) ? { ...q, answered: true, answer: answers.get(q.questionId) } : q)) } }
	}
	return { ok: false, error: { type: 'not_found', message: 'not mocked' } }
}

const ask = (questionId: string): ChatMessage => ({
	type: 'ask_user',
	questionId: ChatMessageId(questionId),
	question: `Question ${questionId}?`,
	inputType: { type: 'text' },
	answered: false,
	timestamp: 1,
})
let questions: ChatMessage[]

const store = () => useSessionStore.getState()
const flush = async () => {
	for (let i = 0; i < 5; i++) await new Promise<void>((resolve) => setImmediate(resolve))
}

beforeEach(() => {
	delivered = []
	receipts = new Map()
	answers = new Map()
	questions = []
	lostAnswers = 0
	oldServer = false
	const log = spyOn(console, 'error').mockImplementation(() => {})
	const fetchSpy = spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
		const request = JSON.parse(typeof init?.body === 'string' ? init.body : '{}')
		const value = Array.isArray(request.batch)
			? { results: request.batch.map((call: { method: string; input: Record<string, unknown> }) => receive(call.method, call.input)) }
			: receive(request.method, request.input)
		if (lostAnswers > 0 && !JSON.stringify(request).includes('getMessages')) {
			lostAnswers--
			throw new Error('Network lost')
		}
		return Response.json(value)
	})
	useSessionStore.setState({ sessionId: SessionId('session-1'), entryAgentId: 'agent-1', status: 'active' })
	restore = () => {
		fetchSpy.mockRestore()
		log.mockRestore()
	}
})

afterEach(() => {
	store().clearSession()
	store().setMessageContext(null)
	restore()
})

describe('a message sent again after the answer of the server was lost', () => {
	it('reaches the agent once', async () => {
		lostAnswers = 2
		await store().sendMessage('Make it blue')
		await store().sendMessage('Make it blue')
		await store().sendMessage(' Make it blue ')
		expect(delivered).toEqual([{ content: 'Make it blue' }])
		expect(store().messages).toMatchObject([{ messageId: 'm1', content: 'Make it blue' }])
	})

	it('is a new message when its text changed', async () => {
		lostAnswers = 1
		await store().sendMessage('Make it blue')
		await store().sendMessage('Make it green')
		expect(delivered).toEqual([{ content: 'Make it blue' }, { content: 'Make it green' }])
	})

	it('is a new message once the server confirmed the first', async () => {
		await store().sendMessage('Yes')
		await store().sendMessage('Yes')
		expect(delivered).toHaveLength(2)

		lostAnswers = 1
		await store().sendMessage('No')
		await store().sendMessage('No')
		await store().sendMessage('No')
		expect(delivered).toHaveLength(4)
	})

	it('is a new message when another one was sent since', async () => {
		lostAnswers = 1
		await store().sendMessage('Yes')
		await store().sendMessage('Make it blue')
		await store().sendMessage('Yes')
		expect(delivered.map((message) => message.content)).toEqual(['Yes', 'Make it blue', 'Yes'])
	})

	it('is a new message in another session', async () => {
		lostAnswers = 1
		await store().sendMessage('Yes')
		useSessionStore.setState({ sessionId: SessionId('session-2') })
		await store().sendMessage('Yes')
		expect(delivered).toHaveLength(2)
	})

	it('is the same message when its context changed meanwhile', async () => {
		lostAnswers = 1
		store().setMessageContext('Viewing page A')
		await store().sendMessage('Make it blue')
		store().setMessageContext('Viewing page B')
		await store().sendMessage('Make it blue')
		expect(delivered).toEqual([{ content: 'Make it blue', context: 'Viewing page A' }])
	})

	it('is a new message when a file was attached since, as the first one went without it', async () => {
		const attachment: PendingAttachment = { uploadId: 'upload-1', filename: 'logo.png', status: 'ready' }
		lostAnswers = 2
		await store().sendMessage('Use this')
		useSessionStore.setState({ pendingAttachments: new Map([[attachment.uploadId, attachment]]) })
		await store().sendMessage('Use this')
		expect(delivered).toHaveLength(2)
		await store().sendMessage('Use this')
		expect(delivered).toHaveLength(2)
		expect(store().pendingAttachments.size).toBe(0)
	})

	it('still arrives at a server that does not know deliveries', async () => {
		oldServer = true
		await store().sendMessage('Make it blue')
		expect(delivered).toEqual([{ content: 'Make it blue' }])
	})
})

describe('an answer sent again after the answer of the server was lost', () => {
	beforeEach(() => {
		questions = [ask('q1'), ask('q2')]
		useSessionStore.setState({
			messages: questions,
			pendingQuestions: ['q1', 'q2'].map((questionId) => ({ questionId, question: `Question ${questionId}?`, inputType: { type: 'text' }, timestamp: 1 })),
		})
	})
	const shownAnswers = () => store().messages.map((m) => (m.type === 'ask_user' ? m.answer : undefined))

	it('is accepted when it is the same', async () => {
		lostAnswers = 1
		await store().answerQuestion('q1', 'Blue')
		await store().answerQuestion('q1', 'Blue')
		expect(store().questionSubmitStatus.get('q1')).toBe('success')
		expect(shownAnswers()).toEqual(['Blue', undefined])
	})

	it('is refused when it changed, and the chat shows the answer the agent has', async () => {
		lostAnswers = 1
		await store().answerQuestion('q1', 'Blue')
		await store().answerQuestion('q1', 'Green')
		await flush()
		expect(answers.get('q1')).toBe('Blue')
		expect(shownAnswers()).toEqual(['Blue', undefined])
		expect(store().questionSubmitStatus.get('q1')).toBe('conflict')
		expect(store().pendingQuestions.map((q) => q.questionId)).toEqual(['q2'])
	})

	it('is refused among several answers, and only the changed one is marked', async () => {
		store().setDraftAnswer('q1', 'Blue')
		store().setDraftAnswer('q2', 'Large')
		lostAnswers = 1
		await store().submitAllAnswers()
		store().setDraftAnswer('q1', 'Green')
		await store().submitAllAnswers()
		await flush()
		expect(shownAnswers()).toEqual(['Blue', 'Large'])
		expect(store().pendingQuestions).toEqual([])
		expect([...store().questionSubmitStatus]).toEqual([['q1', 'conflict']])
	})

	it('still settles with a server that knows no conflict', async () => {
		oldServer = true
		lostAnswers = 1
		await store().answerQuestion('q1', 'Blue')
		await store().answerQuestion('q1', 'Green')
		expect(store().questionSubmitStatus.get('q1')).toBe('success')
	})
})
