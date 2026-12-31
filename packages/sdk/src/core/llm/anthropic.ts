import type { ToolCall } from '~/core/agents/state.js'
import type { ImageProcessor } from '~/core/image/types.js'
import type { ResolvedContentItem, ToolResultContent } from '~/core/llm/llm-log-types.js'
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
	ProviderHttpRequest,
	RawInferenceRequest,
	RawToolSpec,
} from './provider.js'
import { limitDocumentBytes, resolveDocuments } from './document-content.js'
import { mapProviderError, parseProviderErrorBody, retryAfterMs, unusableAnswerError } from './provider.js'
import { DEFAULT_PROVIDER_REQUEST_TIMEOUT_MS, ProviderRequestAbortError, runProviderRequest } from './provider-request.js'
import { sanitizeProviderMessages } from './message-sanitization.js'
import type { RoutableLLMProvider } from './routing-provider.js'

// ============================================================================
// Configuration
// ============================================================================

export interface AnthropicConfig {
	apiKey: string
	defaultModel?: string
	timeout?: number
	logger?: Logger
	imageProcessor: ImageProcessor
	/** When set, enables extended thinking with this token budget. Min 1024. */
	thinkingBudget?: number
	/** Custom fetch function (for testing/caching). Defaults to globalThis.fetch. */
	fetch?: (input: string | URL | Request, init?: RequestInit) => Promise<Response>
}

// ============================================================================
// Anthropic API types
// ============================================================================

interface AnthropicTextBlock {
	type: 'text'
	text: string
}

interface AnthropicThinkingBlock {
	type: 'thinking'
	thinking: string
	/** Verified by the API when the block is replayed. An edited block is rejected. */
	signature: string
}

/** Thinking the API withheld. Opaque, and must still be replayed — see AnthropicThinkingBlock. */
interface AnthropicRedactedThinkingBlock {
	type: 'redacted_thinking'
	data: string
}

interface AnthropicToolUseBlock {
	type: 'tool_use'
	id: string
	name: string
	input: unknown
}

type AnthropicContentBlock =
	| AnthropicTextBlock
	| AnthropicThinkingBlock
	| AnthropicRedactedThinkingBlock
	| AnthropicToolUseBlock

const isThinkingBlock = (block: AnthropicContentBlock): block is AnthropicThinkingBlock | AnthropicRedactedThinkingBlock =>
	block.type === 'thinking' || block.type === 'redacted_thinking'

/**
 * Narrow a stored block back to a thinking block on the way out.
 *
 * `AssistantLLMMessage.thinkingBlocks` is `unknown[]` — the domain layer does not model
 * provider shapes. This provider wrote those blocks, so it is entitled to recognise them,
 * but it validates every field it declares rather than assuming. Anything else the API
 * added travels along untouched, because the block is passed by reference and never rebuilt.
 */
const isEchoableThinkingBlock = (value: unknown): value is AnthropicThinkingBlock | AnthropicRedactedThinkingBlock => {
	if (typeof value !== 'object' || value === null || !('type' in value)) return false
	if (value.type === 'thinking') return 'thinking' in value && 'signature' in value && typeof value.signature === 'string'
	if (value.type === 'redacted_thinking') return 'data' in value && typeof value.data === 'string'
	return false
}

interface AnthropicMessageResponse {
	id: string
	type: 'message'
	role: 'assistant'
	content: AnthropicContentBlock[]
	model: string
	stop_reason: string | null
	usage: {
		input_tokens: number
		output_tokens: number
		cache_creation_input_tokens?: number
		cache_read_input_tokens?: number
	}
}

// ============================================================================
// Request body types
// ============================================================================

interface AnthropicCacheControl {
	type: 'ephemeral'
	ttl?: '5m' | '1h'
}

interface AnthropicTextBlockParam {
	type: 'text'
	text: string
	cache_control?: AnthropicCacheControl
}

interface AnthropicImageBlockParam {
	type: 'image'
	source:
		| { type: 'base64'; media_type: string; data: string }
		| { type: 'url'; url: string }
	cache_control?: AnthropicCacheControl
}

interface AnthropicDocumentBlockParam {
	type: 'document'
	source: { type: 'base64'; media_type: 'application/pdf'; data: string }
	title?: string
	cache_control?: AnthropicCacheControl
}

/** Blocks a user turn and a tool result carry alike. */
type AnthropicUserContentBlockParam = AnthropicTextBlockParam | AnthropicImageBlockParam | AnthropicDocumentBlockParam

interface AnthropicToolUseBlockParam {
	type: 'tool_use'
	id: string
	name: string
	input: unknown
	cache_control?: AnthropicCacheControl
}

interface AnthropicToolResultBlockParam {
	type: 'tool_result'
	tool_use_id: string
	content: string | AnthropicUserContentBlockParam[]
	is_error?: boolean
	cache_control?: AnthropicCacheControl
}

/** Blocks the API accepts `cache_control` on — everything except a replayed thinking block. */
type AnthropicCacheableBlockParam =
	| AnthropicUserContentBlockParam
	| AnthropicToolUseBlockParam
	| AnthropicToolResultBlockParam

type AnthropicContentBlockParam =
	| AnthropicCacheableBlockParam
	| AnthropicThinkingBlock
	| AnthropicRedactedThinkingBlock

const isCacheableBlock = (block: AnthropicContentBlockParam): block is AnthropicCacheableBlockParam =>
	block.type !== 'thinking' && block.type !== 'redacted_thinking'

interface AnthropicMessageParam {
	role: 'user' | 'assistant'
	content: string | AnthropicContentBlockParam[]
}

/**
 * Add `cache_control` to the LAST content block of an AnthropicMessageParam that can carry
 * it. Converts string content to a single text block first so the mark has a place to live.
 * Mutates in place so the cache breakpoint survives subsequent `mergeConsecutiveMessages`.
 *
 * Thinking blocks are skipped: they are replayed byte-for-byte and the API rejects an extra
 * key on them. They lead the assistant message, so the only case where none of the blocks is
 * cacheable is a message made of nothing but thinking — which then gets no breakpoint.
 */
function applyCacheControlToLastBlock(msg: AnthropicMessageParam, cacheControl: AnthropicCacheControl): void {
	if (typeof msg.content === 'string') {
		msg.content = [{ type: 'text', text: msg.content, cache_control: cacheControl }]
		return
	}
	for (let i = msg.content.length - 1; i >= 0; i--) {
		const block = msg.content[i]
		if (!isCacheableBlock(block)) continue
		msg.content[i] = { ...block, cache_control: cacheControl }
		return
	}
}

interface AnthropicToolParam {
	name: string
	description: string
	input_schema: Record<string, unknown>
}

interface AnthropicRequestBody {
	model: string
	max_tokens: number
	system: AnthropicTextBlockParam[]
	messages: AnthropicMessageParam[]
	stream: false
	tools?: AnthropicToolParam[]
	temperature?: number
	stop_sequences?: string[]
	thinking?: { type: 'enabled'; budget_tokens: number }
}

// ============================================================================
// AnthropicProvider
// ============================================================================

const ANTHROPIC_API_URL = 'https://api.anthropic.com/v1/messages'
const ANTHROPIC_VERSION = '2023-06-01'
const ANTHROPIC_HEADERS: Readonly<Record<string, string>> = {
	'content-type': 'application/json',
	'anthropic-version': ANTHROPIC_VERSION,
}

/** Where the API points at a block of the request: `messages.<i>.content.<j>`, then `.content.<k>` inside a tool result. */
const CONTENT_PATH = /messages\.(\d+)\.content\.(\d+)(?:\.content\.(\d+))?/g

const REJECTED_IMAGE_TEXT = '[Image omitted: the model provider rejected it]'

/** The error code of a rejection for image dimensions over the provider's limit. */
const IMAGE_DIMENSIONS_TOO_LARGE = 'image_dimensions_too_large'

const rejectedImagePlaceholder = (image: AnthropicImageBlockParam): AnthropicTextBlockParam =>
	image.cache_control === undefined
		? { type: 'text', text: REJECTED_IMAGE_TEXT }
		: { type: 'text', text: REJECTED_IMAGE_TEXT, cache_control: image.cache_control }

/** The image blocks of a request by the path the API names them with: `messages.<i>.content.<j>[.content.<k>]`. */
function imageBlocksByPath(body: AnthropicRequestBody): Map<string, AnthropicImageBlockParam> {
	const images = new Map<string, AnthropicImageBlockParam>()
	body.messages.forEach((message, i) => {
		if (typeof message.content === 'string') return
		message.content.forEach((block, j) => {
			if (block.type === 'image') images.set(`messages.${i}.content.${j}`, block)
			if (block.type !== 'tool_result' || typeof block.content === 'string') return
			block.content.forEach((nested, k) => {
				if (nested.type === 'image') images.set(`messages.${i}.content.${j}.content.${k}`, nested)
			})
		})
	})
	return images
}

/**
 * Paths of the images to drop after an `invalid_request`: those its message names. A dimension rejection that names
 * none drops the images nothing here could bound (remote URLs, which the API fetches itself), or else every image.
 */
function rejectedImagePaths(images: ReadonlyMap<string, AnthropicImageBlockParam>, errorMessage: string, errorBody: string): string[] {
	const named = new Set(Array.from(errorMessage.matchAll(CONTENT_PATH), ([path]) => path).filter((path) => images.has(path)))
	if (named.size > 0 || !errorBody.includes(IMAGE_DIMENSIONS_TOO_LARGE)) return [...named]
	const remote = [...images].filter(([, image]) => image.source.type === 'url').map(([path]) => path)
	return remote.length > 0 ? remote : [...images.keys()]
}

/** The request with the image blocks at `paths` replaced by a note. */
function withImagesOmitted(body: AnthropicRequestBody, paths: readonly string[]): AnthropicRequestBody {
	const omitted = new Set(paths)
	const replace = (path: string, block: AnthropicUserContentBlockParam): AnthropicUserContentBlockParam =>
		block.type === 'image' && omitted.has(path) ? rejectedImagePlaceholder(block) : block
	return {
		...body,
		messages: body.messages.map((message, i) =>
			typeof message.content === 'string' ? message : {
				...message,
				content: message.content.map((block, j) => {
					const path = `messages.${i}.content.${j}`
					if (block.type === 'image') return replace(path, block)
					if (block.type !== 'tool_result' || typeof block.content === 'string') return block
					return { ...block, content: block.content.map((nested, k) => replace(`${path}.content.${k}`, nested)) }
				}),
			}
		),
	}
}

/** Anthropic model prefix used by OpenRouter */
const ANTHROPIC_PREFIX = 'anthropic/'

/** Known Anthropic model prefixes (without vendor prefix) */
const ANTHROPIC_MODEL_PREFIXES = ['claude-']

/** Per-million-token pricing: [input, output] */
const ANTHROPIC_PRICING: Record<string, [input: number, output: number]> = {
	'haiku': [1.00, 5.00],
	'sonnet': [3.00, 15.00],
	'opus': [5.00, 25.00],
}
/** Cache read = 10% of input price, cache write (5min ephemeral) = 125% of input price */
const CACHE_READ_MULTIPLIER = 0.1
const CACHE_WRITE_MULTIPLIER = 1.25

export class AnthropicProvider implements RoutableLLMProvider {
	readonly name = 'anthropic'
	private apiKey: string
	private defaultModel: string
	private logger?: Logger
	private imageProcessor: ImageProcessor
	private thinkingBudget?: number
	private timeout: number
	private fetchFn: (input: string | URL | Request, init?: RequestInit) => Promise<Response>

	constructor(config: AnthropicConfig) {
		this.apiKey = config.apiKey
		this.defaultModel = config.defaultModel ?? 'claude-sonnet-4-5-20250514'
		this.logger = config.logger
		this.imageProcessor = config.imageProcessor
		this.thinkingBudget = config.thinkingBudget
		this.timeout = config.timeout ?? DEFAULT_PROVIDER_REQUEST_TIMEOUT_MS
		this.fetchFn = config.fetch ?? globalThis.fetch.bind(globalThis)
	}

	/**
	 * Returns true for models with `anthropic/` prefix or starting with `claude-`.
	 */
	canHandle(model: string): boolean {
		if (model.startsWith(ANTHROPIC_PREFIX)) return true
		return ANTHROPIC_MODEL_PREFIXES.some((prefix) => model.startsWith(prefix))
	}

	/**
	 * Normalizes model ID for the Anthropic API:
	 * 1. Strips `anthropic/` prefix if present
	 * 2. Converts version dots to dashes (OpenRouter `claude-opus-4.6` → Anthropic `claude-opus-4-6`)
	 */
	normalizeModel(model: string): string {
		let normalized = model.startsWith(ANTHROPIC_PREFIX)
			? model.slice(ANTHROPIC_PREFIX.length)
			: model
		// OpenRouter uses dots in version (claude-opus-4.6), Anthropic API uses dashes (claude-opus-4-6)
		normalized = normalized.replace(/(\d+)\.(\d+)/g, '$1-$2')
		return normalized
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

			const body = await this.buildRequestBody(rawRequest, context)
			return await runProviderRequest({ callerSignal: context?.signal, timeoutMs: this.timeout }, async (signal) => {
				const send = (requestBody: AnthropicRequestBody) =>
					this.fetchFn(ANTHROPIC_API_URL, {
						method: 'POST',
						headers: {
							...ANTHROPIC_HEADERS,
							'x-api-key': this.apiKey,
							'anthropic-dangerous-direct-browser-access': 'true',
						},
						body: JSON.stringify(requestBody),
						signal,
					})

				// History rebuilds the same request every turn, so a rejected image would fail every turn after this one too.
				// Each resend drops at least one image, so the image count bounds the loop.
				let sent = body
				let response = await send(sent)
				while (response.status === 400) {
					const errorBody = await response.text()
					const error = this.mapHttpError(response.status, errorBody, response.headers)
					const paths = error.type === 'invalid_request' ? rejectedImagePaths(imageBlocksByPath(sent), error.message, errorBody) : []
					if (paths.length === 0) return Err(error)
					this.logger?.warn('Provider rejected images in the request; resending it with them omitted', { paths })
					sent = withImagesOmitted(sent, paths)
					response = await send(sent)
				}

				if (!response.ok) {
					const body = await response.text()
					return Err(this.mapHttpError(response.status, body, response.headers))
				}

				const data = await response.json() as AnthropicMessageResponse
				const latencyMs = Date.now() - startTime

				const textContent = data.content
					.filter((block): block is AnthropicTextBlock => block.type === 'text')
					.map((block) => block.text)
					.join('')

				// Kept whole, in order, signatures included: the API verifies them on replay.
				// `redacted_thinking` has no readable text but still has to travel.
				const thinkingBlocks = data.content.filter(isThinkingBlock)

				const reasoning = thinkingBlocks
					.filter((block): block is AnthropicThinkingBlock => block.type === 'thinking')
					.map((block) => block.thinking)
					.join('')

				const toolCalls: ToolCall[] = data.content
					.filter((block): block is AnthropicToolUseBlock => block.type === 'tool_use')
					.map((block) => ({
						id: ToolCallId(block.id),
						name: block.name,
						input: block.input,
					}))

				const metrics: LLMMetrics = {
					promptTokens: data.usage.input_tokens,
					completionTokens: data.usage.output_tokens,
					totalTokens: data.usage.input_tokens + data.usage.output_tokens,
					latencyMs,
					model: data.model,
					provider: this.name,
					cost: this.calculateCost(data.model, data.usage),
					cachedTokens: data.usage.cache_read_input_tokens || undefined,
					cacheWriteTokens: data.usage.cache_creation_input_tokens || undefined,
				}

				if (data.stop_reason === 'refusal') return Err(unusableAnswerError('refusal', data, metrics))

				return Ok({
					content: textContent || null,
					toolCalls,
					finishReason: this.mapStopReason(data.stop_reason),
					metrics,
					providerRequestId: data.id,
					reasoning: reasoning || undefined,
					// Normalized to undefined so an empty array never reaches the wire on the way back.
					thinkingBlocks: thinkingBlocks.length > 0 ? thinkingBlocks : undefined,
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
		return { url: ANTHROPIC_API_URL, method: 'POST', headers: { ...ANTHROPIC_HEADERS }, body: await this.buildRequestBody(request, context) }
	}

	private async buildRequestBody(request: RawInferenceRequest, context?: InferenceContext): Promise<AnthropicRequestBody> {
		const sanitizedMessages = limitDocumentBytes(sanitizeProviderMessages(request.messages, this.name, this.logger))
		const mappedMessages = await Promise.all(sanitizedMessages.map((m) => this.mapMessage(m, context)))
		const mergedMessages = this.mergeConsecutiveMessages(mappedMessages)

		// The system prompt precedes every message and Anthropic requires a longer
		// TTL to come BEFORE a shorter one, so it has to match the longest TTL any
		// breakpoint asks for — otherwise the order is 5m → 1h → 5m.
		const systemCacheControl: AnthropicCacheControl = { type: 'ephemeral' }
		if (sanitizedMessages.some((m) => m.cacheControl?.ttl === '1h')) systemCacheControl.ttl = '1h'

		const body: AnthropicRequestBody = {
			model: request.model ?? this.defaultModel,
			max_tokens: request.maxTokens ?? 100_000,
			system: [{ type: 'text', text: request.systemPrompt, cache_control: systemCacheControl }],
			messages: mergedMessages,
			stream: false,
		}

		if (request.tools?.length) {
			body.tools = request.tools.map((t): AnthropicToolParam => ({
				name: t.name,
				description: t.description,
				input_schema: t.parameters as AnthropicToolParam['input_schema'],
			}))
		}

		if (request.temperature !== undefined) {
			body.temperature = request.temperature
		}

		if (request.stopSequences?.length) {
			body.stop_sequences = request.stopSequences
		}

		const thinkingBudget = request.anthropic?.thinkingBudget ?? this.thinkingBudget
		if (thinkingBudget) {
			body.thinking = { type: 'enabled', budget_tokens: thinkingBudget }
		}

		return body
	}

	// ============================================================================
	// Message mapping
	// ============================================================================

	private async mapMessage(msg: LLMMessage, context?: InferenceContext): Promise<AnthropicMessageParam> {
		const mapped = await this.mapMessageContent(msg, context)
		if (msg.cacheControl) {
			const cc: AnthropicCacheControl = { type: 'ephemeral' }
			if (msg.cacheControl.ttl) cc.ttl = msg.cacheControl.ttl
			applyCacheControlToLastBlock(mapped, cc)
		}
		return mapped
	}

	private async mapMessageContent(msg: LLMMessage, context?: InferenceContext): Promise<AnthropicMessageParam> {
		switch (msg.role) {
			case 'tool': {
				const resolvedContent = await this.resolveContent(msg.content, context)
				const toolResult = this.mapToolResultContent(resolvedContent, msg.isError)
				toolResult.tool_use_id = msg.toolCallId
				return {
					role: 'user',
					content: [toolResult],
				}
			}
			case 'assistant': {
				const contentBlocks: AnthropicContentBlockParam[] = []
				// Thinking goes first — the API requires the block order the model produced, and
				// during tool use it requires the blocks to be there at all. All or nothing: a
				// partial sequence is rejected, so anything unrecognisable drops the whole set
				// rather than sending a truncated one.
				const thinking = msg.thinkingBlocks ?? []
				if (thinking.length > 0 && thinking.every(isEchoableThinkingBlock)) {
					contentBlocks.push(...thinking)
				} else if (thinking.length > 0) {
					this.logger?.warn('Dropping unrecognisable thinking blocks from an assistant message', { count: thinking.length })
				}
				if (msg.content) {
					contentBlocks.push({ type: 'text', text: msg.content })
				}
				if (msg.toolCalls?.length) {
					for (const tc of msg.toolCalls) {
						contentBlocks.push({
							type: 'tool_use',
							id: tc.id,
							name: tc.name,
							input: tc.input as Record<string, unknown>,
						})
					}
				}
				return {
					role: 'assistant',
					content: contentBlocks.length > 0 ? contentBlocks : [{ type: 'text', text: '' }],
				}
			}
			case 'system':
				return {
					role: 'user',
					content: [{ type: 'text', text: `[System] ${msg.content}` }],
				}
			case 'user': {
				if (Array.isArray(msg.content)) {
					const resolved = await this.resolveContent(msg.content, context)
					const blocks = this.mapUserContentItems(Array.isArray(resolved) ? resolved : [{ type: 'text', text: String(resolved) }])
					return { role: 'user', content: blocks }
				}
				return { role: 'user', content: msg.content }
			}
		}
	}

	/** Images by `file://` URL and stored documents, read into the bytes the API takes. */
	private async resolveContent(content: ToolResultContent, context?: InferenceContext): Promise<string | ResolvedContentItem[]> {
		return resolveDocuments(await this.imageProcessor.resolveContent(content, context?.fileStore), context?.fileStore)
	}

	private mapToolResultContent(content: string | ResolvedContentItem[], isError?: boolean): AnthropicToolResultBlockParam {
		if (typeof content === 'string') {
			const text = isError ? `[ERROR] ${content}` : content
			return {
				type: 'tool_result',
				tool_use_id: '', // will be set by caller context — but we set it in mapMessage
				content: text,
			}
		}

		const blocks = this.mapUserContentItems(content)
		return {
			type: 'tool_result',
			tool_use_id: '',
			content: blocks,
			is_error: isError,
		}
	}

	private mapUserContentItems(items: ResolvedContentItem[]): AnthropicUserContentBlockParam[] {
		return items.map((item): AnthropicUserContentBlockParam => {
			switch (item.type) {
				case 'text':
					return { type: 'text', text: item.text }
				case 'image_url':
					return this.mapImageContent(item.imageUrl.url)
				case 'document': {
					const { mediaType, data, filename } = item.document
					const block: AnthropicDocumentBlockParam = { type: 'document', source: { type: 'base64', media_type: mediaType, data } }
					if (filename !== undefined) block.title = filename
					return block
				}
				default: {
					const unsupported: never = item
					throw new Error(`Unsupported content item: ${JSON.stringify(unsupported)}`)
				}
			}
		})
	}

	private mapImageContent(url: string): AnthropicImageBlockParam {
		const dataUrlMatch = url.match(/^data:(image\/[^;]+);base64,(.+)$/)
		if (dataUrlMatch) {
			return {
				type: 'image',
				source: {
					type: 'base64',
					media_type: dataUrlMatch[1],
					data: dataUrlMatch[2],
				},
			}
		}
		return {
			type: 'image',
			source: {
				type: 'url',
				url,
			},
		}
	}

	// ============================================================================
	// Message alternation
	// ============================================================================

	private mergeConsecutiveMessages(messages: AnthropicMessageParam[]): AnthropicMessageParam[] {
		if (messages.length === 0) return []

		const result: AnthropicMessageParam[] = []
		for (const msg of messages) {
			const last = result[result.length - 1]
			if (last && last.role === msg.role) {
				// Merge content arrays
				const lastContent = this.normalizeContent(last.content)
				const msgContent = this.normalizeContent(msg.content)
				last.content = [...lastContent, ...msgContent]
			} else {
				result.push({ ...msg, content: this.normalizeContent(msg.content) })
			}
		}
		return result
	}

	private normalizeContent(content: AnthropicMessageParam['content']): AnthropicContentBlockParam[] {
		if (typeof content === 'string') {
			return [{ type: 'text', text: content }]
		}
		return [...content]
	}

	// ============================================================================
	// Response mapping
	// ============================================================================

	private mapStopReason(reason: string | null): InferenceResponse['finishReason'] {
		switch (reason) {
			case 'end_turn':
				return 'stop'
			case 'tool_use':
				return 'tool_calls'
			case 'max_tokens':
				return 'length'
			default:
				return 'stop'
		}
	}

	// ============================================================================
	// Cost calculation
	// ============================================================================

	private calculateCost(model: string, usage: AnthropicMessageResponse['usage']): number | undefined {
		const family = Object.keys(ANTHROPIC_PRICING).find((key) => model.includes(key))
		if (!family) return undefined
		const [inputPrice, outputPrice] = ANTHROPIC_PRICING[family]
		const perM = 1_000_000
		const inputCost = usage.input_tokens * inputPrice / perM
		const outputCost = usage.output_tokens * outputPrice / perM
		const cacheReadCost = (usage.cache_read_input_tokens ?? 0) * inputPrice * CACHE_READ_MULTIPLIER / perM
		const cacheWriteCost = (usage.cache_creation_input_tokens ?? 0) * inputPrice * CACHE_WRITE_MULTIPLIER / perM
		return inputCost + outputCost + cacheReadCost + cacheWriteCost
	}

	// ============================================================================
	// Error mapping
	// ============================================================================

	private mapHttpError(status: number, body: string, headers: Headers): LLMError {
		const { message, providerError } = parseProviderErrorBody(status, body, this.apiKey)

		if (status === 429) {
			return { type: 'rate_limit', message, retryAfterMs: retryAfterMs(headers), statusCode: status, providerError }
		}
		if (status === 400) {
			if (message.includes('max_tokens') || message.includes('too long') || message.includes('context') || message.includes('token')) {
				return { type: 'context_length', message, statusCode: status, providerError }
			}
			return { type: 'invalid_request', message, statusCode: status, providerError }
		}
		// 404: an unknown model; 413: a request too large. Both fail the same way every time.
		if (status === 401 || status === 404 || status === 413) {
			return { type: 'invalid_request', message, statusCode: status, providerError }
		}
		if (status === 529 || status >= 500) {
			return { type: 'server_error', message, statusCode: status, providerError }
		}
		return { type: 'server_error', message, statusCode: status, responseBody: body, providerError }
	}

}
