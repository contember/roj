import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, spyOn } from 'bun:test'
import { SessionId } from '@roj-ai/shared'
import { JSDOM } from 'jsdom'
import type { ReactNode } from 'react'

import { useSessionStore } from '../../stores/session-store.js'

const dom = new JSDOM('<!doctype html><html><body></body></html>')
const globals = { window: dom.window, document: dom.window.document, navigator: dom.window.navigator, IS_REACT_ACT_ENVIRONMENT: true }
const previousGlobals = new Map(Object.keys(globals).map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]))
const initialState = useSessionStore.getState()

let act: typeof import('react').act
let createRoot: typeof import('react-dom/client').createRoot
let MessageInput: typeof import('./MessageInput.js').MessageInput

/** The sends the server got, oldest first; the test answers each. */
let sends: Array<{ content: string; accept: () => void; lose: () => void }>
let render: (field: ReactNode) => Promise<void>
let cleanup = () => {}

beforeAll(async () => {
	for (const [name, value] of Object.entries(globals)) Object.defineProperty(globalThis, name, { value, configurable: true, writable: true })
	// The DOM globals must exist before react-dom loads.
	;[{ act }, { createRoot }, { MessageInput }] = await Promise.all([import('react'), import('react-dom/client'), import('./MessageInput.js')])
})

afterAll(() => {
	for (const [name, descriptor] of previousGlobals) {
		if (descriptor) Object.defineProperty(globalThis, name, descriptor)
		else Reflect.deleteProperty(globalThis, name)
	}
	dom.window.close()
})

beforeEach(async () => {
	sends = []
	const log = spyOn(console, 'error').mockImplementation(() => {})
	const fetchSpy = spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
		const content = /"content":"([^"]*)"/.exec(typeof init?.body === 'string' ? init.body : '')?.[1] ?? ''
		const answer = Promise.withResolvers<Response>()
		sends.push({
			content,
			accept: () => answer.resolve(Response.json({ ok: true, value: { messageId: `m${sends.length}` } })),
			lose: () => answer.reject(new Error('Network lost')),
		})
		return answer.promise
	})
	useSessionStore.setState({ sessionId: SessionId('session-1'), entryAgentId: 'agent-1', status: 'active' })
	const container = document.createElement('div')
	document.body.appendChild(container)
	const root = createRoot(container)
	cleanup = () => {
		act(() => root.unmount())
		container.remove()
		fetchSpy.mockRestore()
		log.mockRestore()
		useSessionStore.setState(initialState, true)
	}
	render = (field) => act(async () => root.render(field))
	await render(<MessageInput />)
})

afterEach(() => cleanup())

function field(): HTMLTextAreaElement {
	const textarea = document.querySelector('textarea')
	if (!textarea) throw new Error('No message field')
	return textarea
}

const settle = () => act(async () => new Promise<void>((resolve) => setImmediate(resolve)))

async function type(text: string): Promise<void> {
	await act(async () => {
		// React listens to the native setter, not to its own.
		Object.getOwnPropertyDescriptor(dom.window.HTMLTextAreaElement.prototype, 'value')?.set?.call(field(), text)
		field().dispatchEvent(new dom.window.Event('input', { bubbles: true }))
	})
	expect(field().value).toBe(text)
}

async function pressEnter(): Promise<void> {
	await act(async () => {
		field().dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
	})
	await settle()
}

async function answer(send: () => void): Promise<void> {
	send()
	await settle()
}

const shown = () => useSessionStore.getState().messages.map((m) => (m.type === 'ask_user' ? m.question : m.content))

describe('the text of a message', () => {
	it('leaves the field when it is sent', async () => {
		await type('Make it blue')
		await pressEnter()
		expect(field().value).toBe('')
		await answer(sends[0].accept)
		expect(field().value).toBe('')
		expect(shown()).toEqual(['Make it blue'])
	})

	it('comes back when the sending fails', async () => {
		await type('Make it blue')
		await pressEnter()
		await answer(sends[0].lose)
		expect(field().value).toBe('Make it blue')
		expect(shown()).toEqual([])
	})

	it('comes back before what was typed while it was being sent', async () => {
		await type('Make it blue')
		await pressEnter()
		await type('And bigger')
		await answer(sends[0].lose)
		expect(field().value).toBe('Make it blue\nAnd bigger')
	})

	it('leaves alone what was typed while it was being sent', async () => {
		await type('Make it blue')
		await pressEnter()
		await type('And bigger')
		await answer(sends[0].accept)
		expect(field().value).toBe('And bigger')
	})

	it('stays when the chat is not loaded yet', async () => {
		await act(async () => useSessionStore.setState({ entryAgentId: null, status: 'loading' }))
		await type('Make it blue')
		await pressEnter()
		expect(field().value).toBe('Make it blue')
		expect(sends).toEqual([])

		await act(async () => useSessionStore.setState({ entryAgentId: 'agent-1', status: 'active' }))
		await pressEnter()
		expect(sends.map((send) => send.content)).toEqual(['Make it blue'])
	})

	it('stays when a question waits for an answer', async () => {
		await act(async () =>
			useSessionStore.setState({ pendingQuestions: [{ questionId: 'q1', question: 'Which colour?', inputType: { type: 'text' }, timestamp: 1 }] })
		)
		await type('Make it blue')
		await pressEnter()
		expect(field().value).toBe('Make it blue')
		expect(sends).toEqual([])
	})

	it('comes back only in the session it was written for', async () => {
		await type('For the first')
		await pressEnter()
		await act(async () => useSessionStore.setState({ sessionId: SessionId('session-2') }))
		await type('For the second')
		await answer(sends[0].lose)
		expect(field().value).toBe('For the second')

		await act(async () => useSessionStore.setState({ sessionId: SessionId('session-1') }))
		expect(field().value).toBe('For the first')
	})
})

describe('the text in a host that hides the field or opens another session', () => {
	const question = { questionId: 'q1', question: 'Which colour?', inputType: { type: 'text' as const }, timestamp: 1 }

	/** Shows the field as the demo does: not while a question waits or the chat connects. */
	function Host() {
		const hidden = useSessionStore((s) => s.pendingQuestions.length > 0 || s.initStatus !== 'ready')
		return hidden ? null : <MessageInput />
	}
	const renderHost = async () => {
		await set({ initStatus: 'ready' })
		await render(<Host />)
	}
	const set = (state: Partial<ReturnType<typeof useSessionStore.getState>>) => act(async () => useSessionStore.setState(state))

	it('brings back a failed one after a question that replaced the field', async () => {
		await renderHost()
		await type('Make it blue')
		await pressEnter()
		await set({ pendingQuestions: [question] })
		await answer(sends[0].lose)
		await set({ pendingQuestions: [] })
		expect(field().value).toBe('Make it blue')
	})

	it('keeps what was typed during the sending when a question replaced the field', async () => {
		await renderHost()
		await type('Make it blue')
		await pressEnter()
		await type('And bigger')
		await answer(sends[0].accept)
		await set({ pendingQuestions: [question] })
		await set({ pendingQuestions: [] })
		expect(field().value).toBe('And bigger')
	})

	it('keeps a failed one for its session when the field was hidden during the switch', async () => {
		await renderHost()
		await type('For the first')
		await pressEnter()
		await set({ sessionId: SessionId('session-2'), initStatus: 'connecting' })
		await set({ initStatus: 'ready' })
		await answer(sends[0].lose)
		await set({ sessionId: SessionId('session-1') })
		expect(field().value).toBe('For the first')
	})

	it('stays in the session it was typed in', async () => {
		await type('For the first')
		await pressEnter()
		await type('Also for the first')
		await set({ sessionId: SessionId('session-2') })
		expect(field().value).toBe('')
	})

	it('does not join the texts of two sessions', async () => {
		await type('For the first')
		await pressEnter()
		await set({ sessionId: SessionId('session-2') })
		await type('For the second')
		await answer(sends[0].lose)
		await set({ sessionId: SessionId('session-1') })
		expect(field().value).toBe('For the first')
	})
})

it('gives what was typed before a session was open to the one that opens', async () => {
	await act(async () => useSessionStore.setState({ sessionId: null }))
	await type('Hello')
	await act(async () => {
		void useSessionStore.getState().loadSession(SessionId('session-1'), 'project-1')
	})
	expect(field().value).toBe('Hello')
	await act(async () => useSessionStore.getState().clearSession())
	expect(field().value).toBe('')
})

it('tells the caller of sendMessage whether the server took the message', async () => {
	const { sendMessage } = useSessionStore.getState()
	const accepted = sendMessage('Hello')
	const lost = sendMessage('Hello?')
	await answer(sends[0].accept)
	await answer(sends[1].lose)
	expect(await accepted).toBe(true)
	expect(await lost).toBe(false)

	await act(async () => useSessionStore.setState({ entryAgentId: null }))
	expect(await sendMessage('Hello')).toBe(false)
})
