import { afterAll, afterEach, beforeAll, beforeEach, expect, it, jest, spyOn } from 'bun:test'
import { type ChatMessage, ChatMessageId } from '@roj-ai/shared'
import { JSDOM } from 'jsdom'
import type { ReactNode } from 'react'

import { useConnectionStore } from './stores/connection-store.js'
import { useSessionMessageHandler } from './stores/session-store.js'
import { type ChatState, useChat } from './useChat.js'

/** A socket the test opens and drops; the connection store and its transport are the real ones. */
class FakeWebSocket {
	static readonly CONNECTING = 0
	static readonly OPEN = 1
	static readonly CLOSING = 2
	static readonly CLOSED = 3
	static opened: FakeWebSocket[] = []

	readyState = FakeWebSocket.CONNECTING
	onopen: (() => void) | null = null
	onclose: ((event: { code: number; reason: string }) => void) | null = null
	onerror: (() => void) | null = null
	onmessage: ((event: { data: string }) => void) | null = null

	constructor(readonly url: string) {
		FakeWebSocket.opened.push(this)
	}

	send(): void {}

	accept(): void {
		this.readyState = FakeWebSocket.OPEN
		this.onopen?.()
	}

	close(code = 1000, reason = ''): void {
		if (this.readyState === FakeWebSocket.CLOSED) return
		this.readyState = FakeWebSocket.CLOSED
		this.onclose?.({ code, reason })
	}

	receive(type: string, payload: unknown): void {
		this.onmessage?.({ data: JSON.stringify({ type, payload, ts: 1 }) })
	}
}

const dom = new JSDOM('<!doctype html><html><body></body></html>')
const globals = {
	window: dom.window,
	document: dom.window.document,
	navigator: dom.window.navigator,
	WebSocket: FakeWebSocket,
	IS_REACT_ACT_ENVIRONMENT: true,
}
const previousGlobals = new Map(Object.keys(globals).map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]))

let act: typeof import('react').act
let createRoot: typeof import('react-dom/client').createRoot
let cleanup = () => {}

beforeAll(async () => {
	for (const [name, value] of Object.entries(globals)) Object.defineProperty(globalThis, name, { value, configurable: true, writable: true })
	// The DOM globals must exist before react-dom loads.
	;[{ act }, { createRoot }] = await Promise.all([import('react'), import('react-dom/client')])
})

afterEach(() => cleanup())

afterAll(() => {
	for (const [name, descriptor] of previousGlobals) {
		if (descriptor) Object.defineProperty(globalThis, name, descriptor)
		else Reflect.deleteProperty(globalThis, name)
	}
	dom.window.close()
})

const sessionId = 'session-1'
const said: ChatMessage = { type: 'user_message', messageId: ChatMessageId('m1'), content: 'Hello', timestamp: 1 }
const reply: ChatMessage = { type: 'agent_message', messageId: ChatMessageId('m2'), content: 'Hi', format: 'text', timestamp: 2 }
const question: ChatMessage = { type: 'ask_user', questionId: ChatMessageId('m3'), question: 'Which colour?', inputType: { type: 'text' }, answered: false, timestamp: 3 }
const lateReply: ChatMessage = { type: 'agent_message', messageId: ChatMessageId('m4'), content: 'Take your time', format: 'text', timestamp: 4 }

let history: ChatMessage[]
let sessionStatus: 'active' | 'closed'
let calls: string[]
/** How many of the next reads of the messages fail. */
let failingReads: number
/** What a read of the messages waits for. The server lists them before. */
let readAnswered: Promise<void>
let chat: ChatState | undefined

function answerTo(method: string): unknown {
	switch (method) {
		case 'sessions.get':
			return { status: sessionStatus, presetId: 'preset', entryAgentId: 'agent-1', agentCount: 1 }
		case 'user-chat.getMessages':
			return { messages: [...history] }
		case 'uploads.listPending':
			return { uploads: [] }
		default:
			return undefined
	}
}

beforeEach(() => {
	history = [said]
	sessionStatus = 'active'
	calls = []
	failingReads = 0
	readAnswered = Promise.resolve()
	FakeWebSocket.opened = []
	jest.useFakeTimers()
	const initialConnection = useConnectionStore.getState()
	const fetchSpy = spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
		const method = /"method":"([^"]+)"/.exec(typeof init?.body === 'string' ? init.body : '')?.[1] ?? ''
		calls.push(method)
		const value = answerTo(method)
		if (method === 'user-chat.getMessages') {
			await readAnswered
			if (failingReads > 0) {
				failingReads--
				throw new Error('Network lost')
			}
		}
		return Response.json(value === undefined ? { ok: false, error: { type: 'not_found', message: 'not mocked' } } : { ok: true, value })
	})
	cleanup = () => {
		fetchSpy.mockRestore()
		jest.useRealTimers()
		useConnectionStore.setState(initialConnection, true)
	}
})

const settle = () =>
	act(async () => {
		for (let i = 0; i < 5; i++) await new Promise<void>((resolve) => setImmediate(resolve))
	})

async function open(children: ReactNode): Promise<void> {
	const root = createRoot(document.createElement('div'))
	const restore = cleanup
	cleanup = () => {
		act(() => root.unmount())
		restore()
	}
	await act(async () => root.render(children))
	await act(async () => FakeWebSocket.opened.at(-1)?.accept())
	await settle()
	expect(chat?.connectionStatus).toBe('connected')
	expect(chat?.messages).toEqual(sessionStatus === 'closed' ? [] : [said])
	calls = []
}

/** The connection drops, `meanwhile` happens on the server, and the transport opens another one by itself. */
async function dropAndReturn(meanwhile: () => void): Promise<FakeWebSocket> {
	const dropped = FakeWebSocket.opened.length
	await act(async () => FakeWebSocket.opened.at(-1)?.close(1006, 'connection lost'))
	expect(chat?.connectionStatus).toBe('reconnecting')
	meanwhile()
	await act(async () => {
		jest.advanceTimersByTime(2000)
	})
	expect(FakeWebSocket.opened).toHaveLength(dropped + 1)
	const returned = FakeWebSocket.opened[dropped]
	await act(async () => returned.accept())
	return returned
}

function Chat() {
	chat = useChat({ platformUrl: 'https://example.com', instanceId: 'instance-1', sessionId, token: 'token' })
	return null
}

function SecondView() {
	useChat({ platformUrl: 'https://example.com', instanceId: 'instance-1', sessionId, token: 'token', autoConnect: false })
	return null
}

function StoreHandler() {
	useSessionMessageHandler()
	return null
}

const missedReads = () => calls.filter((method) => method === 'user-chat.getMessages')

it('shows a message and a question that came while the connection was down, once and in order', async () => {
	await open(<Chat />)
	const read = Promise.withResolvers<void>()
	readAnswered = read.promise
	const socket = await dropAndReturn(() => {
		history = [said, reply, question]
	})
	// What the server sends right after the reconnect may name the same messages, and bring a new one.
	await act(async () => {
		socket.receive('agentMessage', { sessionId, messageId: 'm2', content: 'Hi', format: 'text', timestamp: 2 })
		socket.receive('agentMessage', { sessionId, messageId: 'm4', content: 'Take your time', format: 'text', timestamp: 4 })
	})
	expect(chat?.messages).toEqual([said, reply, lateReply])
	read.resolve()
	await settle()

	expect(chat?.messages).toEqual([said, reply, question, lateReply])
	expect(chat?.pendingQuestions.map((q) => q.questionId)).toEqual(['m3'])
})

it.each([
	['the message handler hook', <StoreHandler key="handler" />],
	['a second useChat', <SecondView key="second" />],
])('catches up once after each loss in an application that also uses %s', async (_other, other) => {
	await open([<Chat key="chat" />, other])
	await dropAndReturn(() => {
		history = [said, reply]
	})
	await settle()
	expect(chat?.messages).toEqual([said, reply])
	expect(missedReads()).toHaveLength(1)

	await dropAndReturn(() => {
		history = [said, reply, question]
	})
	await settle()
	expect(chat?.messages).toEqual([said, reply, question])
	expect(missedReads()).toHaveLength(2)
})

it('still catches up when the other user of the store has left', async () => {
	await open([<Chat key="chat" />])
	const other = createRoot(document.createElement('div'))
	await act(async () => other.render(<StoreHandler />))
	await act(async () => other.unmount())
	await dropAndReturn(() => {
		history = [said, reply]
	})
	await settle()
	expect(chat?.messages).toEqual([said, reply])
	expect(missedReads()).toHaveLength(1)
})

it('reads the messages again when the first read after the reconnect fails', async () => {
	await open(<Chat />)
	failingReads = 2
	await dropAndReturn(() => {
		history = [said, question]
	})
	for (let attempt = 1; attempt <= 3; attempt++) {
		await settle()
		await act(async () => {
			jest.advanceTimersByTime(2000)
		})
	}
	await settle()
	expect(chat?.messages).toEqual([said, question])
	expect(missedReads()).toHaveLength(3)
})

it('leaves a closed session as it was loaded', async () => {
	sessionStatus = 'closed'
	await open(<Chat />)
	await dropAndReturn(() => {
		history = [said, question]
	})
	await settle()
	expect(chat?.messages).toEqual([])
	expect(chat?.pendingQuestions).toEqual([])
})
