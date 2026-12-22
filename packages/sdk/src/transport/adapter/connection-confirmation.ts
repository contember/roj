/**
 * Lets the host check that a WebSocket connection it received was opened by this agent.
 *
 * The agent sends a one-time id with each connection. The host asks the agent's HTTP server
 * whether the agent is opening the connection with that id before it accepts it.
 */

/** Carries the id of a connection in the WebSocket upgrade request. */
export const CONNECTION_ID_HEADER = 'X-Roj-Connection-Id'

export class ConnectionConfirmation {
	private pendingId: string | null = null

	/** The id for a connection the agent is about to open. It replaces the id of the previous one. */
	issue(): string {
		this.pendingId = crypto.randomUUID()
		return this.pendingId
	}

	/** The attempt is over: the connection opened, failed or was closed. */
	clear(): void {
		this.pendingId = null
	}

	/** Whether the agent is opening the connection with this id. True at most once per id. */
	confirm(connectionId: string): boolean {
		if (this.pendingId === null || connectionId !== this.pendingId) return false
		this.pendingId = null
		return true
	}
}
