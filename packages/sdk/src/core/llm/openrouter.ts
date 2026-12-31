import type { ReasoningDetails, ToolCall } from '~/core/agents/state.js'
import type { ImageProcessor } from '~/core/image/types.js'
import type { ResolvedContentItem } from '~/core/llm/llm-log-types.js'
import { ToolCallId } from '~/core/tools/schema.js'
import type { Logger } from '~/lib/logger/logger.js'
import type { Result } from '~/lib/utils/result.js'
import { Err, Ok } from '~/lib/utils/result.js'
import type {
	InferenceContext,
	InferenceRequest,
	InferenceResponse,
	LLMError,
	LLMMessage,
	LLMMetrics,
	LLMProvider,
	OpenRouterProviderRouting,
	OpenRouterReasoningOptions,
	ProviderHttpRequest,
	RawInferenceRequest,
} from './provider.js'
import { mapProviderError, parseProviderErrorBody, retryAfterMs, unusableAnswerError } from './provider.js'
import { DEFAULT_PROVIDER_REQUEST_TIMEOUT_MS, ProviderRequestAbortError, runProviderRequest } from './provider-request.js'
import { limitDocumentBytes, omitDocumentData, resolveDocuments } from './document-content.js'
import { sanitizeProviderMessages } from './message-sanitization.js'

// ============================================================================
// Configuration
// ============================================================================

export interface OpenRouterConfig {
	apiKey: string
	defaultModel?: string
	timeout?: number
	logger?: Logger
	imageProcessor: ImageProcessor
	/**
	 * OpenRouter API base URL, e.g. `https://eu.openrouter.ai/api/v1` for in-region routing.
	 * Defaults to {@link OPENROUTER_DEFAULT_BASE_URL}.
	 */
	baseUrl?: string
	/** Custom fetch function (for testing/caching). Defaults to globalThis.fetch. */
	fetch?: (input: string | URL | Request, init?: RequestInit) => Promise<Response>
}

// ============================================================================
// OpenRouter API types
// ============================================================================

interface OpenRouterToolCallFunction {
	name: string
	arguments: string
}

interface OpenRouterToolCall {
	id: string
	type: 'function'
	function: OpenRouterToolCallFunction
}

interface OpenRouterChoice {
	message: {
		content: string | null | Array<{ type: string; text?: string }>
		tool_calls?: OpenRouterToolCall[]
		/** The model's own words when it refuses; `content` is then null. */
		refusal?: string | null
		/** Plaintext chain of thought, when the model exposes one. Display only — the round trip goes through reasoning_details. */
		reasoning?: string
		reasoning_details?: ReasoningDetails
	}
	finish_reason: string | null
	/** The upstream provider's own reason, which `finish_reason` may flatten to `stop`. */
	native_finish_reason?: string | null
	/** Set when the upstream provider failed after it had started to answer. */
	error?: { message?: string }
}

interface OpenRouterUsage {
	prompt_tokens: number
	completion_tokens: number
	total_tokens: number
	cost?: number
	/** The request ran on a provider key stored in the account: `cost` is then only OpenRouter's fee. */
	is_byok?: boolean
	cost_details?: {
		upstream_inference_cost?: number | null
	}
	prompt_tokens_details?: {
		cached_tokens?: number
		cache_write_tokens?: number
	}
	completion_tokens_details?: {
		reasoning_tokens?: number
	}
}

/** What the call cost the account in total, or undefined when the answer does not say. */
function totalCost(usage: OpenRouterUsage | undefined): number | undefined {
	const providerPrice = usage?.is_byok ? usage.cost_details?.upstream_inference_cost : undefined
	return providerPrice == null ? usage?.cost : (usage?.cost ?? 0) + providerPrice
}

interface OpenRouterResponse {
	id: string
	model: string
	choices: OpenRouterChoice[]
	usage?: OpenRouterUsage
}

// ============================================================================
// Request body types
// ============================================================================

interface OpenRouterCacheControl {
	type: 'ephemeral'
	/** Omitted = the provider default 5-minute tier. */
	ttl?: '5m' | '1h'
}

interface OpenRouterContentItem {
	type: string
	text?: string
	image_url?: { url: string; detail?: string }
	/** PDF input: `file_data` is a base64 data URL. */
	file?: { filename: string; file_data: string }
	cache_control?: OpenRouterCacheControl
}

interface OpenRouterMessage {
	role: 'system' | 'user' | 'assistant' | 'tool'
	content: string | OpenRouterContentItem[]
	tool_calls?: OpenRouterToolCall[]
	tool_call_id?: string
	reasoning_details?: ReasoningDetails
}

/**
 * Add `cache_control` to the LAST content block of an OpenRouterMessage,
 * converting string content to an array text block first so the mark has a
 * place to live.
 *
 * `ttl` reaches Anthropic through the Chat Completions surface. It is NOT
 * expressible on the Responses API, where a breakpoint is downgraded to the
 * default 5-minute tier — so this must stay on `/chat/completions`.
 */
function applyCacheControlToLastBlock(msg: OpenRouterMessage, cacheControl: OpenRouterCacheControl): void {
	if (typeof msg.content === 'string') {
		msg.content = [{ type: 'text', text: msg.content, cache_control: cacheControl }]
		return
	}
	if (msg.content.length === 0) return
	const lastIdx = msg.content.length - 1
	msg.content[lastIdx] = { ...msg.content[lastIdx], cache_control: cacheControl }
}

/**
 * Longest TTL requested anywhere in the message list, or undefined when none.
 *
 * The system prompt precedes every message, and Anthropic requires a longer TTL
 * to come BEFORE a shorter one. So when any breakpoint asks for 1h, the system
 * block has to carry 1h too — otherwise the order is 5m → 1h → 5m and the
 * longer entry is invalid.
 */
function longestCacheTtl(messages: LLMMessage[]): '1h' | undefined {
	return messages.some((m) => m.cacheControl?.ttl === '1h') ? '1h' : undefined
}

interface OpenRouterToolDefinition {
	type: 'function'
	function: {
		name: string
		description: string
		parameters: Record<string, unknown>
	}
}

interface OpenRouterRequestBody {
	model: string
	messages: OpenRouterMessage[]
	tools?: OpenRouterToolDefinition[]
	max_tokens?: number
	temperature?: number
	stop?: string[]
	stream: false
	stream_options: { include_usage: true }
	/** Provider routing preferences */
	provider?: OpenRouterProviderRouting
	/** Reasoning budget */
	reasoning?: OpenRouterReasoningOptions
	/** Routing strategy */
	route?: 'fallback'
	/** Model transforms */
	transforms?: string[]
	/** OpenRouter saved preset ID */
	preset?: string
}

// ============================================================================
// OpenRouterProvider
// ============================================================================

const OPENROUTER_DEFAULT_BASE_URL = 'https://openrouter.ai/api/v1'

export class OpenRouterProvider implements LLMProvider {
	readonly name = 'openrouter'
	private apiKey: string
	private defaultModel: string
	private logger?: Logger
	private imageProcessor: ImageProcessor
	private timeout: number
	private completionsUrl: string
	private fetchFn: (input: string | URL | Request, init?: RequestInit) => Promise<Response>

	constructor(config: OpenRouterConfig) {
		this.apiKey = config.apiKey
		this.defaultModel = config.defaultModel ?? 'anthropic/claude-sonnet-4.5'
		this.logger = config.logger
		this.imageProcessor = config.imageProcessor
		this.timeout = config.timeout ?? DEFAULT_PROVIDER_REQUEST_TIMEOUT_MS
		this.fetchFn = config.fetch ?? globalThis.fetch.bind(globalThis)
		this.completionsUrl = `${(config.baseUrl ?? OPENROUTER_DEFAULT_BASE_URL).replace(/\/+$/, '')}/chat/completions`
	}

	async inference(request: InferenceRequest, context?: InferenceContext): Promise<Result<InferenceResponse, LLMError>> {
		const startTime = Date.now()

		try {
			const rawRequest: RawInferenceRequest = {
				...request,
				tools: request.tools?.map((t) => ({
					name: t.name,
					description: t.description,
					parameters: t.input.toJSONSchema(),
				})),
			}

			const httpRequest = await this.buildHttpRequest(rawRequest, context)
			return await runProviderRequest({ callerSignal: context?.signal, timeoutMs: this.timeout }, async (signal) => {
				const response = await this.fetchFn(httpRequest.url, {
					method: httpRequest.method,
					headers: {
						...httpRequest.headers,
						'Authorization': `Bearer ${this.apiKey}`,
					},
					body: JSON.stringify(httpRequest.body),
					signal,
				})

				if (!response.ok) {
					const body = await response.text()
					return Err(this.mapHttpError(response.status, body, response.headers))
				}

				const data = await response.json() as OpenRouterResponse
				const latencyMs = Date.now() - startTime

				const promptTokens = data.usage?.prompt_tokens ?? 0
				const completionTokens = data.usage?.completion_tokens ?? 0

				const metrics: LLMMetrics = {
					promptTokens,
					completionTokens,
					totalTokens: data.usage?.total_tokens ?? 0,
					latencyMs,
					model: data.model,
					provider: this.name,
					cost: totalCost(data.usage),
					cachedTokens: data.usage?.prompt_tokens_details?.cached_tokens || undefined,
					cacheWriteTokens: data.usage?.prompt_tokens_details?.cache_write_tokens || undefined,
					reasoningTokens: data.usage?.completion_tokens_details?.reasoning_tokens || undefined,
				}

				// An unusable answer reports its usage only when the provider did: without one it was not billed.
				const billed = data.usage && metrics

				const choice = data.choices[0]
				if (!choice) {
					return Err({ type: 'server_error', message: 'No choices returned from LLM', metrics: billed })
				}

				const toolCalls: ToolCall[] = (choice.message.tool_calls ?? []).map(
					(tc) => ({
						id: ToolCallId(tc.id),
						name: tc.function.name,
						input: this.parseToolArguments(tc.function.arguments),
					}),
				)

				const content = this.extractContent(choice.message.content)
				const hasAnswer = Boolean(content?.trim()) || toolCalls.length > 0
				if (choice.native_finish_reason === 'refusal' || (!hasAnswer && choice.message.refusal)) {
					return Err(unusableAnswerError('refusal', data, billed, choice.message.refusal))
				}
				if (choice.finish_reason === 'content_filter') return Err(unusableAnswerError('content_filter', data, billed))
				if (choice.finish_reason === 'error' && !hasAnswer) {
					return Err({ type: 'server_error', message: choice.error?.message || 'The provider failed while answering', metrics: billed })
				}

				return Ok({
					content,
					toolCalls,
					finishReason: this.mapFinishReason(choice.finish_reason),
					metrics,
					providerRequestId: data.id,
					reasoning: choice.message.reasoning || undefined,
					// Normalized to undefined here so an empty array never reaches the wire on the way back.
					reasoningDetails: choice.message.reasoning_details?.length ? choice.message.reasoning_details : undefined,
				})
			})
		} catch (error) {
			if (error instanceof ProviderRequestAbortError) {
				return Err({
					type: error.abortCause === 'caller' ? 'aborted' : 'timeout',
					message: error.message,
				})
			}
			return Err(mapProviderError(error))
		}
	}

	async buildHttpRequest(request: RawInferenceRequest, context?: InferenceContext): Promise<ProviderHttpRequest> {
		const sanitizedMessages = limitDocumentBytes(sanitizeProviderMessages(request.messages, this.name, this.logger))
		const mappedMessages = await Promise.all(sanitizedMessages.map((m) => this.mapMessage(m, context)))

		const systemTtl = longestCacheTtl(sanitizedMessages)
		const systemCacheControl: OpenRouterCacheControl = systemTtl ? { type: 'ephemeral', ttl: systemTtl } : { type: 'ephemeral' }
		const messages: OpenRouterMessage[] = [
			{ role: 'system', content: [{ type: 'text', text: request.systemPrompt, cache_control: systemCacheControl }] },
			...mappedMessages,
		]

		const body: OpenRouterRequestBody = {
			model: request.model ?? this.defaultModel,
			messages,
			max_tokens: request.maxTokens,
			temperature: request.temperature,
			stop: request.stopSequences,
			stream: false,
			stream_options: { include_usage: true },
		}

		if (request.tools?.length) {
			body.tools = request.tools.map((t): OpenRouterToolDefinition => ({
				type: 'function',
				function: {
					name: t.name,
					description: t.description,
					parameters: t.parameters,
				},
			}))
		}

		// Apply OpenRouter-specific options from middleware
		const orOpts = request.openrouter
		if (orOpts) {
			if (orOpts.providers) {
				body.provider = orOpts.providers
			}
			if (orOpts.reasoning) {
				body.reasoning = orOpts.reasoning
			}
			if (orOpts.route) {
				body.route = orOpts.route
			}
			if (orOpts.transforms) {
				body.transforms = orOpts.transforms
			}
			if (orOpts.preset) {
				body.preset = orOpts.preset
			}
		}

		return {
			url: this.completionsUrl,
			method: 'POST',
			headers: {
				'content-type': 'application/json',
			},
			body,
		}
	}

	private async mapMessage(msg: LLMMessage, context?: InferenceContext): Promise<OpenRouterMessage> {
		const mapped = await this.mapMessageContent(msg, context)
		if (msg.cacheControl) {
			const cacheControl: OpenRouterCacheControl = { type: 'ephemeral' }
			if (msg.cacheControl.ttl) cacheControl.ttl = msg.cacheControl.ttl
			applyCacheControlToLastBlock(mapped, cacheControl)
		}
		return mapped
	}

	private async mapMessageContent(msg: LLMMessage, context?: InferenceContext): Promise<OpenRouterMessage> {
		switch (msg.role) {
			case 'tool': {
				const resolvedContent = await this.imageProcessor.resolveContent(msg.content, context?.fileStore)
				if (msg.isError) {
					// Error text is a plain string, so a document cannot travel as one and only its placeholder or reference is kept.
					const withoutDocuments = await omitDocumentData(resolvedContent)
					const errorText = typeof withoutDocuments === 'string' ? withoutDocuments : JSON.stringify(withoutDocuments)
					return {
						role: 'tool',
						content: `[ERROR] ${errorText}`,
						tool_call_id: msg.toolCallId,
					}
				}
				return {
					role: 'tool',
					content: this.mapContentToOpenRouter(await resolveDocuments(resolvedContent, context?.fileStore)),
					tool_call_id: msg.toolCallId,
				}
			}
			case 'assistant': {
				const mapped: OpenRouterMessage = { role: 'assistant', content: msg.content }
				if (msg.toolCalls?.length) {
					mapped.tool_calls = msg.toolCalls.map((tc): OpenRouterToolCall => ({
						id: tc.id,
						type: 'function',
						function: { name: tc.name, arguments: JSON.stringify(tc.input) },
					}))
				}
				// Echoed verbatim and only when present: the provider rejects an edited or reordered
				// sequence, and adding the key for a non-reasoning model would rewrite the cached prefix.
				if (msg.reasoningDetails?.length) {
					mapped.reasoning_details = msg.reasoningDetails
				}
				return mapped
			}
			case 'system':
				return { role: 'system', content: msg.content }
			case 'user':
				if (Array.isArray(msg.content)) {
					const resolved = await this.imageProcessor.resolveContent(msg.content, context?.fileStore)
					return { role: 'user', content: this.mapContentToOpenRouter(await resolveDocuments(resolved, context?.fileStore)) }
				}
				return { role: 'user', content: msg.content }
		}
	}

	/**
	 * Map internal ChatMessageContentItem[] (camelCase imageUrl) to OpenRouter format (snake_case image_url).
	 */
	private mapContentToOpenRouter(content: string | ResolvedContentItem[]): string | OpenRouterContentItem[] {
		if (typeof content === 'string') return content
		return content.map((item): OpenRouterContentItem => {
			switch (item.type) {
				case 'text':
					return { type: 'text', text: item.text }
				case 'image_url':
					return { type: 'image_url', image_url: { url: item.imageUrl.url, detail: item.imageUrl.detail } }
				case 'document':
					return {
						type: 'file',
						file: {
							filename: item.document.filename ?? 'document.pdf',
							file_data: `data:${item.document.mediaType};base64,${item.document.data}`,
						},
					}
				default: {
					const unsupported: never = item
					throw new Error(`Unsupported content item: ${JSON.stringify(unsupported)}`)
				}
			}
		})
	}

	private extractContent(content: string | null | Array<unknown>): string | null {
		if (content === null || content === undefined) return null
		if (typeof content === 'string') return content
		if (Array.isArray(content)) {
			return content
				.filter((item): item is { type: 'text'; text: string } => typeof item === 'object' && item !== null && 'type' in item && item.type === 'text')
				.map((item) => item.text)
				.join('')
		}
		return null
	}

	private parseToolArguments(args: string): unknown {
		try {
			return JSON.parse(args)
		} catch {
			this.logger?.warn('Malformed JSON in tool call arguments', { rawArgs: args })
			return { raw: args }
		}
	}

	private mapFinishReason(reason: string | null): InferenceResponse['finishReason'] {
		switch (reason) {
			case 'stop':
				return 'stop'
			case 'tool_calls':
				return 'tool_calls'
			case 'length':
				return 'length'
			case 'error':
				return 'error'
			default:
				return 'stop'
		}
	}

	private mapHttpError(status: number, body: string, headers: Headers): LLMError {
		const { message, providerError } = parseProviderErrorBody(status, body, this.apiKey)

		if (status === 429) {
			return { type: 'rate_limit', message, retryAfterMs: retryAfterMs(headers), statusCode: status, responseBody: body, providerError }
		}
		if (status === 400) {
			if (message.includes('context_length') || message.includes('maximum context')) {
				return { type: 'context_length', message, statusCode: status, responseBody: body, providerError }
			}
			return { type: 'invalid_request', message, statusCode: status, responseBody: body, providerError }
		}
		// An unknown model, and a request too large: both fail the same way every time.
		if (status === 404 || status === 413) {
			return { type: 'invalid_request', message, statusCode: status, responseBody: body, providerError }
		}
		if (status >= 500) {
			return { type: 'server_error', message, statusCode: status, responseBody: body, providerError }
		}
		return { type: 'server_error', message, statusCode: status, responseBody: body, providerError }
	}

}
