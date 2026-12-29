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
/** How long it takes until the loss shows. */
let lossShows: Promise<void> | undefined
/** A server from before `deliveryId` and the conflict of answers. */
let oldServer: boolean
/** What the server answers instead of taking a message. */
let refusal: unknown
let restore: () => void

const conflict = { ok: false, error: { type: 'user_chat_answer_conflict', message: 'The question was already answered with a different answer' } }

function receive(method: string, input: Record<string, unknown>): unknown {
	if (method === 'uploads.listPending') return { ok: true, value: { uploads: [] } }
	if (method === 'user-chat.sendMessage') {
		if (refusal !== undefined) return refusal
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
	lossShows = undefined
	oldServer = false
	refusal = undefined
	const log = spyOn(console, 'error').mockImplementation(() => {})
	const fetchSpy = spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
		const request = JSON.parse(typeof init?.body === 'string' ? init.body : '{}')
		const value = Array.isArray(request.batch)
			? { results: request.batch.map((call: { method: string; input: Record<string, unknown> }) => receive(call.method, call.input)) }
			: receive(request.method, request.input)
		if (lostAnswers > 0 && /user-chat\.(sendMessage|answerQuestion)/.test(JSON.stringify(request))) {
			lostAnswers--
			await lossShows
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
	useSessionStore.setState({ draftMessages: new Map() })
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

	it('is a new message when one sent later was repeated and confirmed', async () => {
		lostAnswers = 2
		await store().sendMessage('Yes')
		await store().sendMessage('Make it blue')
		await store().sendMessage('Make it blue')
		await store().sendMessage('Yes')
		expect(delivered.map((message) => message.content)).toEqual(['Yes', 'Make it blue', 'Yes'])
	})

	it('is the same message when one sent later failed too', async () => {
		lostAnswers = 2
		await store().sendMessage('Yes')
		await store().sendMessage('Make it blue')
		await store().sendMessage('Yes')
		await store().sendMessage('Make it blue')
		expect(delivered.map((message) => message.content)).toEqual(['Yes', 'Make it blue'])
	})

	const reply: ChatMessage = { type: 'agent_message', messageId: ChatMessageId('m2'), content: 'Done. Shall I publish it too?', format: 'text', timestamp: 2 }

	it('is a new message once the agent wrote, and the chat shows the first', async () => {
		lostAnswers = 1
		await store().sendMessage('Yes')
		questions = [{ type: 'user_message', messageId: ChatMessageId('m1'), content: 'Yes', timestamp: 1 }, reply]
		store().handleServerMessage('agentMessage', { ...reply, sessionId: 'session-1' })
		await store().sendMessage('Yes')
		expect(delivered).toHaveLength(2)
		await flush()
		expect(store().messages.map((m) => (m.type === 'ask_user' ? m.question : m.content))).toEqual(['Yes', reply.content, 'Yes'])
	})

	it('is a new message once the chat was read again and the agent wrote, also when the server shortened the first', async () => {
		lostAnswers = 1
		await store().sendMessage('A very long text')
		questions = [{ type: 'user_message', messageId: ChatMessageId('m1'), content: 'A very [shortened]', timestamp: 1 }, reply]
		store().handleServerMessage('initProgress', { step: 'ready' })
		await flush()
		await store().sendMessage('A very long text')
		expect(delivered).toHaveLength(2)
	})

	it('is a new message when the agent wrote before the loss was known', async () => {
		lostAnswers = 1
		const sending = store().sendMessage('Yes')
		questions = [{ type: 'user_message', messageId: ChatMessageId('m1'), content: 'Yes', timestamp: 1 }, reply]
		store().handleServerMessage('agentMessage', { ...reply, sessionId: 'session-1' })
		await sending
		await flush()
		expect(store().messages.map((m) => (m.type === 'ask_user' ? m.question : m.content))).toEqual(['Yes', reply.content])
		await store().sendMessage('Yes')
		expect(delivered).toHaveLength(2)
	})

	it('is a new message once the chat was read again and shows the first', async () => {
		lostAnswers = 1
		await store().sendMessage('Yes')
		questions = [{ type: 'user_message', messageId: ChatMessageId('m1'), content: 'Yes', timestamp: 1 }, reply]
		store().handleServerMessage('initProgress', { step: 'ready' })
		await flush()
		expect(store().messages).toHaveLength(2)
		await store().sendMessage('Yes')
		expect(delivered).toHaveLength(2)
	})

	it('is the same message when the chat was read again and shows only an older one with that text', async () => {
		questions = [{ type: 'user_message', messageId: ChatMessageId('m0'), content: 'Yes', timestamp: 1 }]
		useSessionStore.setState({ messages: questions })
		lostAnswers = 1
		await store().sendMessage('Yes')
		store().handleServerMessage('initProgress', { step: 'ready' })
		await flush()
		await store().sendMessage('Yes')
		expect(delivered).toHaveLength(1)
	})

	it('is a new message once a question was answered', async () => {
		lostAnswers = 1
		await store().sendMessage('Yes')
		useSessionStore.setState({ messages: [ask('q1')], pendingQuestions: [{ questionId: 'q1', question: 'Question q1?', inputType: { type: 'text' }, timestamp: 1 }] })
		await store().answerQuestion('q1', 'Blue')
		await store().sendMessage('Yes')
		expect(delivered).toHaveLength(2)
	})

	it('goes out with its present context when the server refused the first', async () => {
		refusal = { ok: false, error: { type: 'validation_error', message: 'Message too large' } }
		store().setMessageContext('A long page')
		await store().sendMessage('Make it blue')
		refusal = undefined
		store().setMessageContext('A short page')
		await store().sendMessage('Make it blue')
		expect(delivered).toEqual([{ content: 'Make it blue', context: 'A short page' }])
	})

	it('leaves the session opened since alone', async () => {
		lostAnswers = 1
		questions = [ask('q1')]
		const sending = store().sendMessage('Yes')
		useSessionStore.setState({ sessionId: SessionId('session-2'), messages: [], pendingMessages: new Map() })
		store().handleServerMessage('agentMessage', { ...reply, sessionId: 'session-2' })
		await sending
		await flush()
		expect(store().messages).toEqual([reply])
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

describe('a message whose sending failed although the server took it', () => {
	const listed = (messageId: string, content: string): ChatMessage => ({ type: 'user_message', messageId: ChatMessageId(messageId), content, timestamp: 1 })
	const readChat = async () => {
		store().handleServerMessage('initProgress', { step: 'ready' })
		await flush()
	}
	const draft = () => store().draftMessages.get(store().sessionId)
	const attachment: PendingAttachment = { uploadId: 'upload-1', filename: 'logo.png', status: 'ready' }
	const attach = () => useSessionStore.setState({ pendingAttachments: new Map([[attachment.uploadId, attachment]]) })

	it('counts as sent when the chat showed it before the failure', async () => {
		const loss = Promise.withResolvers<void>()
		lossShows = loss.promise
		lostAnswers = 1
		attach()
		const sending = store().sendMessage('Yes')
		questions = [listed('m1', 'Yes')]
		await readChat()
		loss.resolve()
		expect(await sending).toBe(true)
		expect(store()).toMatchObject({ messages: questions, error: null })
		expect(store().pendingMessages.size).toBe(0)
		expect(store().pendingAttachments.size).toBe(0)
	})

	it.each([
		['its text', ' Make it blue ', undefined],
		['its text and keeps what was typed since', 'Make it blue\nAnd bigger', 'And bigger'],
		['nothing of a text changed since', 'Make it blue and bigger', 'Make it blue and bigger'],
	])('takes out of the field %s once the chat shows it', async (_what, text, left) => {
		lostAnswers = 1
		attach()
		expect(await store().sendMessage('Make it blue')).toBe(false)
		store().setDraftMessage(SessionId('session-1'), text)
		questions = [listed('m1', 'Make it blue')]
		await readChat()
		expect(draft()).toBe(left)
		expect(store().pendingAttachments.size).toBe(0)
	})

	it.each([
		['the first is confirmed before', true],
		['the first is confirmed after', false],
	])('does not count as sent for another one with the same text, when %s the other fails', async (_when, firstEndsFirst) => {
		const [first, second] = [Promise.withResolvers<Response>(), Promise.withResolvers<Response>()]
		const answers = [first, second]
		const fetchSpy = spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
			if (String(init?.body).includes('user-chat.sendMessage')) return answers.shift()?.promise ?? Response.error()
			return Response.json({ ok: true, value: { messages: [listed('m1', 'Yes')] } })
		})
		const sends = [store().sendMessage('Yes'), store().sendMessage('Yes')]
		const confirm = async () => {
			first.resolve(Response.json({ ok: true, value: { messageId: 'm1' } }))
			await sends[0]
		}
		if (firstEndsFirst) await confirm()
		second.reject(new Error('Network lost'))
		expect(await sends[1]).toBe(false)
		store().setDraftMessage(SessionId('session-1'), 'Yes')
		if (!firstEndsFirst) await confirm()
		await readChat()
		expect(draft()).toBe('Yes')
		fetchSpy.mockRestore()
	})

	describe.each([
		['a server that lists delivery IDs', true],
		['an older server that does not', false],
	])('of two equal ones sent at once, with %s', (_server, listsDeliveries) => {
		/** Sends the text twice. The server takes the sends given, in that order; every answer waits for its `end`. */
		async function sendTwice(text: string, arrived: number[]) {
			const requests: string[] = []
			const ends = [Promise.withResolvers<void>(), Promise.withResolvers<void>()]
			const stored: { deliveryId: string }[] = []
			const history = () => stored.map((message, i): ChatMessage => ({
				type: 'user_message',
				messageId: ChatMessageId(`m${i + 1}`),
				content: text,
				timestamp: 1,
				...(listsDeliveries ? message : {}),
			}))
			const take = (deliveryId: string) => {
				if (!stored.some((message) => message.deliveryId === deliveryId)) stored.push({ deliveryId })
				return Response.json({ ok: true, value: { messageId: `m${stored.findIndex((message) => message.deliveryId === deliveryId) + 1}` } })
			}
			const fetchSpy = spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
				const { method, input } = JSON.parse(typeof init?.body === 'string' ? init.body : '{}')
				if (method === 'sessions.get') return Response.json({ ok: true, value: { entryAgentId: 'agent-1', agentCount: 1 } })
				if (method !== 'user-chat.sendMessage') return Response.json({ ok: true, value: { messages: history() } })
				const index = requests.push(input.deliveryId) - 1
				await ends[index]?.promise
				return take(input.deliveryId)
			})
			const sends = [store().sendMessage(text), store().sendMessage(text)]
			await flush()
			for (const index of arrived) take(requests[index] ?? '')
			await readChat()
			return {
				stored,
				confirm: (index: number) => {
					ends[index]?.resolve()
					return sends[index]
				},
				lose: (index: number) => {
					ends[index]?.reject(new Error('Network lost'))
					return sends[index]
				},
				restore: () => fetchSpy.mockRestore(),
			}
		}

		it('both count as sent when the server has both', async () => {
			const { lose, restore } = await sendTwice(`Both, listed: ${listsDeliveries}`, [0, 1])
			expect(await lose(0)).toBe(true)
			expect(await lose(1)).toBe(true)
			restore()
		})

		// By text alone the two cannot be told apart.
		if (!listsDeliveries) return

		it.each([
			['first', 'first', 0, 0],
			['first', 'second', 0, 1],
			['second', 'first', 1, 0],
			['second', 'second', 1, 1],
		])('only the one the server has counts as sent: it has the %s and the %s fails first', async (has, fails, arrived, failsFirst) => {
			const text = `Only the ${has}, the ${fails} fails first`
			const { stored, lose, restore } = await sendTwice(text, [arrived])
			const results = new Map<number, boolean | undefined>()
			for (const index of [failsFirst, 1 - failsFirst]) results.set(index, await lose(index))
			expect(results.get(arrived)).toBe(true)
			expect(results.get(1 - arrived)).toBe(false)

			// The text is still in the field; sent again, it arrives.
			store().setDraftMessage(SessionId('session-1'), text)
			await readChat()
			expect(draft()).toBe(text)
			const again = store().sendMessage(text)
			await flush()
			expect(await again).toBe(true)
			expect(stored).toHaveLength(2)
			restore()
		})

		it('the lost one is not taken for the other when that is confirmed later', async () => {
			const { lose, confirm, restore } = await sendTwice('Lost, then the other confirmed', [1])
			expect(await lose(0)).toBe(false)
			expect(await confirm(1)).toBe(true)
			restore()
		})
	})

	it('is recognised by its delivery ID although the server shortened its text', async () => {
		lostAnswers = 1
		const sending = store().sendMessage('A text the server shortens')
		await sending
		store().setDraftMessage(SessionId('session-1'), 'A text the server shortens')
		const [deliveryId] = receipts.keys()
		questions = [{ type: 'user_message', messageId: ChatMessageId('m1'), deliveryId, content: 'A text [shortened]', timestamp: 1 }]
		await readChat()
		expect(draft()).toBeUndefined()
	})

	it.each([false, true])('leaves one with the same text and a file, which the server does not have, in the composer (agent wrote: %p)', async (agentWrote) => {
		lostAnswers = 1
		await store().sendMessage('Use this')
		attach()
		const loss = Promise.withResolvers<void>()
		lossShows = loss.promise
		lostAnswers = 1
		const sending = store().sendMessage('Use this')
		questions = [listed('m1', 'Use this')]
		if (!agentWrote) await readChat()
		loss.resolve()
		expect(await sending).toBe(false)
		store().setDraftMessage(SessionId('session-1'), 'Use this')
		if (agentWrote) questions = [...questions, { type: 'agent_message', messageId: ChatMessageId('m2'), content: 'Done.', format: 'text', timestamp: 2 }]
		await readChat()
		expect(draft()).toBe('Use this')
		expect(store().pendingAttachments.size).toBe(1)
	})

	it('leaves the field together with another one that failed', async () => {
		lostAnswers = 2
		await store().sendMessage('First')
		await store().sendMessage('Second')
		store().setDraftMessage(SessionId('session-1'), 'Second\nFirst\nAnd ')
		questions = [listed('m1', 'First'), listed('m2', 'Second')]
		await readChat()
		expect(draft()).toBe('And ')
	})

	it('leaves the field whole when its text starts with that of another one', async () => {
		lostAnswers = 2
		await store().sendMessage('First')
		await store().sendMessage('First\nSecond')
		store().setDraftMessage(SessionId('session-1'), 'First\nSecond\nAnd ')
		questions = [listed('m1', 'First'), listed('m2', 'First\nSecond')]
		await readChat()
		expect(draft()).toBe('And ')
	})

	it('leaves the field also when one sent later was confirmed', async () => {
		lostAnswers = 1
		await store().sendMessage('First')
		store().setDraftMessage(SessionId('session-1'), 'First')
		questions = [listed('m1', 'First'), listed('m2', 'Second')]
		await store().sendMessage('Second')
		await flush()
		expect(draft()).toBeUndefined()
	})

	it('leaves the field also when the agent wrote first', async () => {
		lostAnswers = 1
		await store().sendMessage('Make it blue')
		store().setDraftMessage(SessionId('session-1'), 'Make it blue')
		const reply: ChatMessage = { type: 'agent_message', messageId: ChatMessageId('m2'), content: 'Done.', format: 'text', timestamp: 2 }
		questions = [listed('m1', 'Make it blue'), reply]
		store().handleServerMessage('agentMessage', { ...reply, sessionId: 'session-1' })
		await flush()
		expect(draft()).toBeUndefined()
	})

	it('stays in the field while the chat does not show it', async () => {
		lostAnswers = 1
		attach()
		await store().sendMessage('Make it blue')
		store().setDraftMessage(SessionId('session-1'), 'Make it blue')
		questions = [listed('m0', 'Make it green')]
		await readChat()
		expect(draft()).toBe('Make it blue')
		expect(store().pendingAttachments.size).toBe(1)
	})

	it('shows in the chat when a read asked before it was sent brought only what the agent wrote', async () => {
		const reply: ChatMessage = { type: 'agent_message', messageId: ChatMessageId('m0'), content: 'Shall I?', format: 'text', timestamp: 0 }
		questions = [reply]
		lostAnswers = 1
		store().handleServerMessage('initProgress', { step: 'ready' })
		const sending = store().sendMessage('Yes')
		questions = [reply, listed('m1', 'Yes')]
		await sending
		store().setDraftMessage(SessionId('session-1'), 'Yes')
		await flush()
		expect(store().messages).toEqual(questions)
		expect(draft()).toBeUndefined()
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

	it('is refused when both attempts got no answer, once the chat is read again', async () => {
		lostAnswers = 2
		await store().answerQuestion('q1', 'Blue')
		await store().answerQuestion('q1', 'Green')
		store().handleServerMessage('initProgress', { step: 'ready' })
		await flush()
		expect(shownAnswers()).toEqual(['Blue', undefined])
		expect(store().questionSubmitStatus.get('q1')).toBe('conflict')
	})

	it('takes away the files that went with the first one when it is refused', async () => {
		useSessionStore.setState({ pendingAttachments: new Map([['upload-1', { uploadId: 'upload-1', filename: 'logo.png', status: 'ready' }]]) })
		lostAnswers = 1
		await store().answerQuestion('q1', 'Blue')
		await store().answerQuestion('q1', 'Green')
		await flush()
		expect(store().pendingAttachments.size).toBe(0)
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
