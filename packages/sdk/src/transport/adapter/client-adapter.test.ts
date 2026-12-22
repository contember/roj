import { expect, it } from 'bun:test'
import type { ICloseEvent, IWebSocket } from '@roj-ai/transport'
import { WebSocketReadyState } from '@roj-ai/transport'
import { ClientAdapter } from './client-adapter.js'
import { ConnectionConfirmation } from './connection-confirmation.js'

class PendingWebSocket implements IWebSocket {
	readyState = WebSocketReadyState.CONNECTING
	onopen: (() => void) | null = null
	onclose: ((event: ICloseEvent) => void) | null = null
	onerror: ((error: Error) => void) | null = null
	onmessage: ((data: string) => void) | null = null
	send(): void {}
	close(): void {}
}

/** An adapter whose first attempt is still waiting for the host, with the id of that attempt. */
function startAdapter() {
	const connectionConfirmation = new ConnectionConfirmation()
	const socket = new PendingWebSocket()
	let id = ''
	const adapter = new ClientAdapter({
		url: 'ws://host',
		wsFactory: {
			create: () => {
				id = connectionConfirmation.issue()
				return socket
			},
		},
		// No second attempt within the test, so no new id replaces the first.
		reconnect: { baseDelayMs: 60_000, maxDelayMs: 60_000, maxAttempts: Infinity, jitterFactor: 0 },
		connectionConfirmation,
	})
	const started = adapter.start().catch(() => {})
	return { adapter, started, socket, confirm: () => connectionConfirmation.confirm(id) }
}

it('confirms the id of an attempt while the host decides', async () => {
	const { adapter, started, confirm } = startAdapter()

	expect(confirm()).toBe(true)
	await adapter.stop()
	await started
})

it('drops the id of a refused attempt before the next one', async () => {
	const { adapter, started, socket, confirm } = startAdapter()
	socket.onclose?.({ code: 1006, reason: '' })

	expect(confirm()).toBe(false)
	await adapter.stop()
	await started
})

it('drops the id when the adapter stops', async () => {
	const { adapter, started, confirm } = startAdapter()
	await adapter.stop()
	await started

	expect(confirm()).toBe(false)
})
