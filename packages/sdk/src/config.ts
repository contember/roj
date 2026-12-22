/**
 * Configuration for the Agent Server
 */

import { resolve } from 'node:path'
import type { MockInferenceHandler } from './core/llm/mock.js'
import { isValidWriteQueueTimeoutMs } from './core/sessions/session-store.js'
import type { ArchiveLimitOverrides } from './lib/archive/index.js'
import type { LogLevel } from './lib/logger/logger.js'
import type { SessionDefaults } from './user-config.js'

/**
 * Server configuration
 */
export interface Config {
	// Server
	port: number
	host: string

	// Persistence
	dataPath: string
	persistence: 'file' | 'memory'

	// LLM — set one or both API keys. When both are set, Anthropic handles claude-* models,
	// OpenRouter handles everything else as fallback.
	openRouterApiKey?: string
	/** OpenRouter API base URL (OPENROUTER_BASE_URL), e.g. `https://eu.openrouter.ai/api/v1`. Absent uses the global endpoint. */
	openRouterBaseUrl?: string
	anthropicApiKey?: string
	defaultModel?: string
	llmMock?: MockInferenceHandler
	/** Extended thinking token budget (Anthropic only). When set, enables thinking. */
	thinkingBudget?: number

	// LLM Logging
	llmLoggingEnabled?: boolean

	/** Max concurrent vision LLM calls when classifying uploaded images. Default 10. */
	imageClassifierConcurrency?: number

	/**
	 * Hosts that `upload-from-url` and `inject-resource` may reach even though
	 * they land in a range the fetch guard blocks (loopback, RFC1918,
	 * link-local) — e.g. an internal object store. Absent blocks all of them.
	 *
	 * Entries are `host` or `host:port` (`[::1]` / `[::1]:9000` for IPv6). A
	 * bare host opens every port on it, so pin the port unless you mean that.
	 */
	remoteFetchAllowedHosts?: readonly string[]

	/** Aggregate limits across every ZIP nested in one attachment upload. */
	uploadArchiveLimits?: ArchiveLimitOverrides
	/** Largest attachment upload in bytes. Absent keeps the uploads plugin default of 10 MB. */
	uploadMaxFileSize?: number
	/** Per-archive limits for resource ZIP injection. */
	resourceArchiveLimits?: ArchiveLimitOverrides
	/**
	 * Resident session idle timeout. Zero or absent disables runtime eviction.
	 * `loadConfig()` leaves this unset unless SESSION_IDLE_TIMEOUT_MS is given —
	 * each runtime picks its own default (standalone-server uses 10 minutes).
	 */
	sessionIdleTimeoutMs?: number
	/**
	 * Bound on one append once it reaches the head of a session's write queue, from
	 * SESSION_WRITE_QUEUE_TIMEOUT_MS. Absent uses the SDK default (30 seconds).
	 * A host that drains on a deadline should keep this under its own budget.
	 */
	writeQueueTimeoutMs?: number

	/**
	 * Identity of the application embedding this SDK. Reported via `/status`
	 * so platform health-checks can surface "what's actually running" in debug
	 * tooling alongside the SDK's own version.
	 *
	 * sandbox-runtime sets this from its own package.json; other embedders
	 * (e.g. standalone-server, custom bundles) can supply their own.
	 */
	agentRuntime?: {
		name: string
		version: string
	}

	// Logging
	logLevel: LogLevel
	logFormat: 'console' | 'json'

	// Worker connection (DO mode)
	workerUrl?: string
	agentToken?: string

	// WebSocket configuration
	wsReconnectBaseDelayMs?: number
	wsReconnectMaxDelayMs?: number
	wsHeartbeatIntervalMs?: number
	/** How long the host may take to accept a connection. It may ask the agent about it meanwhile. */
	wsHandshakeTimeoutMs?: number
}

/**
 * Load configuration from environment variables.
 */
export const loadConfig = (): Config => {
	const sessionIdleTimeout = process.env.SESSION_IDLE_TIMEOUT_MS
	const writeQueueTimeout = process.env.SESSION_WRITE_QUEUE_TIMEOUT_MS
	return {
		port: parseInt(process.env.PORT ?? '2486', 10),
		host: process.env.HOST ?? '0.0.0.0',
		dataPath: resolve(process.cwd(), process.env.DATA_PATH ?? './data'),
		persistence: (process.env.PERSISTENCE ?? 'file') as 'file' | 'memory',
		openRouterApiKey: process.env.OPENROUTER_API_KEY,
		openRouterBaseUrl: process.env.OPENROUTER_BASE_URL || undefined,
		anthropicApiKey: process.env.ANTHROPIC_API_KEY,
		defaultModel: process.env.DEFAULT_MODEL ?? 'anthropic/claude-haiku-4.5',
		thinkingBudget: process.env.THINKING_BUDGET ? parseInt(process.env.THINKING_BUDGET, 10) : undefined,
		llmLoggingEnabled: process.env.LLM_LOGGING_ENABLED !== 'false',
		imageClassifierConcurrency: process.env.IMAGE_CLASSIFIER_CONCURRENCY
			? parseInt(process.env.IMAGE_CLASSIFIER_CONCURRENCY, 10)
			: undefined,
		remoteFetchAllowedHosts: hostListFromEnv('REMOTE_FETCH_ALLOWED_HOSTS'),
		uploadArchiveLimits: archiveLimitsFromEnv('UPLOAD_ARCHIVE'),
		resourceArchiveLimits: archiveLimitsFromEnv('RESOURCE_ARCHIVE'),
		// Left undefined when unset: loadConfig() is a public export, so baking a
		// default here silently switches eviction on for every embedder that calls it
		// (sandbox-runtime among them). Runtimes that want eviction opt in themselves.
		sessionIdleTimeoutMs: sessionIdleTimeout === undefined
			? undefined
			: sessionIdleTimeout.trim() === '' ? Number.NaN : Number(sessionIdleTimeout),
		writeQueueTimeoutMs: writeQueueTimeout === undefined
			? undefined
			: writeQueueTimeout.trim() === '' ? Number.NaN : Number(writeQueueTimeout),
		logLevel: (process.env.LOG_LEVEL ?? 'info') as LogLevel,
		logFormat: (process.env.LOG_FORMAT ?? 'console') as 'console' | 'json',
		workerUrl: process.env.WORKER_URL,
		agentToken: process.env.AGENT_TOKEN,
		wsReconnectBaseDelayMs: parseInt(process.env.WS_RECONNECT_BASE_DELAY_MS ?? '1000', 10),
		wsReconnectMaxDelayMs: parseInt(process.env.WS_RECONNECT_MAX_DELAY_MS ?? '30000', 10),
		wsHeartbeatIntervalMs: parseInt(process.env.WS_HEARTBEAT_INTERVAL_MS ?? '30000', 10),
		wsHandshakeTimeoutMs: parseInt(process.env.WS_HANDSHAKE_TIMEOUT_MS ?? '30000', 10),
	}
}

/**
 * Validate configuration and return errors if any.
 */
export const validateConfig = (config: Config): string[] => {
	const errors: string[] = []

	if (!config.llmMock && !config.openRouterApiKey && !config.anthropicApiKey) {
		errors.push('At least one of OPENROUTER_API_KEY or ANTHROPIC_API_KEY must be set')
	}

	if (config.openRouterBaseUrl !== undefined && !isHttpUrl(config.openRouterBaseUrl)) {
		errors.push(`Invalid openRouterBaseUrl: ${config.openRouterBaseUrl}`)
	}

	if (config.port < 0 || config.port > 65535) {
		errors.push(`Invalid port number: ${config.port}`)
	}

	const validLogLevels = ['debug', 'info', 'warn', 'error']
	if (!validLogLevels.includes(config.logLevel)) {
		errors.push(`Invalid log level: ${config.logLevel}`)
	}

	const validLogFormats = ['console', 'json']
	if (!validLogFormats.includes(config.logFormat)) {
		errors.push(`Invalid log format: ${config.logFormat}`)
	}

	const validPersistence = ['file', 'memory']
	if (!validPersistence.includes(config.persistence)) {
		errors.push(`Invalid persistence type: ${config.persistence}`)
	}

	for (const host of config.remoteFetchAllowedHosts ?? []) {
		// An entry the guard cannot parse silently never matches, leaving the fetch blocked.
		if (parseAllowedHostEntry(host) === null) {
			errors.push(`Invalid remoteFetchAllowedHosts entry: ${host}`)
		}
	}

	errors.push(...uploadLimitErrors(config))
	validateArchiveLimitOverrides('resourceArchiveLimits', config.resourceArchiveLimits, errors)
	if (config.sessionIdleTimeoutMs !== undefined && (!Number.isSafeInteger(config.sessionIdleTimeoutMs) || config.sessionIdleTimeoutMs < 0)) {
		errors.push(`Invalid sessionIdleTimeoutMs: ${config.sessionIdleTimeoutMs}`)
	}
	// Zero would fence the first write that has to wait.
	const writeQueueTimeoutMs = config.writeQueueTimeoutMs
	if (writeQueueTimeoutMs !== undefined && !isValidWriteQueueTimeoutMs(writeQueueTimeoutMs)) {
		errors.push(`Invalid writeQueueTimeoutMs: ${writeQueueTimeoutMs}`)
	}

	// A timer turns 0, NaN and anything longer into about 1 ms, and the agent would never connect.
	const { wsHandshakeTimeoutMs } = config
	if (wsHandshakeTimeoutMs !== undefined && !(Number.isInteger(wsHandshakeTimeoutMs) && wsHandshakeTimeoutMs > 0 && wsHandshakeTimeoutMs <= 2 ** 31 - 1)) {
		errors.push(`Invalid wsHandshakeTimeoutMs: ${wsHandshakeTimeoutMs}`)
	}

	return errors
}

function uploadLimitErrors(config: Pick<Config, 'uploadMaxFileSize' | 'uploadArchiveLimits'>): string[] {
	const errors: string[] = []
	validateArchiveLimitOverrides('uploadArchiveLimits', config.uploadArchiveLimits, errors)
	if (config.uploadMaxFileSize !== undefined && !isPositiveSafeInteger(config.uploadMaxFileSize)) {
		errors.push(`Invalid uploadMaxFileSize: ${config.uploadMaxFileSize}`)
	}
	return errors
}

function isPositiveSafeInteger(value: number): boolean {
	return Number.isSafeInteger(value) && value > 0
}

/**
 * Fold the upload limits a user config declares into the host config. A limit
 * the host sets itself (env or explicit config) wins over the declared one.
 * Throws on a declared limit that is not a valid size, whether or not the host overrides it.
 */
export function applyUploadSettings(config: Config, userConfig: Pick<SessionDefaults, 'uploads'>): Config {
	const declared = userConfig.uploads
	if (declared === undefined) return config
	const errors: string[] = []
	if (declared.maxFileSize !== undefined && !isPositiveSafeInteger(declared.maxFileSize)) {
		errors.push(`Invalid uploads.maxFileSize: ${declared.maxFileSize}`)
	}
	if (declared.processingTimeoutMs !== undefined && !isPositiveSafeInteger(declared.processingTimeoutMs)) {
		errors.push(`Invalid uploads.processingTimeoutMs: ${declared.processingTimeoutMs}`)
	}
	validateArchiveLimitOverrides('uploads.archiveLimits', declared.archiveLimits, errors)
	if (errors.length > 0) {
		throw new Error(`Configuration errors:\n${errors.map(e => `  - ${e}`).join('\n')}`)
	}
	const archiveLimits = {
		maxEntries: config.uploadArchiveLimits?.maxEntries ?? declared.archiveLimits?.maxEntries,
		maxTotalUncompressedSize: config.uploadArchiveLimits?.maxTotalUncompressedSize ?? declared.archiveLimits?.maxTotalUncompressedSize,
	}
	return {
		...config,
		uploadMaxFileSize: config.uploadMaxFileSize ?? declared.maxFileSize,
		uploadArchiveLimits: archiveLimits.maxEntries === undefined && archiveLimits.maxTotalUncompressedSize === undefined
			? undefined
			: archiveLimits,
	}
}

function isHttpUrl(value: string): boolean {
	try {
		const { protocol } = new URL(value)
		return protocol === 'https:' || protocol === 'http:'
	} catch {
		return false
	}
}

/** One parsed `remoteFetchAllowedHosts` entry. `port` absent means the host is open on every port. */
export interface AllowedHostEntry {
	host: string
	port?: number
}

/**
 * Parse one `remoteFetchAllowedHosts` entry into the form the fetch guard matches.
 *
 * The guard compares against `URL.hostname`, so the entry is normalised the same
 * way here — lowercased, IPv6 brackets dropped, trailing root dots stripped.
 * Returns null for anything that could never match, which `validateConfig`
 * reports rather than leaving as a silently dead entry.
 */
export const parseAllowedHostEntry = (raw: string): AllowedHostEntry | null => {
	const entry = raw.trim().toLowerCase()
	if (entry === '' || /[\s/]/.test(entry)) return null

	const normalizeHostPart = (value: string): string | null => {
		const host = value.replace(/\.+$/, '')
		return host === '' || host.includes('[') || host.includes(']') ? null : host
	}
	const parsePort = (value: string): number | null => {
		if (!/^\d{1,5}$/.test(value)) return null
		const port = Number(value)
		return port >= 1 && port <= 65535 ? port : null
	}

	if (entry.startsWith('[')) {
		const close = entry.indexOf(']')
		if (close === -1) return null
		const host = normalizeHostPart(entry.slice(1, close))
		const rest = entry.slice(close + 1)
		if (host === null) return null
		if (rest === '') return { host }
		if (!rest.startsWith(':')) return null
		const port = parsePort(rest.slice(1))
		return port === null ? null : { host, port }
	}

	// An unbracketed IPv6 literal has several colons and carries no port.
	const colon = entry.lastIndexOf(':')
	if (colon !== -1 && entry.indexOf(':') === colon) {
		const host = normalizeHostPart(entry.slice(0, colon))
		const port = parsePort(entry.slice(colon + 1))
		return host === null || port === null ? null : { host, port }
	}

	const host = normalizeHostPart(entry)
	return host === null ? null : { host }
}

/** Split a comma-separated env var into entries, or undefined when it holds none. */
function hostListFromEnv(name: string): readonly string[] | undefined {
	const raw = process.env[name]
	if (raw === undefined) return undefined
	const hosts = raw.split(',').map(entry => entry.trim()).filter(entry => entry !== '')
	return hosts.length > 0 ? hosts : undefined
}

function archiveLimitsFromEnv(prefix: 'UPLOAD_ARCHIVE' | 'RESOURCE_ARCHIVE'): ArchiveLimitOverrides | undefined {
	const maxEntries = process.env[`${prefix}_MAX_ENTRIES`]
	const maxTotalUncompressedSize = process.env[`${prefix}_MAX_UNCOMPRESSED_BYTES`]
	if (maxEntries === undefined && maxTotalUncompressedSize === undefined) return undefined
	return {
		maxEntries: maxEntries === undefined ? undefined : parseInt(maxEntries, 10),
		maxTotalUncompressedSize: maxTotalUncompressedSize === undefined
			? undefined
			: parseInt(maxTotalUncompressedSize, 10),
	}
}

function validateArchiveLimitOverrides(
	name: 'uploadArchiveLimits' | 'resourceArchiveLimits' | 'uploads.archiveLimits',
	limits: ArchiveLimitOverrides | undefined,
	errors: string[],
): void {
	if (!limits) return
	for (const [field, value] of Object.entries(limits)) {
		if (value !== undefined && (!Number.isSafeInteger(value) || value < 0)) {
			errors.push(`Invalid ${name}.${field}: ${value}`)
		}
	}
}
