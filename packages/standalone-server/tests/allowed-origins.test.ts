import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { ModelId } from '@roj-ai/sdk'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startStandaloneServer } from '../src/server.js'

const CONFIGURED = 'https://studio.example.com'
const DESKTOP = 'tauri://localhost'
const ALLOWED = [undefined, 'http://localhost:2487', 'http://127.0.0.1:5173', 'http://[::1]:3000', CONFIGURED, DESKTOP]
const REFUSED = [
	'https://example.org',
	'https://localhost.example.org',
	'http://127.0.0.1.example.org',
	// The configured origin is exact: neither its scheme, its port nor its subdomains follow.
	'http://studio.example.com',
	'https://studio.example.com:8443',
	'https://sub.studio.example.com',
	// Any page can get this one from a sandboxed frame.
	'null',
]

let handle: Awaited<ReturnType<typeof startStandaloneServer>>
let dataPath: string

/** Starts a server on a free port over `dataPath`. */
const start = (dataPath: string, allowedOrigins?: string[]) =>
	startStandaloneServer({
		presets: [{
			id: 'probe',
			name: 'Probe',
			orchestrator: { system: 'Test orchestrator', model: ModelId('mock'), tools: [], agents: [] },
			agents: [],
		}],
		allowedOrigins,
		config: {
			port: 0,
			host: '127.0.0.1',
			dataPath,
			persistence: 'memory',
			logLevel: 'error',
			llmMock: () => ({
				content: 'unused',
				toolCalls: [],
				finishReason: 'stop',
				metrics: { promptTokens: 0, completionTokens: 0, totalTokens: 0, latencyMs: 0, model: 'mock' },
			}),
		},
	})

beforeAll(async () => {
	dataPath = await mkdtemp(join(tmpdir(), 'roj-standalone-origins-'))
	handle = await start(dataPath, [CONFIGURED, DESKTOP])
})

afterAll(async () => {
	await handle?.shutdown()
	await rm(dataPath, { recursive: true, force: true })
})

const headersOf = (origin: string | undefined): Record<string, string> => origin === undefined ? {} : { origin }

const sessionCount = async (): Promise<number> => (await handle.sessionManager.getStats()).sessionCount

/** A request without a preflight. */
const createSession = (origin: string | undefined) =>
	fetch(`http://127.0.0.1:${handle.port}/api/v1/rpc`, {
		method: 'POST',
		headers: { 'content-type': 'text/plain', ...headersOf(origin) },
		body: JSON.stringify({ method: 'sessions.create', input: { instanceId: handle.instance.id, presetId: 'probe' } }),
	})

const connects = (origin: string | undefined): Promise<boolean> =>
	new Promise((resolve) => {
		const socket = new WebSocket(`ws://127.0.0.1:${handle.port}/api/v1/instances/${handle.instance.id}/ws`, { headers: headersOf(origin) })
		socket.onopen = () => {
			socket.close()
			resolve(true)
		}
		socket.onerror = () => resolve(false)
	})

describe('allowed origins', () => {
	it('reads ALLOWED_ORIGINS when the option is not set', async () => {
		const previous = process.env.ALLOWED_ORIGINS
		process.env.ALLOWED_ORIGINS = ' https://a.example.com, https://b.example.com '
		const envPath = await mkdtemp(join(tmpdir(), 'roj-standalone-origins-env-'))
		const configured = await start(envPath)
		try {
			const statusFor = async (origin: string) => (await fetch(`http://127.0.0.1:${configured.port}/health`, { headers: { origin } })).status
			expect(await statusFor('https://a.example.com')).toBe(200)
			expect(await statusFor('https://b.example.com')).toBe(200)
			expect(await statusFor(CONFIGURED)).toBe(403)
		} finally {
			if (previous === undefined) delete process.env.ALLOWED_ORIGINS
			else process.env.ALLOWED_ORIGINS = previous
			await configured.shutdown()
			await rm(envPath, { recursive: true, force: true })
		}
	})

	it.each(['*', 'null', 'studio.example.com', 'https://studio.example.com/', 'https://studio.example.com/app', 'wss://studio.example.com'])(
		'does not start with %s as a configured origin',
		async (origin) => {
			await expect(startStandaloneServer({ presets: [], allowedOrigins: [origin] })).rejects.toThrow(`Invalid allowed origin: ${origin}`)
		},
	)

	it.each(REFUSED)('refuses a request from %s before anything runs', async (origin) => {
		const before = await sessionCount()
		const response = await createSession(origin)
		expect(response.status).toBe(403)
		expect(response.headers.get('access-control-allow-origin')).toBeNull()
		expect(await sessionCount()).toBe(before)

		const preflight = await fetch(`http://127.0.0.1:${handle.port}/api/v1/rpc`, {
			method: 'OPTIONS',
			headers: { origin, 'access-control-request-method': 'POST' },
		})
		expect(preflight.status).toBe(403)
	})

	it.each(REFUSED)('refuses a WebSocket from %s', async (origin) => {
		expect(await connects(origin)).toBe(false)
	})

	it.each(ALLOWED)('serves a request and a WebSocket from %s', async (origin) => {
		const before = await sessionCount()
		const response = await createSession(origin)
		expect(response.status).toBe(200)
		expect(await sessionCount()).toBe(before + 1)
		if (origin !== undefined) {
			expect(response.headers.get('access-control-allow-origin')).toBe(origin)
			expect(response.headers.get('access-control-allow-credentials')).toBe('true')
		}
		expect(await connects(origin)).toBe(true)
	})
})
