import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test'
import { SessionId } from '@roj-ai/shared'
import { configureConnectionUrl, useConnectionStore } from './connection-store.js'

const session = SessionId('session-1')
const NativeWebSocket = globalThis.WebSocket

class FakeWebSocket {
	static opened: FakeWebSocket[] = []
	readyState: number = NativeWebSocket.CONNECTING
	onopen: (() => void) | null = null
	onclose: ((event: { code: number; reason: string }) => void) | null = null
	onerror: (() => void) | null = null
	onmessage: ((event: { data: string }) => void) | null = null

	constructor(readonly url: string) {
		FakeWebSocket.opened.push(this)
	}

	send(): void {}

	close(): void {
		this.readyState = NativeWebSocket.CLOSED
	}

	open(): void {
		this.readyState = NativeWebSocket.OPEN
		this.onopen?.()
	}

	drop(): void {
		this.readyState = NativeWebSocket.CLOSED
		this.onclose?.({ code: 1006, reason: 'dropped' })
	}
}

const urls = () => FakeWebSocket.opened.map((socket) => socket.url)

async function socket(index: number): Promise<FakeWebSocket> {
	const deadline = Date.now() + 3_000
	while (Date.now() < deadline) {
		const found = FakeWebSocket.opened[index]
		if (found) return found
		await Bun.sleep(10)
	}
	throw new Error(`Socket ${index} was not opened`)
}

beforeEach(() => {
	FakeWebSocket.opened = []
	Object.defineProperty(globalThis, 'WebSocket', { value: FakeWebSocket, configurable: true, writable: true })
})

afterEach(() => {
	useConnectionStore.getState().disconnect()
	useConnectionStore.setState({ configuredBaseUrl: null, configuredUrlBuilder: null, error: null })
	Object.defineProperty(globalThis, 'WebSocket', { value: NativeWebSocket, configurable: true, writable: true })
})

describe('the URL of a reconnect', () => {
	it('carries the token issued since the connection was opened', async () => {
		let token = 'old'
		configureConnectionUrl((projectId, sessionId) => `ws://mock/${projectId}/${sessionId}?token=${token}`)
		const connecting = useConnectionStore.getState().connect('project-1', session)
		FakeWebSocket.opened[0]?.open()
		await connecting

		token = 'new'
		FakeWebSocket.opened[0]?.drop()
		const second = await socket(1)
		second.open()

		expect(urls()).toEqual(['ws://mock/project-1/session-1?token=old', 'ws://mock/project-1/session-1?token=new'])
		expect(useConnectionStore.getState().status).toBe('connected')
	})

	it('stays the same with a base URL', async () => {
		configureConnectionUrl('https://mock')
		const connecting = useConnectionStore.getState().connect('project-1', session)
		FakeWebSocket.opened[0]?.open()
		await connecting

		FakeWebSocket.opened[0]?.drop()
		await socket(1)

		const url = 'wss://mock/ws/spa?project=project-1&sessionId=session-1'
		expect(urls()).toEqual([url, url])
	})
})

it('fails the first connection at once when its URL cannot be built', async () => {
	const logged = spyOn(console, 'error').mockImplementation(() => {})
	configureConnectionUrl(() => {
		throw new Error('no token')
	})

	try {
		await expect(useConnectionStore.getState().connect('project-1', session)).rejects.toThrow('no token')
	} finally {
		logged.mockRestore()
	}

	expect(FakeWebSocket.opened).toEqual([])
	expect(useConnectionStore.getState()).toMatchObject({ status: 'error', error: 'no token', _connection: null })
})
