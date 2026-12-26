/**
 * Standalone roj server — hosts the SDK agent and exposes a platform-
 * compatible REST + WebSocket surface for a single instance on localhost.
 *
 * URL shape (matches @roj-ai/client/platform):
 *   POST /api/v1/rpc                              — platform RPC (singleton)
 *   POST /api/v1/instances/{id}/rpc               — agent RPC
 *   POST /api/v1/instances/{id}/sessions/{sid}/upload — file upload (session)
 *   WS   /api/v1/instances/{id}/ws                — live events
 *   ANY  /api/v1/instances/{id}/preview/{code}/*  — dev service proxy
 *   POST /api/v1/instances/{id}/exchange          — noop (no auth locally)
 *   GET  /health                                  — health check
 */

import type { Config, LLMMiddleware, LocalResource, Logger, SessionDefaults, SessionId, SessionManager } from '@roj-ai/sdk'
import { bootstrap, createSystemFromServices, loadConfig, validateConfig } from '@roj-ai/sdk'
import { createApp } from '@roj-ai/sdk/transport/http/app'
import { createAgentTransport, ServerAdapter } from '@roj-ai/sdk/transport/adapter'
import { createBunPlatform, createServerLifecycle, runServerStartup, shutdownFromSignal } from '@roj-ai/sdk/bun-platform'
import { createBunWebSocketHandlers } from '@roj-ai/transport/bun'
import { Hono } from 'hono'
import { cors } from 'hono/cors'
import { createFilesUploadRoute } from './files-upload-route.js'
import { GitInstanceFs, sessionWorktreesDir } from './git-instance-fs.js'
import { createInstance, type InstanceState } from './instance.js'
import { LocalRegistry } from './local-registry.js'
import { createPlatformApi } from './platform-api.js'
import { proxyPreview } from './preview-proxy.js'
import { createSessionFileRoute } from './session-file-route.js'
import { generateTokenSecret } from './signed-token.js'

export interface StartStandaloneOptions extends SessionDefaults {
	config?: Partial<Config>
	instanceId?: string
	instanceName?: string
	llmMiddleware?: LLMMiddleware[]
	/**
	 * Local resource registry — files (typically ZIPs) on disk addressable by slug.
	 * Injected into new sessions via `resources.inject` whenever the preset's
	 * `defaultResourceSlugs` (or input.resourceIds) match a slug here.
	 */
	localResources?: LocalResource[]
	/**
	 * Origins whose pages may call this server besides the local ones, each exactly as the
	 * browser sends it (`https://studio.example.com`, `tauri://localhost`).
	 * Default: `ALLOWED_ORIGINS`, comma-separated.
	 */
	allowedOrigins?: readonly string[]
	onShutdown?: () => Promise<void> | void
	onBeforeStart?: (ctx: { config: Config; logger: Logger }) => void | Promise<void>
}

export interface StandaloneHandle {
	config: Config
	logger: Logger
	instance: InstanceState
	/** Resolved listen port (useful when config.port was 0 — OS-assigned). */
	port: number
	/** Underlying session manager. Exposed for tests that need to assert on session state. */
	sessionManager: SessionManager
	shutdown(): Promise<void>
}

/** Evict a session runtime after this long idle. Override with SESSION_IDLE_TIMEOUT_MS. */
const DEFAULT_SESSION_IDLE_TIMEOUT_MS = 600_000

export async function startStandaloneServer(options: StartStandaloneOptions): Promise<StandaloneHandle> {
	const envConfig = loadConfig()
	const config: Config = {
		...envConfig,
		...options.config,
		host: resolveStandaloneHost(options.config?.host, process.env.HOST),
		// Standalone is a long-lived single-instance runtime, so it evicts idle
		// session runtimes by default. SESSION_IDLE_TIMEOUT_MS=0 turns it off.
		sessionIdleTimeoutMs: options.config?.sessionIdleTimeoutMs
			?? envConfig.sessionIdleTimeoutMs
			?? DEFAULT_SESSION_IDLE_TIMEOUT_MS,
	}

	const configuredOrigins = options.allowedOrigins ?? originsFromEnv(process.env.ALLOWED_ORIGINS)
	const errors = [...validateConfig(config), ...validateOrigins(configuredOrigins)]
	if (errors.length > 0) {
		throw new Error(`Configuration errors:\n${errors.map(e => `  - ${e}`).join('\n')}`)
	}

	const llmMiddleware = options.llmMiddleware
	const presets = llmMiddleware?.length
		? options.presets.map(p => ({
			...p,
			llmMiddleware: [...llmMiddleware, ...(p.llmMiddleware ?? [])],
		}))
		: options.presets

	const instance = createInstance({
		id: options.instanceId,
		name: options.instanceName,
		presetIds: presets.map(p => p.id),
	})

	// Forwarded whole: bootstrap folds the SessionDefaults, so nothing is dropped here.
	// Not the configured one: this server makes the workspaces itself, always there.
	const workspacesDir = sessionWorktreesDir(config.dataPath, instance.id)
	const services = bootstrap(config, { ...options, presets, workspacesDir }, createBunPlatform())
	const { logger } = services
	warnIfStandaloneExposed(config.host, logger)

	// Reap service processes left behind by a previous agent, before any session can load
	// and start its own. At boot this agent owns nothing, so every survivor is an orphan.
	await services.pidRegistry.sweepOrphans()

	if (options.onBeforeStart) {
		await options.onBeforeStart({ config, logger })
	}

	const transport = createAgentTransport({ mode: 'standalone', logger })
	const serverAdapter = transport instanceof ServerAdapter ? transport : null

	const system = createSystemFromServices(services, {
		onUserOutput: (message) => transport.broadcast(message),
	})
	const sessionManager = system.sessionManager

	const agentApp = createApp({
		...services,
		sessionRuntime: sessionManager,
	})

	const tokenSecret = generateTokenSecret()
	let publicPort = config.port
	const getPublicBaseUrl = () => `http://${formatPublicHost(config.host)}:${publicPort}`

	const registry = new LocalRegistry(config.dataPath, logger)
	await registry.init()
	if (options.localResources?.length) {
		await registry.bootstrapLocalResources(options.localResources)
	}

	const gitFs = new GitInstanceFs(config.dataPath, logger)
	await gitFs.initInstance(instance.id)

	const platformApp = createPlatformApi({
		instance,
		sessionManager,
		logger,
		presets,
		registry,
		gitFs,
		tokenSecret,
		getPublicBaseUrl,
	})

	const outerApp = new Hono()
	// Reflect the request origin and allow credentials — the SPA uses
	// `credentials: 'include'` on its RPC fetches, which requires a specific
	// origin header (not `*`) plus `Access-Control-Allow-Credentials: true`.
	// Only allowed origins get here: `startBunServer` refuses the rest.
	outerApp.use('*', cors({ origin: (origin) => origin ?? '*', credentials: true }))

	outerApp.get('/health', (c) => c.json({ status: 'ok', timestamp: Date.now() }))

	// Multipart file upload — must be registered BEFORE the /api/v1 RPC mount
	// so it isn't treated as JSON RPC.
	outerApp.post('/api/v1/files/upload', createFilesUploadRoute({ registry }))

	outerApp.route('/api/v1', platformApp)

	// Path-based preview proxy (must come BEFORE the catch-all instance route)
	outerApp.all('/api/v1/instances/:id/preview/*', (c) => {
		const id = c.req.param('id')
		const prefix = `/api/v1/instances/${id}/preview/`
		return proxyPreview(c.req.raw, prefix, sessionManager, logger)
	})

	// Token-authenticated download URL minted by `sessionFiles.createDownloadUrl`.
	// Must come BEFORE the agent catch-all so the token gate runs.
	outerApp.get(
		'/api/v1/instances/:id/sessions/:sid/files/:scope{workspace|session}/*',
		createSessionFileRoute({ tokenSecret, agentApp, logger }),
	)

	// Noop auth-exchange (platform has real cookies; standalone is open)
	outerApp.post('/api/v1/instances/:id/exchange', (c) => c.json({ ok: true }))

	// Instance-scoped agent routes — strip the instance prefix and delegate to createApp
	outerApp.all('/api/v1/instances/:id/*', async (c) => {
		const id = c.req.param('id')
		const prefix = `/api/v1/instances/${id}`
		const url = new URL(c.req.url)
		const innerPath = url.pathname.slice(prefix.length) || '/'
		const innerUrl = `${url.origin}${innerPath}${url.search}`
		return agentApp.fetch(new Request(innerUrl, c.req.raw))
	})

	const isAllowedOrigin = (origin: string) => isLoopbackOrigin(origin) || configuredOrigins.includes(origin)
	const server = startBunServer(config, outerApp, serverAdapter, isAllowedOrigin, logger)
	publicPort = server.port ?? config.port
	let transportStopPromise: Promise<void> | undefined
	let transportStopErrorReported = false
	const stopTransportOnce = async () => {
		transportStopPromise ??= Promise.resolve().then(() => transport.stop())
		try {
			await transportStopPromise
		} catch (error) {
			if (transportStopErrorReported) return
			transportStopErrorReported = true
			throw error
		}
	}

	const lifecycle = createServerLifecycle({
		stopIngress: () => server.stop(true),
		cleanupSteps: [
			...options.onShutdown ? [options.onShutdown] : [],
			() => sessionManager.shutdown(),
			stopTransportOnce,
		],
		runSignalShutdown: shutdown => {
			void shutdownFromSignal(shutdown)
		},
	})

	await runServerStartup(lifecycle, [
		{
			run: async () => {
				await sessionManager.loadAllSessions()
			},
		},
		// A pending connection is canceled before the remaining ordered cleanup.
		{ run: () => transport.start(), cancel: stopTransportOnce },
	])

	logger.info('Standalone server started', {
		host: config.host,
		port: publicPort,
		instanceId: instance.id,
		url: getPublicBaseUrl(),
	})

	return { config, logger, instance, port: publicPort, sessionManager, shutdown: lifecycle.shutdown }
}

export function resolveStandaloneHost(configHost: string | undefined, envHost: string | undefined): string {
	return configHost ?? envHost ?? '127.0.0.1'
}

export function isLoopbackHost(host: string): boolean {
	const normalized = host.toLowerCase().replace(/^\[|\]$/g, '')
	if (normalized === 'localhost' || normalized === '::1' || normalized === '0:0:0:0:0:0:0:1') return true
	if (normalized.startsWith('::ffff:')) return isLoopbackHost(normalized.slice('::ffff:'.length))
	const ipv4 = normalized.split('.')
	return ipv4.length === 4
		&& ipv4.every(part => /^\d{1,3}$/.test(part) && Number(part) <= 255)
		&& ipv4[0] === '127'
}

/** `null` is not local: any page can send it, from a sandboxed frame. */
function isLoopbackOrigin(origin: string): boolean {
	const url = URL.parse(origin)
	return url !== null && (url.protocol === 'http:' || url.protocol === 'https:') && isLoopbackHost(url.hostname)
}

function originsFromEnv(value: string | undefined): string[] {
	return (value ?? '').split(',').map(origin => origin.trim()).filter(origin => origin !== '')
}

function validateOrigins(origins: readonly string[]): string[] {
	return origins
		.filter(origin => !isOrigin(origin))
		.map(origin => `Invalid allowed origin: ${origin} (expected scheme, host and port only, e.g. https://studio.example.com)`)
}

/** Whether a browser sends exactly this as `Origin`. A custom scheme, as desktop shells use, has no `URL.origin`. */
function isOrigin(value: string): boolean {
	const url = URL.parse(value)
	if (url === null || url.host === '' || url.protocol === 'ws:' || url.protocol === 'wss:') return false
	return value === (url.origin === 'null' ? `${url.protocol}//${url.host}` : url.origin)
}

export function warnIfStandaloneExposed(host: string, logger: Pick<Logger, 'warn'>): void {
	if (isLoopbackHost(host)) return
	logger.warn('Standalone server is listening on a non-loopback host without authentication', {
		host,
		action: 'Bind to 127.0.0.1 unless network access is intentional and protected externally',
	})
}

function formatPublicHost(host: string): string {
	if (host === '0.0.0.0' || host === '::' || host === '[::]') return 'localhost'
	const unwrapped = host.replace(/^\[|\]$/g, '')
	return unwrapped.includes(':') ? `[${unwrapped}]` : unwrapped
}

interface WSData {
	clientId: string
	sessionId: string | null
	subscribedSessions: Set<SessionId>
}

function startBunServer(
	config: Config,
	app: Hono,
	serverAdapter: ServerAdapter | null,
	isAllowedOrigin: (origin: string) => boolean,
	logger: Logger,
) {
	const wsHandlers = serverAdapter
		? createBunWebSocketHandlers<WSData>({
			onOpen: (ws) => serverAdapter.handleOpen(ws, ws.data.sessionId ?? undefined),
			onClose: (ws, code, reason) => serverAdapter.handleClose(ws, code, reason),
			onMessage: (ws, message) => serverAdapter.handleMessage(ws, message),
			onError: (ws, error) => serverAdapter.handleError(ws, error),
			getData: (ws) => ws.data,
		})
		: null

	return Bun.serve<WSData>({
		port: config.port,
		hostname: config.host,
		fetch(req, server) {
			// Before any route: CORS headers alone do not keep a request from running.
			const origin = req.headers.get('origin')
			if (origin !== null && !isAllowedOrigin(origin)) {
				logger.warn('Refused a request from an origin that is not allowed', {
					origin,
					action: 'Add it to ALLOWED_ORIGINS, or to allowedOrigins of startStandaloneServer, if its pages should use this server',
				})
				return new Response('Origin not allowed', { status: 403 })
			}
			const url = new URL(req.url)
			const wsMatch = url.pathname.match(/^\/api\/v1\/instances\/[^/]+\/ws$/)
			if (wsMatch && serverAdapter) {
				const sessionId = url.searchParams.get('sessionId')
				const upgraded = server.upgrade(req, {
					data: {
						clientId: crypto.randomUUID(),
						sessionId,
						subscribedSessions: new Set<SessionId>(),
					} satisfies WSData,
				})
				return upgraded ? undefined : new Response('WebSocket upgrade failed', { status: 400 })
			}
			return app.fetch(req)
		},
		websocket: wsHandlers ?? { open() {}, close() {}, message() {} },
	})
}
