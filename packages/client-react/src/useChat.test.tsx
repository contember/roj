import { afterAll, afterEach, beforeAll, expect, it, jest, spyOn } from 'bun:test'
import { JSDOM } from 'jsdom'

import { useConnectionStore } from './stores/connection-store.js'
import { type ChatTokenSource, useChat } from './useChat.js'

const dom = new JSDOM('<!doctype html><html><body></body></html>')
const globals = { window: dom.window, document: dom.window.document, navigator: dom.window.navigator, IS_REACT_ACT_ENVIRONMENT: true }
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

function Chat({ sessionId }: { sessionId: string }) {
	useChat({ platformUrl: 'https://example.com', instanceId: 'instance-1', sessionId, token: 'token' })
	return null
}

it('uses a token the host passes later, and keeps a refreshed one when only the object is new', async () => {
	jest.useFakeTimers()
	const initialConnection = useConnectionStore.getState()
	const connectSpy = spyOn(initialConnection, 'connect').mockImplementation(async () => {})
	const root = createRoot(document.createElement('div'))
	cleanup = () => {
		act(() => root.unmount())
		connectSpy.mockRestore()
		jest.useRealTimers()
		useConnectionStore.setState(initialConnection, true)
	}
	let current = ''
	function TokenChat({ token }: { token: ChatTokenSource }) {
		current = useChat({ platformUrl: 'https://example.com', instanceId: 'instance-1', sessionId: 'session-1', token }).currentToken
		return null
	}
	const show = (token: ChatTokenSource) => act(async () => root.render(<TokenChat token={token} />))
	const refreshing = (token: string): ChatTokenSource => ({
		initial: { token, expiresAt: new Date(Date.now() + 60_000).toISOString() },
		refresh: async () => ({ token: `${token}-refreshed` }),
	})

	await show('first')
	expect(current).toBe('first')
	await show('second')
	expect(current).toBe('second')

	await show(refreshing('third'))
	expect(current).toBe('third')
	await act(async () => { jest.advanceTimersByTime(31_000) })
	expect(current).toBe('third-refreshed')
	await show(refreshing('third'))
	expect(current).toBe('third-refreshed')
	await show(refreshing('fourth'))
	expect(current).toBe('fourth')
})

it.each([
	['whose loads get no answer', () => {
		useConnectionStore.setState({ status: 'connecting' })
		return new Promise<void>(() => {})
	}],
	['whose connection fails', () => {
		useConnectionStore.setState({ status: 'error' })
		return Promise.reject(new Error('No connection'))
	}],
])('gives a session its own attempts after one %s', async (_case, connect) => {
	jest.useFakeTimers()
	const loads: string[] = []
	const initialConnection = useConnectionStore.getState()
	const connectSpy = spyOn(initialConnection, 'connect').mockImplementation((_projectId, sessionId) => {
		loads.push(String(sessionId))
		return connect()
	})
	const root = createRoot(document.createElement('div'))
	cleanup = () => {
		act(() => root.unmount())
		connectSpy.mockRestore()
		jest.useRealTimers()
		// The whole state: every change of it copied the stub of `connect`.
		useConnectionStore.setState(initialConnection, true)
	}
	const pass = async (ms: number) => {
		for (let passed = 0; passed < ms; passed += 500) {
			await act(async () => {
				jest.advanceTimersByTime(500)
			})
		}
	}

	await act(async () => root.render(<Chat sessionId="session-1" />))
	await pass(5 * 60_000)
	await act(async () => root.render(<Chat sessionId="session-2" />))
	await pass(5 * 60_000)

	expect(loads).toEqual([...Array(4).fill('session-1'), ...Array(4).fill('session-2')])
})
