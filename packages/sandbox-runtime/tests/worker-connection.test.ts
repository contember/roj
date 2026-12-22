import { afterEach, describe, expect, it } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CONNECTION_ID_HEADER } from '@roj-ai/sdk/transport/adapter'
import { type ServerHandle, startServer } from '../src/server.js'

const AGENT_TOKEN = 'agent-token'
const SANDBOX_ID = 'sandbox-1'

interface ReceivedConnection {
	url: URL
	authorization: string | null
	connectionId: string | null
	/** What the agent answered while the host was still deciding about the connection. */
	confirmed: unknown
	confirmedAgain: unknown
}

const cleanups: Array<() => Promise<unknown>> = []
const previousSandboxId = process.env.SANDBOX_ID

afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
	if (previousSandboxId === undefined) delete process.env.SANDBOX_ID
	else process.env.SANDBOX_ID = previousSandboxId
})

async function freePort(): Promise<number> {
	const server = createServer()
	await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
	const address = server.address()
	await new Promise(resolve => server.close(resolve))
	if (address === null || typeof address === 'string') throw new Error('No port')
	return address.port
}

function confirm(port: number, connectionId: string | null, token = AGENT_TOKEN): Promise<Response> {
	return fetch(`http://127.0.0.1:${port}/connections/confirm`, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
		body: JSON.stringify({ connectionId }),
	})
}

/** A host that asks the agent about each connection before it accepts it, and refuses the first `refuse` ones. */
function startHost(agentPort: number, refuse: number): { url: string; connections: ReceivedConnection[] } {
	const connections: ReceivedConnection[] = []
	const host = Bun.serve({
		port: 0,
		hostname: '127.0.0.1',
		async fetch(request, server) {
			const connectionId = request.headers.get(CONNECTION_ID_HEADER)
			connections.push({
				url: new URL(request.url),
				authorization: request.headers.get('Authorization'),
				connectionId,
				confirmed: await (await confirm(agentPort, connectionId)).json(),
				confirmedAgain: await (await confirm(agentPort, connectionId)).json(),
			})
			if (connections.length <= refuse) return new Response('Refused', { status: 503 })
			return server.upgrade(request) ? undefined : new Response('Upgrade failed', { status: 400 })
		},
		websocket: { message() {} },
	})
	cleanups.push(() => host.stop(true))
	return { url: `http://127.0.0.1:${host.port}`, connections }
}

async function startAgent(port: number, workerUrl: string | undefined): Promise<ServerHandle> {
	const dataPath = await mkdtemp(join(tmpdir(), 'roj-worker-connection-'))
	cleanups.push(() => rm(dataPath, { recursive: true, force: true }))
	process.env.SANDBOX_ID = SANDBOX_ID
	const agent = await startServer({
		presets: [],
		config: { host: '127.0.0.1', port, dataPath, workerUrl, agentToken: AGENT_TOKEN, openRouterApiKey: 'unused', logLevel: 'error', wsReconnectBaseDelayMs: 1, wsReconnectMaxDelayMs: 1 },
	})
	cleanups.push(() => agent.shutdown())
	return agent
}

describe('connection to the host', () => {
	it('sends the token and the connection id in headers, and confirms the id once', async () => {
		const port = await freePort()
		const host = startHost(port, 0)
		await startAgent(port, host.url)

		expect(host.connections).toHaveLength(1)
		const [connection] = host.connections
		expect(connection?.url.search).toBe(`?sandboxId=${SANDBOX_ID}`)
		expect(connection?.authorization).toBe(`Bearer ${AGENT_TOKEN}`)
		expect(connection?.confirmed).toEqual({ confirmed: true })
		expect(connection?.confirmedAgain).toEqual({ confirmed: false })
	})

	it('opens a refused connection again with a new id', async () => {
		const port = await freePort()
		const host = startHost(port, 2)
		await startAgent(port, host.url)

		expect(host.connections.map(connection => connection.confirmed)).toEqual(Array(3).fill({ confirmed: true }))
		expect(new Set(host.connections.map(connection => connection.connectionId)).size).toBe(3)
	})

	it('confirms nothing without the token or a connection id', async () => {
		const port = await freePort()
		const host = startHost(port, 0)
		await startAgent(port, host.url)

		expect((await confirm(port, 'any', 'other-token')).status).toBe(401)
		expect((await confirm(port, null)).status).toBe(400)
		expect(await (await confirm(port, crypto.randomUUID())).json()).toEqual({ confirmed: false })
	})

	it('has no confirmation route in standalone mode', async () => {
		const port = await freePort()
		await startAgent(port, undefined)

		expect((await confirm(port, 'any')).status).toBe(404)
	})
})
