/**
 * Client Connection
 *
 * WebSocket client with automatic reconnection.
 * Simplified: no handshake - connected immediately when WebSocket opens.
 */

import { Connection } from '../core/connection.js'
import type { ConnectionConfig } from '../core/connection.js'
import type { ProtocolDef } from '../core/protocol.js'
import type { ReconnectOptions } from '../core/types.js'
import { DEFAULT_RECONNECT_OPTIONS } from '../core/types.js'
import type { IWebSocket, IWebSocketFactory } from '../platform/types.js'
import { WebSocketReadyState } from '../platform/types.js'

type ConnectionUrl = string | (() => string)

/**
 * Client connection configuration.
 */
export interface ClientConnectionConfig<TReceive extends ProtocolDef, TSend extends ProtocolDef> extends ConnectionConfig<TReceive, TSend> {
	/**
	 * A function is called for every attempt, so a reconnect can carry a token issued since. When it throws,
	 * `connect()` rejects at once on the first attempt; a later attempt counts as failed and is tried again.
	 */
	url: ConnectionUrl
	wsFactory: IWebSocketFactory
	reconnect?: Partial<ReconnectOptions>
	/** How long one attempt may wait for the server to accept it. Without it, as long as the platform's WebSocket waits. */
	handshakeTimeoutMs?: number
}

/**
 * WebSocket client with automatic reconnection and exponential backoff.
 */
export class ClientConnection<TReceive extends ProtocolDef, TSend extends ProtocolDef> extends Connection<TReceive, TSend> {
	private readonly url: ConnectionUrl
	private readonly wsFactory: IWebSocketFactory

	// Reconnection
	private readonly reconnectOptions: ReconnectOptions | null
	private reconnectAttempts = 0
	private reconnectTimer: ReturnType<typeof setTimeout> | null = null
	private reconnectStopped = false

	private readonly handshakeTimeoutMs: number | undefined
	private handshakeTimer: ReturnType<typeof setTimeout> | null = null

	// Connect promise
	private connectPromise: Promise<void> | null = null
	private connectResolve: (() => void) | null = null
	private connectReject: ((error: Error) => void) | null = null
	private intentionalDisconnect = false

	constructor(config: ClientConnectionConfig<TReceive, TSend>) {
		super(config)
		this.url = config.url
		this.wsFactory = config.wsFactory
		this.handshakeTimeoutMs = config.handshakeTimeoutMs
		this.reconnectOptions = config.reconnect
			? { ...DEFAULT_RECONNECT_OPTIONS, ...config.reconnect }
			: null
	}

	async connect(): Promise<void> {
		if (this.isConnected()) return
		if (this.connectPromise) return this.connectPromise

		this.intentionalDisconnect = false
		this.reconnectStopped = false
		const firstUrl = this.resolveUrl()

		this.connectPromise = new Promise<void>((resolve, reject) => {
			this.connectResolve = resolve
			this.connectReject = reject
			this.doConnect(firstUrl)
		})

		return this.connectPromise
	}

	async disconnect(): Promise<void> {
		this.intentionalDisconnect = true
		this.stopReconnect()
		this.cleanup()

		if (this.ws && this.ws.readyState !== WebSocketReadyState.CLOSED) {
			this.ws.close(1000, 'Client disconnect')
		}

		this.ws = null
		this.setState('disconnected')

		this.rejectConnect(new Error('Disconnected'))
	}

	getReconnectAttempts(): number {
		return this.reconnectAttempts
	}

	hasReconnect(): boolean {
		return this.reconnectOptions !== null
	}

	// Override to resolve connect promise and reset reconnect
	protected override handleOpen(): void {
		this.stopHandshakeTimer()
		const wasReconnecting = this.reconnectAttempts > 0
		super.handleOpen()
		this.reconnectAttempts = 0

		// Flush any messages buffered during disconnect
		this.flushSendBuffer()

		if (this.connectResolve) {
			this.connectResolve()
			this.clearConnectPromise()
		}

		// Emit reconnected event so application can restore subscriptions
		if (wasReconnecting) {
			this.emit('reconnected')
		}
	}

	protected override handleClose(code: number, reason: string): void {
		this.cleanup()

		if (this.intentionalDisconnect) {
			this.setState('disconnected')
			return
		}

		// Don't reject the pending connect() here. With reconnect enabled the initial
		// connect must stay pending across failed attempts and settle only on open
		// (resolve) or give-up (reject) — see handleConnectionLost. Rejecting on the
		// first pre-open close crashed callers that await connect() under an
		// infinite-reconnect policy.
		this.handleConnectionLost(new Error(`Connection closed: ${code} ${reason}`))
	}

	protected override handleConnectionLost(cause?: Error): void {
		this.cleanup()

		if (this.intentionalDisconnect) {
			this.setState('disconnected')
			return
		}

		if (!this.reconnectOptions || this.reconnectStopped) {
			this.setState('disconnected')
			this.rejectConnect(cause ?? new Error('Connection lost'))
			return
		}

		if (this.reconnectAttempts >= this.reconnectOptions.maxAttempts) {
			this.emit('error', new Error('Max reconnection attempts reached'))
			this.setState('disconnected')
			this.rejectConnect(cause ?? new Error('Max reconnection attempts reached'))
			return
		}

		this.setState('reconnecting')
		const delay = this.calculateReconnectDelay()
		this.reconnectAttempts++

		this.emit('reconnecting', { delay, attempt: this.reconnectAttempts, reason: cause?.message })

		this.reconnectTimer = setTimeout(() => {
			this.reconnectTimer = null
			this.setState('connecting')
			this.doConnect()
		}, delay)
	}

	private resolveUrl(): string {
		if (typeof this.url === 'string') return this.url
		const url = this.url()
		// The function is the application's code and may have disconnected.
		if (this.intentionalDisconnect) throw new Error('Disconnected')
		return url
	}

	private doConnect(firstUrl?: string): void {
		this.setState('connecting')

		try {
			const ws = this.wsFactory.create(firstUrl ?? this.resolveUrl())
			this.setupWebSocket(ws)
			ws.onopen = () => this.handleOpen()
			this.startHandshakeTimer(ws)
		} catch (error) {
			this.handleConnectionLost(error instanceof Error ? error : new Error('Connection failed'))
		}
	}

	private startHandshakeTimer(ws: IWebSocket): void {
		this.stopHandshakeTimer()
		if (this.handshakeTimeoutMs === undefined) return
		this.handshakeTimer = setTimeout(() => {
			// Its handlers go first: a late answer must not open or close the next attempt.
			this.cleanup()
			ws.close()
			this.handleConnectionLost(new Error(`The server did not accept the connection in ${this.handshakeTimeoutMs} ms`))
		}, this.handshakeTimeoutMs)
	}

	private stopHandshakeTimer(): void {
		if (this.handshakeTimer === null) return
		clearTimeout(this.handshakeTimer)
		this.handshakeTimer = null
	}

	protected override cleanup(): void {
		this.stopHandshakeTimer()
		super.cleanup()
	}

	private calculateReconnectDelay(): number {
		if (!this.reconnectOptions) return 0
		const { baseDelayMs, maxDelayMs, jitterFactor } = this.reconnectOptions
		const exponential = baseDelayMs * Math.pow(2, this.reconnectAttempts)
		const capped = Math.min(exponential, maxDelayMs)
		const jitter = capped * jitterFactor * Math.random()
		return Math.floor(capped + jitter)
	}

	private stopReconnect(): void {
		this.reconnectStopped = true
		if (this.reconnectTimer) {
			clearTimeout(this.reconnectTimer)
			this.reconnectTimer = null
		}
	}

	private rejectConnect(error: Error): void {
		if (this.connectReject) {
			this.connectReject(error)
			this.clearConnectPromise()
		}
	}

	private clearConnectPromise(): void {
		this.connectPromise = null
		this.connectResolve = null
		this.connectReject = null
	}
}

export function createClientConnection<TReceive extends ProtocolDef, TSend extends ProtocolDef>(
	config: ClientConnectionConfig<TReceive, TSend>,
): ClientConnection<TReceive, TSend> {
	return new ClientConnection(config)
}
