import { describe, expect, it } from 'bun:test'
import z from 'zod/v4'
import { agentEvents } from '~/core/agents/state.js'
import { MockLLMProvider } from '~/core/llm/mock.js'
import type { InferenceRequest } from '~/core/llm/provider.js'
import { selectPluginState } from '~/core/sessions/reducer.js'
import { ToolCallId } from '~/core/tools/schema.js'
import { createMultiAgentPreset, createTestPreset, TestHarness } from '~/testing/index.js'
import type { TestSession } from '~/testing/index.js'
import type { UploadsState } from './state.js'
import { uploadEvents } from './state.js'

// ============================================================================
// Helpers
// ============================================================================

/** Extract object value from ok Result — asserts result.ok at runtime and validates with schema. */
function okValue<T>(result: { ok: boolean; value?: unknown }, schema: z.ZodType<T>): T {
	expect(result.ok).toBe(true)
	if (!result.ok) throw new Error('Expected ok result')
	return schema.parse(result.value)
}

async function pauseEntryAgent(session: TestSession): Promise<void> {
	const entryAgentId = session.getEntryAgentId()
	if (!entryAgentId) throw new Error('Expected entry agent')
	await session.pauseAgent(entryAgentId, 'Keep upload pending for storage test')
}

/**
 * Consumption commits *after* `inference_completed` on purpose, so a crash in
 * the gap re-delivers the message instead of losing it. The agent therefore
 * reads idle a moment before the consumption events land, and asserting them
 * straight after `waitForIdle()` is a race that only loses under load.
 */
async function waitForEvents<T>(read: () => Promise<T[]>, expected: number, timeoutMs = 2_000): Promise<T[]> {
	const deadline = Date.now() + timeoutMs
	for (;;) {
		const events = await read()
		if (events.length >= expected || Date.now() >= deadline) return events
		await new Promise((resolve) => setTimeout(resolve, 5))
	}
}

const uploadResultSchema = z.object({
	uploadId: z.string(),
	status: z.enum(['ready', 'failed']),
	extractedContent: z.string().optional(),
})

const listPendingSchema = z.object({
	uploads: z.array(
		z.object({
			uploadId: z.string(),
			filename: z.string(),
			mimeType: z.string(),
			size: z.number(),
			status: z.string(),
			createdAt: z.number(),
		}).passthrough(),
	),
})

const loadAttachmentsSchema = z.object({
	attachments: z.array(
		z.object({
			uploadId: z.string(),
			filename: z.string(),
			mimeType: z.string(),
			size: z.number(),
			path: z.string(),
			extractedContent: z.string().optional(),
			derivedPaths: z.array(z.string()).optional(),
		}).passthrough(),
	),
})

// ============================================================================
// Tests
// ============================================================================

describe('uploads plugin', () => {
	// =========================================================================
	// upload method
	// =========================================================================

	describe('upload method', () => {
		it('upload valid file → attachment_uploaded event → upload in state', async () => {
			const harness = new TestHarness({
				presets: [createTestPreset()],
				llmProvider: MockLLMProvider.withFixedResponse({ content: 'Ok', toolCalls: [] }),
			})

			const session = await harness.createSession('test')
			const fileContent = Buffer.from('Hello, world!')

			const result = await session.callPluginMethod('uploads.upload', {
				sessionId: String(session.sessionId),
				filename: 'test.txt',
				mimeType: 'text/plain',
				size: fileContent.length,
				fileBuffer: fileContent,
			})

			const data = okValue(result, uploadResultSchema)
			expect(data).toMatchObject({ uploadId: expect.any(String), status: 'ready' })
			expect(data.extractedContent).toBeUndefined()

			const events = await session.getEventsByType(uploadEvents, 'attachment_uploaded')
			expect(events).toHaveLength(1)
			expect(events[0].filename).toBe('test.txt')
			expect(events[0].mimeType).toBe('text/plain')
			expect(events[0].status).toBe('ready')

			const uploads = selectPluginState<UploadsState>(session.state, 'uploads')
			expect(uploads).toBeDefined()
			if (!uploads) throw new Error('Expected uploads state')
			expect(uploads.pending).toHaveLength(1)
			expect(uploads.pending[0].filename).toBe('test.txt')

			await harness.shutdown()
		})

		// macOS sends the decomposed spelling; a model repeating that name back writes the composed
		// one, and the two are different byte strings. Whatever the agent is told the file is called
		// has to be what `open`/`cp` will find, so both the event and the state carry the stored form.
		it('a decomposed filename is stored and reported composed', async () => {
			const harness = new TestHarness({
				presets: [createTestPreset()],
				llmProvider: MockLLMProvider.withFixedResponse({ content: 'Ok', toolCalls: [] }),
			})

			const session = await harness.createSession('test')
			const fileContent = Buffer.from('Ahoj')
			const decomposed = 'Veronika Paulova\u0301.txt'.normalize('NFD')
			const composed = decomposed.normalize('NFC')
			expect(decomposed).not.toBe(composed)

			const result = await session.callPluginMethod('uploads.upload', {
				sessionId: String(session.sessionId),
				filename: decomposed,
				mimeType: 'text/plain',
				size: fileContent.length,
				fileBuffer: fileContent,
			})

			okValue(result, uploadResultSchema)

			const events = await session.getEventsByType(uploadEvents, 'attachment_uploaded')
			expect(events[0].filename).toBe(composed)

			const uploads = selectPluginState<UploadsState>(session.state, 'uploads')
			if (!uploads) throw new Error('Expected uploads state')
			expect(uploads.pending[0].filename).toBe(composed)

			await harness.shutdown()
		})

		it('upload file exceeding 10MB → error', async () => {
			const harness = new TestHarness({
				presets: [createTestPreset()],
				llmProvider: MockLLMProvider.withFixedResponse({ content: 'Ok', toolCalls: [] }),
			})

			const session = await harness.createSession('test')

			const result = await session.callPluginMethod('uploads.upload', {
				sessionId: String(session.sessionId),
				filename: 'huge.txt',
				mimeType: 'text/plain',
				size: 11 * 1024 * 1024, // 11MB
				fileBuffer: Buffer.from('tiny'),
			})

			expect(result.ok).toBe(false)
			if (!result.ok) {
				expect(result.error.message).toContain('File too large')
			}

			await harness.shutdown()
		})

		it('configured maxFileSize replaces the 10MB default', async () => {
			const harness = new TestHarness({
				presets: [createTestPreset()],
				llmProvider: MockLLMProvider.withFixedResponse({ content: 'Ok', toolCalls: [] }),
				uploadMaxFileSize: 20 * 1024 * 1024,
			})

			const session = await harness.createSession('test')
			const upload = (filename: string, size: number) =>
				session.callPluginMethod('uploads.upload', {
					sessionId: String(session.sessionId),
					filename,
					mimeType: 'text/plain',
					size,
					fileBuffer: Buffer.from('tiny'),
				})

			expect(okValue(await upload('medium.txt', 11 * 1024 * 1024), uploadResultSchema).status).toBe('ready')

			const tooLarge = await upload('huge.txt', 21 * 1024 * 1024)
			expect(tooLarge.ok).toBe(false)
			if (!tooLarge.ok) {
				expect(tooLarge.error.message).toContain('File too large: max 20MB')
			}

			await harness.shutdown()
		})

		it('upload unsupported MIME type → error', async () => {
			const harness = new TestHarness({
				presets: [createTestPreset()],
				llmProvider: MockLLMProvider.withFixedResponse({ content: 'Ok', toolCalls: [] }),
			})

			const session = await harness.createSession('test')

			const result = await session.callPluginMethod('uploads.upload', {
				sessionId: String(session.sessionId),
				filename: 'malware.exe',
				mimeType: 'application/x-msdownload',
				size: 11,
				fileBuffer: Buffer.from('binary data'),
			})

			expect(result.ok).toBe(false)
			if (!result.ok) {
				expect(result.error.message).toContain('Unsupported file type')
			}

			await harness.shutdown()
		})

		it.each([
			['clip.mp4', 'video/mp4'],
			['clip.webm', 'video/webm'],
		])('upload %s → ready', async (filename, mimeType) => {
			const harness = new TestHarness({
				presets: [createTestPreset()],
				llmProvider: MockLLMProvider.withFixedResponse({ content: 'Ok', toolCalls: [] }),
			})

			const session = await harness.createSession('test')
			const fileContent = Buffer.from('video bytes')

			const result = await session.callPluginMethod('uploads.upload', {
				sessionId: String(session.sessionId),
				filename,
				mimeType,
				size: fileContent.length,
				fileBuffer: fileContent,
			})

			expect(okValue(result, uploadResultSchema).status).toBe('ready')

			await harness.shutdown()
		})

		it('upload a video format other than mp4 or webm → error', async () => {
			const harness = new TestHarness({
				presets: [createTestPreset()],
				llmProvider: MockLLMProvider.withFixedResponse({ content: 'Ok', toolCalls: [] }),
			})

			const session = await harness.createSession('test')

			const result = await session.callPluginMethod('uploads.upload', {
				sessionId: String(session.sessionId),
				filename: 'clip.mov',
				mimeType: 'video/quicktime',
				size: 11,
				fileBuffer: Buffer.from('video bytes'),
			})

			expect(result.ok).toBe(false)
			if (!result.ok) {
				expect(result.error.message).toContain('Unsupported file type')
			}

			await harness.shutdown()
		})

		it('upload without preprocessor → extractedContent undefined', async () => {
			const harness = new TestHarness({
				presets: [createTestPreset()],
				llmProvider: MockLLMProvider.withFixedResponse({ content: 'Ok', toolCalls: [] }),
			})

			const session = await harness.createSession('test')
			const fileContent = Buffer.from('plain text content')

			const result = await session.callPluginMethod('uploads.upload', {
				sessionId: String(session.sessionId),
				filename: 'doc.txt',
				mimeType: 'text/plain',
				size: fileContent.length,
				fileBuffer: fileContent,
			})

			const data = okValue(result, uploadResultSchema)
			expect(data.extractedContent).toBeUndefined()
			expect(data.status).toBe('ready')

			await harness.shutdown()
		})
	})

	// =========================================================================
	// dequeue
	// =========================================================================

	describe('dequeue', () => {
		it('a ready upload does not wake the idle agent; it reaches the agent with the next user message', async () => {
			const harness = new TestHarness({
				presets: [createTestPreset()],
				llmProvider: MockLLMProvider.withFixedResponse({ content: 'Got it', toolCalls: [] }),
			})

			const session = await harness.createSession('test')
			const fileContent = Buffer.from('Important document')

			const result = await session.callPluginMethod('uploads.upload', {
				sessionId: String(session.sessionId),
				filename: 'doc.txt',
				mimeType: 'text/plain',
				size: fileContent.length,
				fileBuffer: fileContent,
			})
			expect(okValue(result, uploadResultSchema).status).toBe('ready')

			// A client enables Send once the upload is ready; the user types the text after that.
			await new Promise((resolve) => setTimeout(resolve, 25))
			await session.waitForIdle()
			expect(harness.llmProvider.getCallCount()).toBe(0)

			await session.sendAndWaitForIdle('Put this document on the about page')
			expect(harness.llmProvider.getCallCount()).toBe(1)

			const lastRequest = harness.llmProvider.getLastRequest()
			if (!lastRequest) throw new Error('Expected lastRequest')
			const userContents = lastRequest.messages
				.filter((m) => m.role === 'user')
				.map((m) => typeof m.content === 'string' ? m.content : '')
			expect(userContents.some((content) => content.includes('Put this document on the about page'))).toBe(true)
			const attachmentMessage = userContents.find((content) => content.includes('<attachment'))
			expect(attachmentMessage).toContain('filename="doc.txt"')
			expect(attachmentMessage).toContain('type="text/plain"')

			const consumedEvents = await waitForEvents(() => session.getEventsByType(agentEvents, 'agent_input_consumed'), 1)
			expect(consumedEvents).toHaveLength(1)
			expect(consumedEvents[0].sourcePlugins).toContain('uploads')

			await harness.shutdown()
		})

		it('several uploads reach the agent in one inference and one consumption event with the next message', async () => {
			const harness = new TestHarness({
				presets: [createTestPreset()],
				llmProvider: MockLLMProvider.withFixedResponse({ content: 'Got it', toolCalls: [] }),
			})

			const session = await harness.createSession('test')
			const filenames = ['one.txt', 'two.txt', 'three.txt']
			await Promise.all(filenames.map((filename) => {
				const fileContent = Buffer.from(`Content of ${filename}`)
				return session.callPluginMethod('uploads.upload', {
					sessionId: String(session.sessionId),
					filename,
					mimeType: 'text/plain',
					size: fileContent.length,
					fileBuffer: fileContent,
				})
			}))

			await new Promise((resolve) => setTimeout(resolve, 25))
			expect(harness.llmProvider.getCallCount()).toBe(0)

			await session.sendAndWaitForIdle('Use these files')
			expect(harness.llmProvider.getCallCount()).toBe(1)

			const lastRequest = harness.llmProvider.getLastRequest()
			expect(lastRequest).toBeDefined()
			const requestText = lastRequest?.messages
				.map((message) => typeof message.content === 'string' ? message.content : '')
				.join('\n') ?? ''
			for (const filename of filenames) {
				expect(requestText).toContain(`filename="${filename}"`)
			}

			const consumedEvents = await waitForEvents(() => session.getEventsByType(uploadEvents, 'attachments_consumed'), 1)
			expect(consumedEvents).toHaveLength(1)
			expect(consumedEvents[0].uploadIds).toHaveLength(3)

			const uploadsAfter = selectPluginState<UploadsState>(session.state, 'uploads')
			expect(uploadsAfter).toBeDefined()
			if (!uploadsAfter) throw new Error('Expected uploads state')
			expect(uploadsAfter.pending).toHaveLength(0)

			await harness.shutdown()
		})

		it('neither a sub-agent nor a turn woken by its report takes the upload before the user writes', async () => {
			const orchestratorRequests: InferenceRequest[] = []
			const workerRequests: InferenceRequest[] = []
			const { promise: workerStarted, resolve: markWorkerStarted } = Promise.withResolvers<void>()
			const { promise: workerGate, resolve: releaseWorker } = Promise.withResolvers<void>()
			const harness = new TestHarness({
				presets: [createMultiAgentPreset([
					{ name: 'worker', system: 'Worker agent.', tools: [], agents: [] },
				], { orchestratorSystem: 'Orchestrator agent.' })],
				mockHandler: async (request) => {
					if (request.systemPrompt.includes('Orchestrator')) {
						orchestratorRequests.push(request)
						if (orchestratorRequests.length === 1) {
							return {
								content: null,
								toolCalls: [{ id: ToolCallId('tc1'), name: 'start_worker', input: { message: 'Long task' } }],
								finishReason: 'stop',
								metrics: MockLLMProvider.defaultMetrics(),
							}
						}
						return { content: 'noted', toolCalls: [], finishReason: 'stop', metrics: MockLLMProvider.defaultMetrics() }
					}
					workerRequests.push(request)
					if (workerRequests.length === 1) {
						markWorkerStarted()
						await workerGate
						// A tool call gives the worker a second inference after the upload is ready.
						return {
							content: null,
							toolCalls: [{ id: ToolCallId('tc2'), name: 'send_message', input: { to: 'parent', message: 'progress' } }],
							finishReason: 'stop',
							metrics: MockLLMProvider.defaultMetrics(),
						}
					}
					return { content: 'done', toolCalls: [], finishReason: 'stop', metrics: MockLLMProvider.defaultMetrics() }
				},
			})

			const session = await harness.createSession('test')
			await session.sendMessage('Start')
			await workerStarted

			const fileContent = Buffer.from('logo bytes')
			await session.callPluginMethod('uploads.upload', {
				sessionId: String(session.sessionId),
				filename: 'logo.txt',
				mimeType: 'text/plain',
				size: fileContent.length,
				fileBuffer: fileContent,
			})
			releaseWorker()
			await session.waitForIdle()
			expect(workerRequests.length).toBeGreaterThanOrEqual(2)

			await session.sendAndWaitForIdle('Use this logo')

			const hasAttachment = (request: InferenceRequest) =>
				request.messages.some((m) => typeof m.content === 'string' && m.content.includes('<attachment'))
			expect(workerRequests.some(hasAttachment)).toBe(false)
			// The worker's report woke the orchestrator before the user wrote; that turn must not take the file.
			expect(orchestratorRequests.length).toBeGreaterThanOrEqual(4)
			expect(orchestratorRequests.slice(0, -1).some(hasAttachment)).toBe(false)
			const answering = orchestratorRequests.at(-1)
			if (!answering) throw new Error('Expected the orchestrator to answer the user')
			expect(answering.messages.some((m) => typeof m.content === 'string' && m.content.includes('Use this logo'))).toBe(true)
			expect(hasAttachment(answering)).toBe(true)

			await harness.shutdown()
		})

		it('a user message addressed to a sub-agent does not take the upload', async () => {
			const harness = new TestHarness({
				presets: [createMultiAgentPreset([
					{ name: 'worker', system: 'Worker agent.', tools: [], agents: [] },
				], { orchestratorSystem: 'Orchestrator agent.' })],
				mockHandler: (request) => {
					const startsWorker = request.systemPrompt.includes('Orchestrator')
						&& request.messages.some((m) => typeof m.content === 'string' && m.content.includes('Start'))
						&& !request.messages.some((m) => m.role === 'assistant')
					return startsWorker
						? {
								content: null,
								toolCalls: [{ id: ToolCallId('tc1'), name: 'start_worker', input: { message: 'Task' } }],
								finishReason: 'stop',
								metrics: MockLLMProvider.defaultMetrics(),
							}
						: { content: 'ok', toolCalls: [], finishReason: 'stop', metrics: MockLLMProvider.defaultMetrics() }
				},
			})

			const session = await harness.createSession('test')
			await session.sendAndWaitForIdle('Start')
			const workerId = [...session.state.agents.keys()].find((agentId) => agentId !== session.getEntryAgentId())
			if (!workerId) throw new Error('Expected the worker')

			const fileContent = Buffer.from('logo bytes')
			await session.callPluginMethod('uploads.upload', {
				sessionId: String(session.sessionId),
				filename: 'logo.txt',
				mimeType: 'text/plain',
				size: fileContent.length,
				fileBuffer: fileContent,
			})
			const callsBefore = harness.llmProvider.getCallCount()
			await session.sendMessageToAgent(workerId, 'Note for the worker')
			await session.waitForIdle()

			const hasAttachment = (request: InferenceRequest) =>
				request.messages.some((m) => typeof m.content === 'string' && m.content.includes('<attachment'))
			const after = harness.llmProvider.getCallHistory().slice(callsBefore)
			expect(after.length).toBeGreaterThanOrEqual(1)
			expect(after.some(hasAttachment)).toBe(false)
			expect(session.getPluginState<UploadsState>('uploads')?.pending).toHaveLength(1)

			await harness.shutdown()
		})

		it('a ready upload goes out with the answer to an ask_user question', async () => {
			const harness = new TestHarness({
				presets: [createTestPreset()],
				llmProvider: MockLLMProvider.withSequence([
					{ toolCalls: [{ id: ToolCallId('tc1'), name: 'ask_user', input: { question: 'Which logo?', inputType: 'text' } }] },
					{ content: 'Waiting for the answer', toolCalls: [] },
					{ content: 'Got the logo', toolCalls: [] },
				]),
			})

			const session = await harness.createSession('test')
			await session.sendAndWaitForIdle('Change the logo')
			const asked = z.object({ questionId: z.string() }).passthrough().parse(harness.notifications.getByType('user-chat', 'askUser')[0]?.payload)
			const entryAgentId = session.getEntryAgentId()
			if (!entryAgentId) throw new Error('Expected entry agent')

			const fileContent = Buffer.from('logo bytes')
			await session.callPluginMethod('uploads.upload', {
				sessionId: String(session.sessionId),
				filename: 'logo.txt',
				mimeType: 'text/plain',
				size: fileContent.length,
				fileBuffer: fileContent,
			})
			await new Promise((resolve) => setTimeout(resolve, 25))
			expect(harness.llmProvider.getCallCount()).toBe(2)

			await session.answerQuestion(entryAgentId, asked.questionId, 'This one')
			await session.waitForIdle()
			expect(harness.llmProvider.getCallCount()).toBe(3)
			const answering = harness.llmProvider.getLastRequest()
			const contents = answering?.messages.map((m) => typeof m.content === 'string' ? m.content : '') ?? []
			expect(contents.some((content) => content.includes('This one'))).toBe(true)
			expect(contents.some((content) => content.includes('<attachment'))).toBe(true)

			await harness.shutdown()
		})

		it('upload does not wake a paused agent', async () => {
			const harness = new TestHarness({
				presets: [createTestPreset()],
				llmProvider: MockLLMProvider.withFixedResponse({ content: 'Got it', toolCalls: [] }),
			})

			const session = await harness.createSession('test')
			const entryAgentId = session.getEntryAgentId()
			if (!entryAgentId) throw new Error('Expected entry agent')
			await session.pauseAgent(entryAgentId, 'Paused by user')

			const fileContent = Buffer.from('Wait until resume')
			await session.callPluginMethod('uploads.upload', {
				sessionId: String(session.sessionId),
				filename: 'paused.txt',
				mimeType: 'text/plain',
				size: fileContent.length,
				fileBuffer: fileContent,
			})

			await new Promise((resolve) => setTimeout(resolve, 25))
			expect(harness.llmProvider.getCallCount()).toBe(0)
			expect(session.state.agents.get(entryAgentId)?.status).toBe('paused')

			const uploads = selectPluginState<UploadsState>(session.state, 'uploads')
			expect(uploads?.pending).toHaveLength(1)

			await harness.shutdown()
		})
	})

	// =========================================================================
	// listPending
	// =========================================================================

	describe('listPending', () => {
		it('list pending uploads → returns pending files', async () => {
			const harness = new TestHarness({
				presets: [createTestPreset()],
				llmProvider: MockLLMProvider.withFixedResponse({ content: 'Ok', toolCalls: [] }),
			})

			const session = await harness.createSession('test')
			await pauseEntryAgent(session)

			await session.callPluginMethod('uploads.upload', {
				sessionId: String(session.sessionId),
				filename: 'file1.txt',
				mimeType: 'text/plain',
				size: 5,
				fileBuffer: Buffer.from('hello'),
			})
			await session.callPluginMethod('uploads.upload', {
				sessionId: String(session.sessionId),
				filename: 'file2.txt',
				mimeType: 'text/markdown',
				size: 5,
				fileBuffer: Buffer.from('world'),
			})

			const data = okValue(
				await session.callPluginMethod('uploads.listPending', {
					sessionId: String(session.sessionId),
				}),
				listPendingSchema,
			)

			expect(data.uploads).toHaveLength(2)
			expect(data.uploads).toEqual(expect.arrayContaining([
				expect.objectContaining({ filename: 'file1.txt' }),
				expect.objectContaining({ filename: 'file2.txt' }),
			]))

			await harness.shutdown()
		})

		it('used uploads not listed', async () => {
			const harness = new TestHarness({
				presets: [createTestPreset()],
				llmProvider: MockLLMProvider.withFixedResponse({ content: 'Ok', toolCalls: [] }),
			})

			const session = await harness.createSession('test')
			await pauseEntryAgent(session)

			const uploadData = okValue(
				await session.callPluginMethod('uploads.upload', {
					sessionId: String(session.sessionId),
					filename: 'used.txt',
					mimeType: 'text/plain',
					size: 4,
					fileBuffer: Buffer.from('data'),
				}),
				uploadResultSchema,
			)

			await session.callPluginMethod('uploads.markUsed', {
				sessionId: String(session.sessionId),
				uploadIds: [uploadData.uploadId],
				messageId: 'msg-1',
			})

			const listData = okValue(
				await session.callPluginMethod('uploads.listPending', {
					sessionId: String(session.sessionId),
				}),
				listPendingSchema,
			)
			expect(listData.uploads).toHaveLength(0)

			await harness.shutdown()
		})

		it('deleted uploads not listed', async () => {
			const harness = new TestHarness({
				presets: [createTestPreset()],
				llmProvider: MockLLMProvider.withFixedResponse({ content: 'Ok', toolCalls: [] }),
			})

			const session = await harness.createSession('test')
			await pauseEntryAgent(session)

			const uploadData = okValue(
				await session.callPluginMethod('uploads.upload', {
					sessionId: String(session.sessionId),
					filename: 'deleteme.txt',
					mimeType: 'text/plain',
					size: 4,
					fileBuffer: Buffer.from('data'),
				}),
				uploadResultSchema,
			)

			await session.callPluginMethod('uploads.delete', {
				sessionId: String(session.sessionId),
				uploadId: uploadData.uploadId,
			})

			const listData = okValue(
				await session.callPluginMethod('uploads.listPending', {
					sessionId: String(session.sessionId),
				}),
				listPendingSchema,
			)
			expect(listData.uploads).toHaveLength(0)

			await harness.shutdown()
		})
	})

	// =========================================================================
	// Uploads queued with a sent message
	// =========================================================================

	describe('uploads queued with a sent message', () => {
		const uploadText = async (session: TestSession, filename: string) =>
			okValue(
				await session.callPluginMethod('uploads.upload', {
					sessionId: String(session.sessionId),
					filename,
					mimeType: 'text/plain',
					size: 4,
					fileBuffer: Buffer.from('data'),
				}),
				uploadResultSchema,
			).uploadId

		const listedIds = async (session: TestSession) =>
			okValue(await session.callPluginMethod('uploads.listPending', { sessionId: String(session.sessionId) }), listPendingSchema)
				.uploads.map((upload) => upload.uploadId)

		const deleteUpload = (session: TestSession, uploadId: string) =>
			session.callPluginMethod('uploads.delete', { sessionId: String(session.sessionId), uploadId })

		it('a message sent while the agent is mid-turn takes its upload out of listPending and delete until it is delivered', async () => {
			const { promise: firstTurnStarted, resolve: markFirstTurnStarted } = Promise.withResolvers<void>()
			const { promise: firstTurnGate, resolve: releaseFirstTurn } = Promise.withResolvers<void>()
			const { promise: secondTurnStarted, resolve: markSecondTurnStarted } = Promise.withResolvers<void>()
			const { promise: secondTurnGate, resolve: releaseSecondTurn } = Promise.withResolvers<void>()
			const requests: InferenceRequest[] = []
			const harness = new TestHarness({
				presets: [createTestPreset()],
				mockHandler: async (request) => {
					requests.push(request)
					if (requests.length === 1) {
						markFirstTurnStarted()
						await firstTurnGate
					}
					if (requests.length === 2) {
						markSecondTurnStarted()
						await secondTurnGate
					}
					return { content: 'ok', toolCalls: [], finishReason: 'stop', metrics: MockLLMProvider.defaultMetrics() }
				},
			})

			const session = await harness.createSession('test')
			await session.sendMessage('Start')
			await firstTurnStarted

			const uploadId = await uploadText(session, 'logo.txt')
			expect(await listedIds(session)).toEqual([uploadId])
			await session.sendMessage('Use this logo')

			// A reload now must not restore the file into the composer, nor may removing it there drop it from the sent message.
			expect(await listedIds(session)).toEqual([])
			const deleteResult = await deleteUpload(session, uploadId)
			expect(deleteResult.ok).toBe(false)
			if (!deleteResult.ok) expect(deleteResult.error.message).toContain('Cannot delete')

			// The first turn commits while the message carrying the file still waits: the claim holds.
			releaseFirstTurn()
			await secondTurnStarted
			expect(await listedIds(session)).toEqual([])
			expect((await deleteUpload(session, uploadId)).ok).toBe(false)

			releaseSecondTurn()
			await session.waitForIdle()
			const answering = requests.at(-1)
			const contents = answering?.messages.map((m) => typeof m.content === 'string' ? m.content : '') ?? []
			expect(contents.some((content) => content.includes('Use this logo'))).toBe(true)
			expect(contents.some((content) => content.includes('filename="logo.txt"'))).toBe(true)
			const consumed = await waitForEvents(() => session.getEventsByType(uploadEvents, 'attachments_consumed'), 1)
			expect(consumed.flatMap((event) => event.uploadIds.map(String))).toEqual([uploadId])
			expect(await listedIds(session)).toEqual([])

			await harness.shutdown()
		})

		it('an answer to an ask_user question claims the upload like a message', async () => {
			const harness = new TestHarness({
				presets: [createTestPreset()],
				llmProvider: MockLLMProvider.withSequence([
					{ toolCalls: [{ id: ToolCallId('tc1'), name: 'ask_user', input: { question: 'Which logo?', inputType: 'text' } }] },
					{ content: 'Waiting for the answer', toolCalls: [] },
					{ content: 'Got the logo', toolCalls: [] },
				]),
			})

			const session = await harness.createSession('test')
			await session.sendAndWaitForIdle('Change the logo')
			const asked = z.object({ questionId: z.string() }).passthrough().parse(harness.notifications.getByType('user-chat', 'askUser')[0]?.payload)
			const entryAgentId = session.getEntryAgentId()
			if (!entryAgentId) throw new Error('Expected entry agent')
			await pauseEntryAgent(session)

			const uploadId = await uploadText(session, 'logo.txt')
			await session.answerQuestion(entryAgentId, asked.questionId, 'This one')

			expect(await listedIds(session)).toEqual([])
			expect((await deleteUpload(session, uploadId)).ok).toBe(false)

			await harness.shutdown()
		})

		it('an upload that becomes ready after the message was sent stays listed and deletable', async () => {
			const harness = new TestHarness({
				presets: [createTestPreset()],
				llmProvider: MockLLMProvider.withFixedResponse({ content: 'Ok', toolCalls: [] }),
			})

			const session = await harness.createSession('test')
			await pauseEntryAgent(session)
			const sent = await uploadText(session, 'sent.txt')
			await session.sendMessage('Use this file')
			const later = await uploadText(session, 'later.txt')

			expect(await listedIds(session)).toEqual([later])
			expect((await deleteUpload(session, later)).ok).toBe(true)
			expect((await deleteUpload(session, sent)).ok).toBe(false)

			await harness.shutdown()
		})

		it('a host note that waits for the next turn does not claim the upload', async () => {
			const harness = new TestHarness({
				presets: [createTestPreset()],
				llmProvider: MockLLMProvider.withFixedResponse({ content: 'Ok', toolCalls: [] }),
			})

			const session = await harness.createSession('test')
			await pauseEntryAgent(session)
			const uploadId = await uploadText(session, 'draft.txt')
			const noted = await session.callPluginMethod('user-chat.sendMessage', {
				sessionId: String(session.sessionId),
				content: 'Host note',
				schedule: false,
			})
			expect(noted.ok).toBe(true)

			expect(await listedIds(session)).toEqual([uploadId])
			expect((await deleteUpload(session, uploadId)).ok).toBe(true)

			await harness.shutdown()
		})

		it('a message addressed to a sub-agent does not claim the upload', async () => {
			const harness = new TestHarness({
				presets: [createMultiAgentPreset([
					{ name: 'worker', system: 'Worker agent.', tools: [], agents: [] },
				], { orchestratorSystem: 'Orchestrator agent.' })],
				mockHandler: (request) => {
					const startsWorker = request.systemPrompt.includes('Orchestrator')
						&& request.messages.some((m) => typeof m.content === 'string' && m.content.includes('Start'))
						&& !request.messages.some((m) => m.role === 'assistant')
					return startsWorker
						? {
								content: null,
								toolCalls: [{ id: ToolCallId('tc1'), name: 'start_worker', input: { message: 'Task' } }],
								finishReason: 'stop',
								metrics: MockLLMProvider.defaultMetrics(),
							}
						: { content: 'ok', toolCalls: [], finishReason: 'stop', metrics: MockLLMProvider.defaultMetrics() }
				},
			})

			const session = await harness.createSession('test')
			await session.sendAndWaitForIdle('Start')
			const workerId = [...session.state.agents.keys()].find((agentId) => agentId !== session.getEntryAgentId())
			if (!workerId) throw new Error('Expected the worker')

			const uploadId = await uploadText(session, 'logo.txt')
			await session.sendMessageToAgent(workerId, 'Note for the worker')
			await session.waitForIdle()

			expect(await listedIds(session)).toEqual([uploadId])
			expect((await deleteUpload(session, uploadId)).ok).toBe(true)

			await harness.shutdown()
		})
	})

	// =========================================================================
	// delete
	// =========================================================================

	describe('delete', () => {
		it('delete unused upload → marked as deleted', async () => {
			const harness = new TestHarness({
				presets: [createTestPreset()],
				llmProvider: MockLLMProvider.withFixedResponse({ content: 'Ok', toolCalls: [] }),
			})

			const session = await harness.createSession('test')
			await pauseEntryAgent(session)

			const uploadData = okValue(
				await session.callPluginMethod('uploads.upload', {
					sessionId: String(session.sessionId),
					filename: 'todelete.txt',
					mimeType: 'text/plain',
					size: 4,
					fileBuffer: Buffer.from('data'),
				}),
				uploadResultSchema,
			)

			const deleteResult = await session.callPluginMethod('uploads.delete', {
				sessionId: String(session.sessionId),
				uploadId: uploadData.uploadId,
			})
			expect(deleteResult.ok).toBe(true)

			const listData = okValue(
				await session.callPluginMethod('uploads.listPending', {
					sessionId: String(session.sessionId),
				}),
				listPendingSchema,
			)
			expect(listData.uploads).toHaveLength(0)

			await harness.shutdown()
		})

		it('delete used upload → error', async () => {
			const harness = new TestHarness({
				presets: [createTestPreset()],
				llmProvider: MockLLMProvider.withFixedResponse({ content: 'Ok', toolCalls: [] }),
			})

			const session = await harness.createSession('test')
			await pauseEntryAgent(session)

			const uploadData = okValue(
				await session.callPluginMethod('uploads.upload', {
					sessionId: String(session.sessionId),
					filename: 'used.txt',
					mimeType: 'text/plain',
					size: 4,
					fileBuffer: Buffer.from('data'),
				}),
				uploadResultSchema,
			)

			await session.callPluginMethod('uploads.markUsed', {
				sessionId: String(session.sessionId),
				uploadIds: [uploadData.uploadId],
				messageId: 'msg-1',
			})

			const deleteResult = await session.callPluginMethod('uploads.delete', {
				sessionId: String(session.sessionId),
				uploadId: uploadData.uploadId,
			})

			expect(deleteResult.ok).toBe(false)
			if (!deleteResult.ok) {
				expect(deleteResult.error.message).toContain('Cannot delete')
			}

			await harness.shutdown()
		})

		it('delete non-existent upload → error', async () => {
			const harness = new TestHarness({
				presets: [createTestPreset()],
				llmProvider: MockLLMProvider.withFixedResponse({ content: 'Ok', toolCalls: [] }),
			})

			const session = await harness.createSession('test')

			const deleteResult = await session.callPluginMethod('uploads.delete', {
				sessionId: String(session.sessionId),
				uploadId: 'nonexistent-id',
			})

			expect(deleteResult.ok).toBe(false)
			if (!deleteResult.ok) {
				expect(deleteResult.error.message).toContain('Upload not found')
			}

			await harness.shutdown()
		})
	})

	// =========================================================================
	// markUsed
	// =========================================================================

	describe('markUsed', () => {
		it('mark uploads as used → no longer listed in pending', async () => {
			const harness = new TestHarness({
				presets: [createTestPreset()],
				llmProvider: MockLLMProvider.withFixedResponse({ content: 'Ok', toolCalls: [] }),
			})

			const session = await harness.createSession('test')
			await pauseEntryAgent(session)

			const uploadData = okValue(
				await session.callPluginMethod('uploads.upload', {
					sessionId: String(session.sessionId),
					filename: 'mark.txt',
					mimeType: 'text/plain',
					size: 4,
					fileBuffer: Buffer.from('data'),
				}),
				uploadResultSchema,
			)

			const markResult = await session.callPluginMethod('uploads.markUsed', {
				sessionId: String(session.sessionId),
				uploadIds: [uploadData.uploadId],
				messageId: 'msg-42',
			})
			expect(markResult.ok).toBe(true)

			const listData = okValue(
				await session.callPluginMethod('uploads.listPending', {
					sessionId: String(session.sessionId),
				}),
				listPendingSchema,
			)
			expect(listData.uploads).toHaveLength(0)

			await harness.shutdown()
		})
	})

	// =========================================================================
	// loadAttachments
	// =========================================================================

	describe('loadAttachments', () => {
		it('load valid upload → returns attachment data', async () => {
			const harness = new TestHarness({
				presets: [createTestPreset()],
				llmProvider: MockLLMProvider.withFixedResponse({ content: 'Ok', toolCalls: [] }),
			})

			const session = await harness.createSession('test')

			const uploadData = okValue(
				await session.callPluginMethod('uploads.upload', {
					sessionId: String(session.sessionId),
					filename: 'load.txt',
					mimeType: 'text/plain',
					size: 11,
					fileBuffer: Buffer.from('hello world'),
				}),
				uploadResultSchema,
			)

			const data = okValue(
				await session.callPluginMethod('uploads.loadAttachments', {
					sessionId: String(session.sessionId),
					uploadIds: [uploadData.uploadId],
				}),
				loadAttachmentsSchema,
			)

			expect(data.attachments).toHaveLength(1)
			expect(data.attachments).toEqual([
				expect.objectContaining({
					filename: 'load.txt',
					mimeType: 'text/plain',
					size: 11,
					path: expect.any(String),
				}),
			])

			await harness.shutdown()
		})

		it('load non-existent upload → error', async () => {
			const harness = new TestHarness({
				presets: [createTestPreset()],
				llmProvider: MockLLMProvider.withFixedResponse({ content: 'Ok', toolCalls: [] }),
			})

			const session = await harness.createSession('test')

			const loadResult = await session.callPluginMethod('uploads.loadAttachments', {
				sessionId: String(session.sessionId),
				uploadIds: ['nonexistent-id'],
			})

			expect(loadResult.ok).toBe(false)
			if (!loadResult.ok) {
				expect(loadResult.error.message).toContain('Upload not found')
			}

			await harness.shutdown()
		})

		it('load upload with non-matching sessionId → Upload not found', async () => {
			const harness = new TestHarness({
				presets: [createTestPreset()],
				llmProvider: MockLLMProvider.withFixedResponse({ content: 'Ok', toolCalls: [] }),
			})

			const session = await harness.createSession('test')

			const uploadData = okValue(
				await session.callPluginMethod('uploads.upload', {
					sessionId: String(session.sessionId),
					filename: 'owned.txt',
					mimeType: 'text/plain',
					size: 4,
					fileBuffer: Buffer.from('data'),
				}),
				uploadResultSchema,
			)

			// The file is stored under the real sessionId path, so passing a
			// different sessionId means meta.json won't be found at all.
			const loadResult = await session.callPluginMethod('uploads.loadAttachments', {
				sessionId: 'wrong-session-id',
				uploadIds: [uploadData.uploadId],
			})

			expect(loadResult.ok).toBe(false)
			if (!loadResult.ok) {
				expect(loadResult.error.message).toContain('Upload not found')
			}

			await harness.shutdown()
		})

		// =========================================================================
		// uploadAsync method
		// =========================================================================

		it('uploadAsync returns processing, then the ready upload waits for the next user message', async () => {
			const harness = new TestHarness({
				presets: [createTestPreset()],
				llmProvider: MockLLMProvider.withFixedResponse({ content: 'Ok', toolCalls: [] }),
			})

			const session = await harness.createSession('test')
			const fileContent = Buffer.from('Hello, async world!')

			const result = await session.callPluginMethod('uploads.uploadAsync', {
				sessionId: String(session.sessionId),
				filename: 'async.txt',
				mimeType: 'text/plain',
				size: fileContent.length,
				fileBuffer: fileContent,
			})

			const data = okValue(
				result,
				z.object({ uploadId: z.string(), status: z.enum(['processing']) }),
			)
			expect(data.status).toBe('processing')

			// Wait for the terminal statusChanged notification (ready or failed).
			const terminal = await harness.notifications.waitFor((n) => {
				if (n.pluginName !== 'uploads' || n.type !== 'uploadStatusChanged') return false
				const p = n.payload as { uploadId: string; status: string }
				return p.uploadId === data.uploadId && (p.status === 'ready' || p.status === 'failed')
			})
			expect((terminal.payload as { status: string }).status).toBe('ready')

			// Two attachment_uploaded events were emitted: processing → ready.
			const events = await session.getEventsByType(uploadEvents, 'attachment_uploaded')
			const own = events.filter((e) => String(e.uploadId) === data.uploadId)
			expect(own).toHaveLength(2)
			expect(own[0].status).toBe('processing')
			expect(own[1].status).toBe('ready')

			await new Promise((resolve) => setTimeout(resolve, 25))
			expect(harness.llmProvider.getCallCount()).toBe(0)

			await session.sendAndWaitForIdle('Here is the file')
			expect(harness.llmProvider.getCallCount()).toBe(1)

			// The ready upload was delivered and consumed with the message.
			const uploads = selectPluginState<UploadsState>(session.state, 'uploads')
			if (!uploads) throw new Error('Expected uploads state')
			expect(uploads.pending).toHaveLength(0)

			// First notification was processing.
			const all = harness.notifications.getByType('uploads', 'uploadStatusChanged')
			expect(all.length).toBeGreaterThanOrEqual(2)
			expect((all[0]?.payload as { status: string }).status).toBe('processing')

			await harness.shutdown()
		})

		it('uploadAsync rejects oversize file synchronously (no event)', async () => {
			const harness = new TestHarness({
				presets: [createTestPreset()],
				llmProvider: MockLLMProvider.withFixedResponse({ content: 'Ok', toolCalls: [] }),
			})

			const session = await harness.createSession('test')

			const result = await session.callPluginMethod('uploads.uploadAsync', {
				sessionId: String(session.sessionId),
				filename: 'huge.txt',
				mimeType: 'text/plain',
				size: 11 * 1024 * 1024,
				fileBuffer: Buffer.from('tiny'),
			})

			expect(result.ok).toBe(false)
			if (!result.ok) {
				expect(result.error.message).toContain('File too large')
			}

			const events = await session.getEventsByType(uploadEvents, 'attachment_uploaded')
			expect(events).toHaveLength(0)

			await harness.shutdown()
		})

		it('uploadAsync — listPending exposes processing then ready', async () => {
			const harness = new TestHarness({
				presets: [createTestPreset()],
				llmProvider: MockLLMProvider.withFixedResponse({ content: 'Ok', toolCalls: [] }),
			})

			const session = await harness.createSession('test')
			await pauseEntryAgent(session)

			const result = await session.callPluginMethod('uploads.uploadAsync', {
				sessionId: String(session.sessionId),
				filename: 'list-async.txt',
				mimeType: 'text/plain',
				size: 4,
				fileBuffer: Buffer.from('data'),
			})

			const data = okValue(
				result,
				z.object({ uploadId: z.string(), status: z.enum(['processing']) }),
			)

			// Wait for terminal notification so the second meta.json write has landed.
			await harness.notifications.waitFor((n) => {
				if (n.pluginName !== 'uploads' || n.type !== 'uploadStatusChanged') return false
				const p = n.payload as { uploadId: string; status: string }
				return p.uploadId === data.uploadId && p.status === 'ready'
			})

			const listResult = await session.callPluginMethod('uploads.listPending', {
				sessionId: String(session.sessionId),
			})
			const list = okValue(listResult, listPendingSchema)
			const ours = list.uploads.find((u) => u.uploadId === data.uploadId)
			expect(ours).toBeDefined()
			expect(ours?.status).toBe('ready')

			await harness.shutdown()
		})

		it('load deleted upload → error (not ready)', async () => {
			const harness = new TestHarness({
				presets: [createTestPreset()],
				llmProvider: MockLLMProvider.withFixedResponse({ content: 'Ok', toolCalls: [] }),
			})

			const session = await harness.createSession('test')
			await pauseEntryAgent(session)

			const uploadData = okValue(
				await session.callPluginMethod('uploads.upload', {
					sessionId: String(session.sessionId),
					filename: 'notready.txt',
					mimeType: 'text/plain',
					size: 4,
					fileBuffer: Buffer.from('data'),
				}),
				uploadResultSchema,
			)

			// Delete sets status to 'deleted', which is not 'ready'
			await session.callPluginMethod('uploads.delete', {
				sessionId: String(session.sessionId),
				uploadId: uploadData.uploadId,
			})

			const loadResult = await session.callPluginMethod('uploads.loadAttachments', {
				sessionId: String(session.sessionId),
				uploadIds: [uploadData.uploadId],
			})

			expect(loadResult.ok).toBe(false)
			if (!loadResult.ok) {
				expect(loadResult.error.message).toContain('Upload not ready')
			}

			await harness.shutdown()
		})
	})
})
