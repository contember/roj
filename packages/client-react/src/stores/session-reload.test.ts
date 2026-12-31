import { afterEach, beforeEach, describe, expect, it, jest, spyOn } from 'bun:test'
import { type ChatMessage, ChatMessageId, SessionId } from '@roj-ai/shared'
import { useConnectionStore } from './connection-store.js'
import { needsReload, subscribeToReconnectResync, useSessionStore } from './session-store.js'

const sessionId = SessionId('session-1')
const store = () => useSessionStore.getState()
const flush = () => new Promise<void>((resolve) => setImmediate(resolve))

const ask = (questionId: string, answer?: string): ChatMessage => ({
	type: 'ask_user',
	questionId: ChatMessageId(questionId),
	question: `Question ${questionId}?`,
	inputType: { type: 'text' },
	timestamp: 1,
	...(answer === undefined ? { answered: false } : { answered: true, answer }),
})
const said = (messageId: string, content: string): ChatMessage => ({ type: 'user_message', messageId: ChatMessageId(messageId), content, timestamp: 1 })

/** What the server has, and which of its methods hold their answer back until the test releases it. */
let history: ChatMessage[]
let held: Map<string, PromiseWithResolvers<void>>
/** Methods whose held requests wait on their way to the server, not on the way back. */
let heldOnTheWay: Set<string>
/** The revision the server sends with its messages; an older server sends none. */
let revision: number | undefined
let signals: Map<string, AbortSignal | undefined>
/** The latest `user-chat.sendMessage` request. */
let sentBody = ''
/** Whether a held request ends when it is aborted, as in a browser. Otherwise its answer still comes. */
let endsOnAbort: boolean
let connect: () => Promise<void>
let restore: () => void

function hold(method: string): () => void {
	const answer = Promise.withResolvers<void>()
	held.set(method, answer)
	return () => {
		held.delete(method)
		answer.resolve()
	}
}

function answerTo(body: string): unknown {
	if (body.includes('"sessions.get"')) return { status: 'active', presetId: 'preset', entryAgentId: 'agent-1', agentCount: 1 }
	if (body.includes('"user-chat.getMessages"')) return { messages: [...history], ...(revision !== undefined && { revision }) }
	if (body.includes('"uploads.listPending"')) return { uploads: [] }
	if (body.includes('"user-chat.sendMessage"')) return { messageId: 'm9' }
	if (body.includes('"user-chat.answerQuestion"')) return {}
	if (body.includes('"sessionState.update"')) return { state: { step: 'review' } }
	return null
}

beforeEach(async () => {
	history = []
	held = new Map()
	heldOnTheWay = new Set()
	revision = undefined
	signals = new Map()
	endsOnAbort = false
	connect = async () => {}
	const initialConnection = useConnectionStore.getState()
	const connectSpy = spyOn(initialConnection, 'connect').mockImplementation(() => connect())
	const fetchSpy = spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
		const body = typeof init?.body === 'string' ? init.body : ''
		const method = /"method":"([^"]+)"/.exec(body)?.[1] ?? ''
		signals.set(method, init?.signal ?? undefined)
		if (method === 'user-chat.sendMessage') sentBody = body
		// The answer is what the server had when it was asked.
		if (heldOnTheWay.has(method)) await held.get(method)?.promise
		const value = answerTo(body)
		const aborted = Promise.withResolvers<never>()
		if (endsOnAbort) init?.signal?.addEventListener('abort', () => aborted.reject(init.signal?.reason))
		await Promise.race([held.get(method)?.promise, aborted.promise])
		if (value === null) return Response.json({ ok: false, error: { type: 'not_found', message: 'not mocked' } })
		return Response.json(body.includes('"batch"') ? { results: body.match(/"method"/g)?.map(() => ({ ok: true, value })) } : { ok: true, value })
	})
	restore = () => {
		fetchSpy.mockRestore()
		connectSpy.mockRestore()
		// The whole state: every change of it copied the stub of `connect`.
		useConnectionStore.setState(initialConnection, true)
	}
})

afterEach(() => {
	jest.useRealTimers()
	store().clearSession()
	restore()
})

/** Reloads the session; `meanwhile` runs when the server has listed the messages and the load waits for the uploads. */
async function reloadWhile(meanwhile: () => Promise<unknown>): Promise<void> {
	const release = hold('uploads.listPending')
	const load = store().loadSession(sessionId, 'project-1')
	await flush()
	expect(signals.has('uploads.listPending')).toBe(true)
	await meanwhile()
	release()
	await load
	expect(store().status).toBe('active')
}

describe('what the user sends while the session reloads', () => {
	beforeEach(async () => {
		history = [said('m1', 'Hello')]
		await store().loadSession(sessionId, 'project-1')
		signals.clear()
	})

	it('keeps a message the server accepted', async () => {
		await reloadWhile(() => store().sendMessage('Make it blue'))
		expect(store().messages).toMatchObject([{ content: 'Hello' }, { content: 'Make it blue' }])

		history = [said('m1', 'Hello'), said('m9', 'Make it blue')]
		await store().loadSession(sessionId, 'project-1')
		expect(store().messages).toEqual(history)
	})

	it('keeps a message still on its way, and shows it once when the reload already lists it', async () => {
		const releaseSend = hold('user-chat.sendMessage')
		const sending = store().sendMessage('Make it blue')
		await flush()
		await reloadWhile(async () => {})
		expect(store().messages).toMatchObject([{ content: 'Hello' }, { content: 'Make it blue' }])

		history = [said('m1', 'Hello'), said('m9', 'Make it blue')]
		await store().loadSession(sessionId, 'project-1')
		releaseSend()
		await sending
		expect(store().messages).toEqual(history)
	})

	it('drops a message the server refused', async () => {
		const log = spyOn(console, 'error').mockImplementation(() => {})
		await reloadWhile(async () => {
			hold('user-chat.sendMessage')
			const sending = store().sendMessage('Make it blue')
			held.get('user-chat.sendMessage')?.reject(new Error('Refused'))
			await sending
		})
		log.mockRestore()
		expect(store().messages).toEqual(history)
	})
})

describe('what the agent sends while the chat is read', () => {
	const reply = (messageId: string, content: string): ChatMessage => ({ type: 'agent_message', messageId: ChatMessageId(messageId), content, format: 'text', timestamp: 1 })
	const notifyReply = (messageId: string | undefined, content: string) =>
		store().handleServerMessage('agentMessage', { sessionId, messageId, content, format: 'text', timestamp: 1 })
	const notifyQuestion = (questionId: string) =>
		store().handleServerMessage('askUser', { sessionId, questionId, question: `Question ${questionId}?`, inputType: { type: 'text' }, timestamp: 1 })
	const openQuestions = () => store().pendingQuestions.map((q) => q.questionId)

	beforeEach(async () => {
		history = [said('m1', 'Hello')]
		await store().loadSession(sessionId, 'project-1')
		signals.clear()
	})

	it('keeps a message and a question the list lacks, and the question can be answered', async () => {
		await reloadWhile(async () => {
			notifyReply('m2', 'Hi')
			notifyQuestion('m3')
		})
		expect(store().messages).toEqual([said('m1', 'Hello'), reply('m2', 'Hi'), ask('m3')])
		expect(openQuestions()).toEqual(['m3'])

		await store().answerQuestion('m3', 'Blue')
		expect(store().messages.at(-1)).toMatchObject(ask('m3', 'Blue'))
		expect(openQuestions()).toEqual([])
	})

	it('shows them once when the list has them', async () => {
		const release = hold('sessions.get')
		const load = store().loadSession(sessionId, 'project-1')
		await flush()
		notifyReply('m2', 'Hi')
		notifyQuestion('m3')
		history = [said('m1', 'Hello'), reply('m2', 'Hi'), ask('m3')]
		release()
		await load
		expect(store().messages).toEqual(history)
		expect(openQuestions()).toEqual(['m3'])
	})

	it('shows them once when their notifications come after the read that listed them', async () => {
		history = [said('m1', 'Hello'), reply('m2', 'Hi'), ask('m3'), ask('m4', 'Large')]
		await store().loadSession(sessionId, 'project-1')
		notifyReply('m2', 'Hi')
		notifyQuestion('m3')
		notifyQuestion('m4')
		expect(store().messages).toEqual(history)
		expect(openQuestions()).toEqual(['m3'])
	})

	it('keeps them in the first load of the session', async () => {
		store().clearSession()
		await reloadWhile(async () => {
			notifyReply('m2', 'Hi')
			notifyQuestion('m3')
		})
		expect(store().messages).toEqual([said('m1', 'Hello'), reply('m2', 'Hi'), ask('m3')])
		expect(openQuestions()).toEqual(['m3'])
	})

	it('keeps them while a reconnected session reads its messages again', async () => {
		const unsubscribe = subscribeToReconnectResync()
		const release = hold('user-chat.getMessages')
		useConnectionStore.setState({ status: 'reconnecting' })
		useConnectionStore.setState({ status: 'connected' })
		await flush()
		notifyReply('m2', 'Hi')
		notifyQuestion('m3')
		release()
		await flush()
		await flush()
		unsubscribe()
		expect(store().messages).toEqual([said('m1', 'Hello'), reply('m2', 'Hi'), ask('m3')])
		expect(openQuestions()).toEqual(['m3'])
	})

	it('keeps them through two reads that overlap', async () => {
		const readAgain = async () => {
			const release = hold('user-chat.getMessages')
			store().handleServerMessage('initProgress', { sessionId, step: 'ready' })
			await flush()
			return release
		}
		const releases = [await readAgain(), await readAgain()]
		notifyReply('m2', 'Hi')
		notifyQuestion('m3')
		for (const release of releases) {
			release()
			await flush()
			await flush()
			expect(store().messages).toEqual([said('m1', 'Hello'), reply('m2', 'Hi'), ask('m3')])
			expect(openQuestions()).toEqual(['m3'])
		}
	})

	it('keeps an answer to a question that came during the load', async () => {
		await reloadWhile(async () => {
			notifyQuestion('m3')
			await store().answerQuestion('m3', 'Blue')
		})
		expect(store().messages).toMatchObject([said('m1', 'Hello'), ask('m3', 'Blue')])
		expect(openQuestions()).toEqual([])
	})

	it('keeps the order in which the chat showed them, whenever the send is accepted', async () => {
		const releaseSend = hold('user-chat.sendMessage')
		let sending = Promise.resolve()
		await reloadWhile(async () => {
			notifyReply('m2', 'Hi')
			sending = store().sendMessage('Make it blue')
			await flush()
			notifyReply('m10', 'Done')
		})
		const contents = () => store().messages.map((m) => (m.type === 'ask_user' ? m.question : m.content))
		expect(contents()).toEqual(['Hello', 'Hi', 'Make it blue', 'Done'])

		history = [said('m1', 'Hello'), reply('m2', 'Hi'), said('m9', 'Make it blue'), reply('m10', 'Done')]
		await reloadWhile(async () => {
			notifyReply('m11', 'Anything else?')
			releaseSend()
			await sending
		})
		expect(contents()).toEqual(['Hello', 'Hi', 'Make it blue', 'Done', 'Anything else?'])
	})

	it('shows a message without an ID, as an older server sends it, until the list replaces it', async () => {
		await reloadWhile(async () => {
			notifyReply(undefined, 'Hi')
			notifyReply(undefined, 'Hi')
			expect(store().messages).toHaveLength(3)
			history = [said('m1', 'Hello'), reply('m2', 'Hi'), reply('m3', 'Hi')]
		})
		expect(store().messages).toEqual([said('m1', 'Hello')])

		await store().loadSession(sessionId, 'project-1')
		expect(store().messages).toEqual(history)
	})
})

describe('answers and drafts while the session reloads', () => {
	beforeEach(async () => {
		history = [ask('m2'), ask('m3')]
		await store().loadSession(sessionId, 'project-1')
		signals.clear()
		store().setDraftAnswer('m2', 'Blue')
	})

	it.each([
		['answerQuestion', () => store().answerQuestion('m2', 'Blue')],
		['submitAllAnswers', () => store().submitAllAnswers()],
	])('keeps an answer sent by %s', async (_action, send) => {
		await reloadWhile(send)
		expect(store().messages).toEqual([ask('m2', 'Blue'), ask('m3')])
		expect(store().pendingQuestions.map((q) => q.questionId)).toEqual(['m3'])
	})

	it('keeps an answer that is still on its way when the reload ends', async () => {
		const releaseAnswer = hold('user-chat.answerQuestion')
		let answering = Promise.resolve()
		await reloadWhile(async () => {
			answering = store().answerQuestion('m2', 'Blue')
		})
		expect(store().questionSubmitStatus.get('m2')).toBe('submitting')
		releaseAnswer()
		await answering
		expect(store().messages).toEqual([ask('m2', 'Blue'), ask('m3')])
	})

	it('keeps the drafts of open questions only', async () => {
		store().setDraftAnswer('m3', 'Large')
		history = [ask('m2'), ask('m3', 'Small')]
		await reloadWhile(async () => store().setDraftAnswer('m2', 'Green'))
		expect([...store().draftAnswers]).toEqual([['m2', 'Green']])
	})

	it('does not offer a draft in another session, whose questions can have the same IDs', async () => {
		await store().loadSession(SessionId('session-2'), 'project-1')
		expect(store().pendingQuestions).toHaveLength(2)
		expect(store().draftAnswers.size).toBe(0)
	})

	it('keeps an answer sent while a reconnected session reads its messages again', async () => {
		const unsubscribe = subscribeToReconnectResync()
		const release = hold('user-chat.getMessages')
		useConnectionStore.setState({ status: 'reconnecting' })
		useConnectionStore.setState({ status: 'connected' })
		await store().answerQuestion('m2', 'Blue')
		release()
		await flush()
		await flush()
		unsubscribe()
		expect(store().messages).toEqual([ask('m2', 'Blue'), ask('m3')])
	})
})

describe('a load that gets no answer', () => {
	beforeEach(async () => {
		history = [said('m1', 'Hello')]
		await store().loadSession(sessionId, 'project-1')
		history = [said('m1', 'Hello'), said('m2', 'Late')]
	})

	it.each(['sessions.get', 'user-chat.getMessages', 'uploads.listPending'])('ends with an error when %s hangs, and its late answer writes nothing', async (method) => {
		jest.useFakeTimers()
		const release = hold(method)
		const load = store().loadSession(sessionId, 'project-1')
		await flush()
		jest.advanceTimersByTime(59_000)
		await flush()
		expect(store().status).toBe('loading')
		jest.advanceTimersByTime(1_000)
		await load
		expect(store()).toMatchObject({ status: 'error', error: 'The session took too long to load' })
		expect(signals.get(method)?.aborted).toBe(true)
		expect(needsReload(store(), 'connected')).toBe(true)

		release()
		await flush()
		expect(store()).toMatchObject({ status: 'error', messages: [said('m1', 'Hello')] })
	})

	it('ends with an error when the connection does not open', async () => {
		jest.useFakeTimers()
		signals.clear()
		const opened = Promise.withResolvers<void>()
		connect = () => opened.promise
		const load = store().loadSession(sessionId, 'project-1')
		jest.advanceTimersByTime(60_000)
		await load
		expect(store().status).toBe('error')
		opened.resolve()
		await flush()
		expect(signals.size).toBe(0)
	})

	it('can be cancelled by the application', async () => {
		const release = hold('user-chat.getMessages')
		const loading = new AbortController()
		const load = store().loadSession(sessionId, 'project-1', { signal: loading.signal })
		await flush()
		loading.abort()
		await load
		expect(store()).toMatchObject({ status: 'error', error: 'Loading the session was cancelled' })
		expect(needsReload(store(), 'connected')).toBe(false)
		release()
		await flush()
		expect(store().messages).toEqual([said('m1', 'Hello')])

		await store().loadSession(sessionId, 'project-1')
		expect(store()).toMatchObject({ status: 'active', error: null, messages: history })
	})

	it('writes nothing into a session that was closed meanwhile', async () => {
		const release = hold('user-chat.getMessages')
		const load = store().loadSession(sessionId, 'project-1')
		await flush()
		store().clearSession()
		release()
		await load
		await flush()
		expect(store()).toMatchObject({ status: 'idle', error: null, messages: [] })
	})

	it('leaves the store to a newer load', async () => {
		const release = hold('user-chat.getMessages')
		const old = store().loadSession(sessionId, 'project-1')
		await flush()
		held.delete('user-chat.getMessages')
		history = [said('m1', 'Hello'), said('m2', 'Late'), said('m3', 'Newer')]
		await store().loadSession(sessionId, 'project-1')
		release()
		await old
		await flush()
		expect(store()).toMatchObject({ status: 'active', error: null, messages: history })
	})
})

it.each([
	['the initialization', () => store().handleServerMessage('initProgress', { sessionId, step: 'ready' })],
	['a reconnect', () => {
		useConnectionStore.setState({ status: 'reconnecting' })
		useConnectionStore.setState({ status: 'connected' })
	}],
])('repeats a hanging read of the messages after %s up to three times', async (_when, readAgain) => {
	history = [said('m1', 'Hello')]
	await store().loadSession(sessionId, 'project-1')
	history = [said('m1', 'Hello'), said('m2', 'Late')]
	jest.useFakeTimers()
	endsOnAbort = true
	const unsubscribe = subscribeToReconnectResync()
	hold('user-chat.getMessages')
	readAgain()
	const given = []
	for (let attempt = 1; attempt <= 4; attempt++) {
		await flush()
		given.push(signals.get('user-chat.getMessages'))
		jest.advanceTimersByTime(60_000)
		await flush()
	}
	expect(new Set(given).size).toBe(3)
	expect(given.every((signal) => signal?.aborted)).toBe(true)
	expect(store().messages).toEqual([said('m1', 'Hello')])

	hold('user-chat.getMessages')
	readAgain()
	await flush()
	held.delete('user-chat.getMessages')
	jest.advanceTimersByTime(60_000)
	await flush()
	await flush()
	unsubscribe()
	expect(store().messages).toEqual(history)
})

it.each(['background', 'load'])('keeps a question asked between a background read and the read of a load, when the %s answers first', async (first) => {
	history = [said('m1', 'Hello')]
	const releaseSession = hold('sessions.get')
	const load = store().loadSession(sessionId, 'project-1')
	await flush()
	const releaseBackground = hold('user-chat.getMessages')
	store().handleServerMessage('initProgress', { step: 'ready' })
	await flush()
	expect(signals.has('user-chat.getMessages')).toBe(true)

	history = [said('m1', 'Hello'), ask('m2')]
	const releaseLoad = hold('user-chat.getMessages')
	releaseSession()
	await flush()
	if (first === 'background') releaseBackground()
	releaseLoad()
	await load
	store().setDraftAnswer('m2', 'Blue')
	releaseBackground()
	await flush()

	expect(store().messages).toEqual(history)
	expect(store().draftAnswers.get('m2')).toBe('Blue')
})

it('does not let an older read take away a newer question and its draft', async () => {
	history = [said('m1', 'Hello')]
	await store().loadSession(sessionId, 'project-1')
	const release = hold('user-chat.getMessages')
	store().handleServerMessage('initProgress', { sessionId, step: 'ready' })
	await flush()
	held.delete('user-chat.getMessages')
	history = [said('m1', 'Hello'), ask('m2')]
	const unsubscribe = subscribeToReconnectResync()
	useConnectionStore.setState({ status: 'reconnecting' })
	useConnectionStore.setState({ status: 'connected' })
	await flush()
	await flush()
	store().setDraftAnswer('m2', 'Blue')
	release()
	await flush()
	await flush()
	unsubscribe()
	expect(store().messages).toEqual(history)
	expect([...store().draftAnswers]).toEqual([['m2', 'Blue']])
})

describe('a background read held up on its way, with a missed notification of the question it brings', () => {
	/** A load that asks later gets the older list, and answers after the background read. */
	async function loadOvertakesRead(): Promise<void> {
		history = [said('m1', 'Hello')]
		await store().loadSession(sessionId, 'project-1')
		const releaseSession = hold('sessions.get')
		const releaseUploads = hold('uploads.listPending')
		const load = store().loadSession(sessionId, 'project-1')
		await flush()
		heldOnTheWay.add('user-chat.getMessages')
		const releaseBackground = hold('user-chat.getMessages')
		store().handleServerMessage('initProgress', { sessionId, step: 'ready' })
		await flush()
		held.delete('user-chat.getMessages')
		heldOnTheWay.clear()
		releaseSession()
		await flush()

		history = [said('m1', 'Hello'), ask('m2')]
		if (revision !== undefined) revision++
		releaseBackground()
		await flush()
		await flush()
		expect(store().pendingQuestions).toHaveLength(1)
		store().setDraftAnswer('m2', 'Blue')
		releaseUploads()
		await load
	}

	it('keeps the question and its draft', async () => {
		revision = 1
		await loadOvertakesRead()
		expect(store().messages).toEqual(history)
		expect([...store().draftAnswers]).toEqual([['m2', 'Blue']])
	})

	it('goes by the order of asking when an older server sends no revision', async () => {
		await loadOvertakesRead()
		expect(store().messages).toEqual([said('m1', 'Hello')])
	})

	it('takes the list of a session restored to an earlier point', async () => {
		revision = 5
		history = [said('m1', 'Hello'), ask('m2')]
		await store().loadSession(sessionId, 'project-1')
		revision = 1
		history = [said('m1', 'Hello')]
		await store().loadSession(sessionId, 'project-1')
		expect(store().messages).toEqual(history)
	})
})

// IDs of messages and questions are counted per session, so both sessions here have a question m2.
describe('another session opened without closing the first', () => {
	const other = SessionId('session-2')

	beforeEach(async () => {
		history = [ask('m2')]
		await store().loadSession(sessionId, 'project-1')
		signals.clear()
	})

	it('offers no question of the first while the other loads', async () => {
		const release = hold('sessions.get')
		const load = store().loadSession(other, 'project-1')
		expect(store()).toMatchObject({ sessionId: other, entryAgentId: null, messages: [], pendingQuestions: [] })
		await store().answerQuestion('m2', 'Blue')
		expect(signals.has('user-chat.answerQuestion')).toBe(false)
		release()
		await load
	})

	it.each([
		['answerQuestion', 'accepted', () => store().answerQuestion('m2', 'Blue')],
		['answerQuestion', 'refused', () => store().answerQuestion('m2', 'Blue')],
		['submitAllAnswers', 'accepted', () => store().submitAllAnswers()],
		['submitAllAnswers', 'refused', () => store().submitAllAnswers()],
	])('leaves its question alone when a late %s of the first is %s', async (_action, outcome, send) => {
		const log = spyOn(console, 'error').mockImplementation(() => {})
		store().setDraftAnswer('m2', 'Blue')
		const release = hold('user-chat.answerQuestion')
		const answer = held.get('user-chat.answerQuestion')
		const sending = send()
		await flush()
		await store().loadSession(other, 'project-1')
		store().setDraftAnswer('m2', 'Green')

		if (outcome === 'refused') answer?.reject(new Error('Refused'))
		release()
		await sending
		log.mockRestore()
		expect(store().pendingQuestions).toHaveLength(1)
		expect([...store().draftAnswers]).toEqual([['m2', 'Green']])
		expect(store().questionSubmitStatus.size).toBe(0)
		expect(store().error).toBeNull()
	})

	it('shows a message of the first that is accepted after the user came back to it', async () => {
		history = [said('m1', 'Hello')]
		await store().loadSession(sessionId, 'project-1')
		const release = hold('user-chat.sendMessage')
		const sending = store().sendMessage('Make it blue')
		await flush()
		await Promise.all([store().loadSession(other, 'project-1'), store().loadSession(sessionId, 'project-1')])
		release()
		await sending
		expect(store().messages).toMatchObject([{ content: 'Hello' }, { messageId: 'm9', content: 'Make it blue' }])
	})

	it('is not overwritten by what the first read after its initialization', async () => {
		const release = hold('user-chat.getMessages')
		store().handleServerMessage('initProgress', { sessionId, step: 'ready' })
		await flush()
		held.delete('user-chat.getMessages')
		history = [said('m1', 'In the other')]
		await store().loadSession(other, 'project-1')
		release()
		await flush()
		await flush()
		expect(store().messages).toEqual(history)
	})
})

it('marks answers as failed when their request breaks, and keeps the drafts', async () => {
	const log = spyOn(console, 'error').mockImplementation(() => {})
	history = [ask('m2')]
	await store().loadSession(sessionId, 'project-1')
	store().setDraftAnswer('m2', 'Blue')
	hold('user-chat.answerQuestion')
	const sending = store().submitAllAnswers()
	held.get('user-chat.answerQuestion')?.reject(new Error('Network down'))
	await sending
	log.mockRestore()
	expect(store().questionSubmitStatus.get('m2')).toBe('error')
	expect(store()).toMatchObject({ error: 'Network down' })
	expect([...store().draftAnswers]).toEqual([['m2', 'Blue']])
})

describe('a user message the server tells about', () => {
	const notify = (messageId: string, content: string, deliveryId?: string) =>
		store().handleServerMessage('userMessage', { sessionId, messageId, content, timestamp: 1, ...(deliveryId !== undefined && { deliveryId }) })
	/** The delivery ID the store gave the message it is sending. */
	const deliveryIdOf = (body: string) => /"deliveryId":"([^"]+)"/.exec(body)?.[1]

	beforeEach(async () => {
		history = [said('m1', 'Hello')]
		await store().loadSession(sessionId, 'project-1')
		signals.clear()
	})

	it('shows a message another client or the host sent, once', () => {
		notify('m2', 'From the other tab', 'delivery-of-the-other-tab')
		notify('m2', 'From the other tab', 'delivery-of-the-other-tab')
		expect(store().messages).toEqual([said('m1', 'Hello'), { ...said('m2', 'From the other tab'), deliveryId: 'delivery-of-the-other-tab' }])
	})

	it('keeps it through a running read that lacks it', async () => {
		await reloadWhile(async () => notify('m2', 'From the host'))
		expect(store().messages).toEqual([said('m1', 'Hello'), said('m2', 'From the host')])
	})

	it('shows the own message once, before and after the answer to its sending', async () => {
		const release = hold('user-chat.sendMessage')
		const sending = store().sendMessage('Make it blue')
		await flush()
		const deliveryId = deliveryIdOf(sentBody)
		expect(deliveryId).toBeDefined()

		notify('m9', 'Make it blue', deliveryId)
		expect(store().messages).toMatchObject([{ content: 'Hello' }, { messageId: 'm9', content: 'Make it blue' }])
		release()
		expect(await sending).toBe(true)
		expect(store().messages).toMatchObject([{ content: 'Hello' }, { messageId: 'm9', content: 'Make it blue' }])
	})

	it('shows the own message once when a read lists it before its notification', async () => {
		const release = hold('user-chat.sendMessage')
		const sending = store().sendMessage('Make it blue')
		await flush()
		const deliveryId = deliveryIdOf(sentBody)
		if (deliveryId === undefined) throw new Error('Expected a delivery ID')
		const once = [{ content: 'Hello' }, { messageId: 'm9', content: 'Make it blue' }]

		history.push({ type: 'user_message', messageId: ChatMessageId('m9'), content: 'Make it blue', timestamp: 1, deliveryId })
		await store().loadSession(sessionId, 'project-1')
		expect(store().messages).toMatchObject(once)
		notify('m9', 'Make it blue', deliveryId)
		expect(store().messages).toMatchObject(once)
		release()
		expect(await sending).toBe(true)
		expect(store().messages).toMatchObject(once)
	})

	it('shows the own message once when an older server does not name its delivery', async () => {
		const release = hold('user-chat.sendMessage')
		const sending = store().sendMessage('Make it blue')
		await flush()
		notify('m9', 'Make it blue')
		expect(store().messages).toHaveLength(2)
		release()
		await sending
		expect(store().messages).toMatchObject([{ content: 'Hello' }, { messageId: 'm9', content: 'Make it blue' }])
	})

	it('counts the own message as sent when the answer to its sending is lost', async () => {
		const log = spyOn(console, 'error').mockImplementation(() => {})
		hold('user-chat.sendMessage')
		const sending = store().sendMessage('Make it blue')
		await flush()
		notify('m9', 'Make it blue', deliveryIdOf(sentBody))
		held.get('user-chat.sendMessage')?.reject(new Error('Connection lost'))
		expect(await sending).toBe(true)
		log.mockRestore()
		expect(store().messages).toMatchObject([{ content: 'Hello' }, { messageId: 'm9', content: 'Make it blue' }])
	})
})

describe('the session state', () => {
	const otherSession = SessionId('session-2')

	it('of one session is not shown in another, nor after the chat is closed', async () => {
		await store().loadSession(sessionId, 'project-1')
		store().handleServerMessage('sessionStateChanged', { sessionId, state: { step: 'review' } })
		expect(store().sessionState).toEqual({ step: 'review' })

		await store().loadSession(otherSession, 'project-1')
		expect(store().sessionState).toEqual({})

		store().handleServerMessage('sessionStateChanged', { sessionId: otherSession, state: { step: 'done' } })
		store().clearSession()
		expect(store().sessionState).toEqual({})
	})

	it('takes no late answer to an update of the previous session', async () => {
		await store().loadSession(sessionId, 'project-1')
		const release = hold('sessionState.update')
		const updating = store().updateSessionState({ step: 'review' })
		await flush()
		await store().loadSession(otherSession, 'project-1')
		release()
		await updating
		expect(store().sessionState).toEqual({})
	})
})
