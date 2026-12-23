/**
 * LoggingLLMProvider - Wrapper that adds logging to any LLM provider
 */

import { AgentId } from '~/core/agents/schema.js'
import { generateLLMCallId, LLMCallId } from '~/core/llm/schema.js'
import { SessionId } from '~/core/sessions/schema.js'
import type { Logger } from '~/lib/logger/logger.js'
import type { Result } from '~/lib/utils/result.js'
import type { LLMLogger } from './logger.js'
import type {
	InferenceContext,
	InferenceRequest,
	InferenceResponse,
	LLMError,
	LLMProvider,
	ProviderHttpRequest,
	RawInferenceRequest,
} from './provider.js'

/**
 * Wraps an LLM provider to add request/response logging. A log that cannot be written never costs the caller the
 * answer, which is already paid for.
 */
export class LoggingLLMProvider implements LLMProvider {
	readonly name: string
	/** Sessions whose first failed write this process reported; the rest would only repeat it for every call. */
	private readonly reported = new Set<SessionId>()

	constructor(
		private readonly provider: LLMProvider,
		private readonly logger: LLMLogger,
		private readonly runtimeLogger?: Logger,
	) {
		this.name = provider.name
	}

	async inference(
		request: InferenceRequest,
		context?: InferenceContext,
	): Promise<Result<InferenceResponse, LLMError>> {
		// Without context, just pass through
		if (!context) {
			return this.provider.inference(request)
		}

		const startTime = Date.now()
		const sessionId = SessionId(context.sessionId)
		const agentId = AgentId(context.agentId)

		// Create call entry and notify caller of the call ID
		const planned = context.claimLLMCall?.()
		const callId = planned === undefined ? generateLLMCallId() : LLMCallId(planned.llmCallId)
		await this.writeLog(sessionId, () => this.logger.createCall(sessionId, agentId, request, { callId, retried: planned?.retried }))
		context.onLLMCallCreated?.(callId)

		const result = await this.provider.inference(request, context)
		const durationMs = Date.now() - startTime

		// Update call entry
		await this.writeLog(sessionId, () =>
			result.ok
				? this.logger.completeCall(sessionId, callId, result.value, durationMs)
				: this.logger.failCall(sessionId, callId, result.error, durationMs))

		return result
	}

	private async writeLog(sessionId: SessionId, write: () => Promise<unknown>): Promise<void> {
		try {
			await write()
		} catch (error) {
			if (this.reported.has(sessionId)) return
			this.reported.add(sessionId)
			this.runtimeLogger?.error(
				'The LLM call log cannot be written; the session goes on, but its log misses calls or shows them as running. This process does not report further failures of the session.',
				error instanceof Error ? error : new Error(String(error)),
				{ sessionId },
			)
		}
	}

	async buildHttpRequest(
		request: RawInferenceRequest,
		context?: InferenceContext,
	): Promise<ProviderHttpRequest> {
		if (!this.provider.buildHttpRequest) {
			throw new Error(`Provider ${this.provider.name} does not support buildHttpRequest`)
		}
		return this.provider.buildHttpRequest(request, context)
	}
}
