import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test'
import { api } from '@roj-ai/client'
import { ChatMessageId, SessionId } from '@roj-ai/shared'
import { useConnectionStore } from './connection-store.js'
import { hasInFlightAttachments, type PendingAttachment, type PendingQuestion, subscribeToReconnectResync, useSessionStore } from './session-store.js'

const IN_FLIGHT: PendingAttachment['status'][] = ['uploading', 'processing']

const question: PendingQuestion = {
	questionId: 'q1',
	question: 'Which logo should I use?',
	inputType: { type: 'text', allowAttachments: true },
	timestamp: 1,
}

function sessionWithAttachment(status: PendingAttachment['status'], pendingQuestions: PendingQuestion[] = []): void {
	useSessionStore.setState({
		sessionId: SessionId('session-1'),
		entryAgentId: 'agent-1',
		messages: [],
		pendingQuestions,
		draftAnswers: new Map([[question.questionId, 'This one']]),
		questionSubmitStatus: new Map(),
		pendingAttachments: new Map([['upload-1', { uploadId: 'upload-1', filename: 'logo.png', status }]]),
	})
}

afterEach(() => {
	useSessionStore.setState({
		sessionId: null,
		entryAgentId: null,
		messages: [],
		pendingQuestions: [],
		draftAnswers: new Map(),
		questionSubmitStatus: new Map(),
		pendingAttachments: new Map(),
		releasingUploads: new Map(),
	})
})

// The server delivers an upload with the message sent after it is ready; one sent before goes without it.
describe('sending while an attachment is on its way', () => {
	it.each(IN_FLIGHT)('does not send a message while an attachment is %s', async (status) => {
		sessionWithAttachment(status)
		// Read before awaiting: a send that went out shows its optimistic message at once, and a failed request removes it again.
		const sending = useSessionStore.getState().sendMessage('Put it in the footer')
		expect(useSessionStore.getState().messages).toEqual([])
		await sending
		expect(useSessionStore.getState().pendingAttachments.get('upload-1')?.status).toBe(status)
	})

	it('does not submit ask_user answers while an attachment is processing', async () => {
		sessionWithAttachment('processing', [question])
		await useSessionStore.getState().submitAllAnswers()
		expect(useSessionStore.getState().questionSubmitStatus.get(question.questionId)).toBeUndefined()
		expect(useSessionStore.getState().pendingQuestions).toEqual([question])
		expect(useSessionStore.getState().pendingAttachments.size).toBe(1)
	})

	it('does not answer a single question while an attachment is processing', async () => {
		sessionWithAttachment('processing', [question])
		await useSessionStore.getState().answerQuestion(question.questionId, 'This one')
		expect(useSessionStore.getState().questionSubmitStatus.get(question.questionId)).toBeUndefined()
		expect(useSessionStore.getState().pendingQuestions).toEqual([question])
	})
})

describe('attachment status after a WebSocket reconnect', () => {
	type ServerUpload = { uploadId: string; status: 'processing' | 'ready' | 'failed'; error?: string }

	// Well under the test timeout, so a re-sync that never settles fails with its cause instead of a timeout.
	const RESYNC_DEADLINE_MS = 1_000

	// The `uploadStatusChanged` notification went out while the socket was down; only `uploads.listPending` knows.
	// `whileListing` runs after the server took its snapshot and before the client reads the answer.
	function reconnectWithServerUploads(
		uploads: ServerUpload[],
		options: { whileListing?: () => void; subscribe?: () => () => void } = {},
	): Promise<void> {
		const attachmentsSynced = Promise.withResolvers<void>()
		let listed = false
		let stopWatchingAttachments = () => {}
		const fetchSpy = spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
			const body = typeof init?.body === 'string' ? init.body : ''
			if (body.includes('"uploads.listPending"')) {
				listed = true
				options.whileListing?.()
				stopWatchingAttachments = useSessionStore.subscribe((state, prev) => {
					if (state.pendingAttachments === prev.pendingAttachments) return
					stopWatchingAttachments()
					attachmentsSynced.resolve()
				})
				return Response.json({
					ok: true,
					value: { uploads: uploads.map((upload) => ({ ...upload, filename: 'logo.png', mimeType: 'image/png', size: 1, createdAt: 1 })) },
				})
			}
			return Response.json({ ok: false, error: { type: 'not_found', message: 'not mocked' } })
		})
		const unsubscribe = (options.subscribe ?? subscribeToReconnectResync)()
		useConnectionStore.setState({ status: 'reconnecting' })
		useConnectionStore.setState({ status: 'connected' })
		let deadline: ReturnType<typeof setTimeout> | undefined
		const missed = new Promise<never>((_resolve, reject) => {
			deadline = setTimeout(() => {
				reject(new Error(listed ? 'The reconnect re-sync ignored the uploads.listPending answer' : 'The reconnect re-sync did not call uploads.listPending'))
			}, RESYNC_DEADLINE_MS)
		})
		return Promise.race([attachmentsSynced.promise, missed]).finally(() => {
			clearTimeout(deadline)
			stopWatchingAttachments()
			unsubscribe()
			fetchSpy.mockRestore()
			useConnectionStore.setState({ status: 'disconnected' })
		})
	}

	it('names the cause when the re-sync does not call uploads.listPending', async () => {
		sessionWithAttachment('processing')
		await expect(reconnectWithServerUploads([], { subscribe: () => () => {} })).rejects.toThrow('did not call uploads.listPending')
	})

	it('names the cause when the re-sync ignores the uploads.listPending answer', async () => {
		sessionWithAttachment('processing')
		const ignoreAnswer = () => {
			void api.call('uploads.listPending', { sessionId: SessionId('session-1') })
			return () => {}
		}
		await expect(reconnectWithServerUploads([], { subscribe: ignoreAnswer })).rejects.toThrow('ignored the uploads.listPending answer')
	})

	it('unlocks Send and Submit once the server has the upload ready', async () => {
		sessionWithAttachment('processing', [question])
		await reconnectWithServerUploads([{ uploadId: 'upload-1', status: 'ready' }])
		const { pendingAttachments } = useSessionStore.getState()
		expect(pendingAttachments.get('upload-1')?.status).toBe('ready')
		expect(hasInFlightAttachments(useSessionStore.getState())).toBe(false)
	})

	it("shows a failure that happened during the gap with the server's reason", async () => {
		sessionWithAttachment('processing')
		await reconnectWithServerUploads([{ uploadId: 'upload-1', status: 'failed', error: 'Unsupported encoding' }])
		expect(useSessionStore.getState().pendingAttachments.get('upload-1')).toEqual({
			uploadId: 'upload-1',
			filename: 'logo.png',
			status: 'failed',
			error: 'Unsupported encoding',
		})
	})

	it('falls back to a generic reason when the server gives none', async () => {
		sessionWithAttachment('processing')
		await reconnectWithServerUploads([{ uploadId: 'upload-1', status: 'failed' }])
		expect(useSessionStore.getState().pendingAttachments.get('upload-1')?.error).toBe('Processing failed')
	})

	it('drops a processing upload the server no longer offers', async () => {
		sessionWithAttachment('processing')
		await reconnectWithServerUploads([])
		expect(useSessionStore.getState().pendingAttachments.size).toBe(0)
	})

	it('keeps an upload still posting and one already settled', async () => {
		useSessionStore.setState({
			sessionId: SessionId('session-1'),
			pendingAttachments: new Map<string, PendingAttachment>([
				['temp-1', { uploadId: 'temp-1', filename: 'draft.pdf', status: 'uploading' }],
				['upload-2', { uploadId: 'upload-2', filename: 'logo.png', status: 'ready' }],
				['upload-3', { uploadId: 'upload-3', filename: 'brief.pdf', status: 'processing' }],
			]),
		})
		// A snapshot taken before a `ready` arrived must not set it back to processing.
		await reconnectWithServerUploads([{ uploadId: 'upload-2', status: 'processing' }, { uploadId: 'upload-3', status: 'processing' }])
		expect([...useSessionStore.getState().pendingAttachments.values()].map((attachment) => attachment.status)).toEqual([
			'uploading',
			'ready',
			'processing',
		])
	})

	it('keeps an upload whose POST finished after the server listed its uploads', async () => {
		useSessionStore.setState({
			sessionId: SessionId('session-1'),
			pendingAttachments: new Map<string, PendingAttachment>([['temp-1', { uploadId: 'temp-1', filename: 'logo.png', status: 'uploading' }]]),
		})
		const postAnswers = () => {
			useSessionStore.setState({
				pendingAttachments: new Map<string, PendingAttachment>([['upload-9', { uploadId: 'upload-9', filename: 'logo.png', status: 'processing' }]]),
			})
		}
		await reconnectWithServerUploads([], { whileListing: postAnswers })
		expect(useSessionStore.getState().pendingAttachments.get('upload-9')?.status).toBe('processing')
	})
})

describe('attachments restored when a session loads', () => {
	type ServerUpload = { uploadId: string; status: 'processing' | 'ready' | 'failed'; error?: string }

	async function loadSessionWithServerUploads(uploads: ServerUpload[] | 'storage failure'): Promise<void> {
		const connectSpy = spyOn(useConnectionStore.getState(), 'connect').mockResolvedValue()
		const fetchSpy = spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
			const body = typeof init?.body === 'string' ? init.body : ''
			if (body.includes('"sessions.get"')) {
				return Response.json({ ok: true, value: { status: 'active', presetId: 'preset', entryAgentId: 'agent-1', agentCount: 1 } })
			}
			if (body.includes('"user-chat.getMessages"')) return Response.json({ ok: true, value: { messages: [] } })
			if (body.includes('"uploads.listPending"')) {
				if (uploads === 'storage failure') return Response.json({ ok: false, error: { type: 'upload_list_error', message: 'Could not list uploads' } })
				return Response.json({
					ok: true,
					value: { uploads: uploads.map((upload) => ({ ...upload, filename: 'logo.png', mimeType: 'image/png', size: 1, createdAt: 1 })) },
				})
			}
			return Response.json({ ok: false, error: { type: 'not_found', message: 'not mocked' } })
		})
		try {
			await useSessionStore.getState().loadSession(SessionId('session-1'), 'project-1')
		} finally {
			fetchSpy.mockRestore()
			connectSpy.mockRestore()
		}
	}

	it("shows the server's reason for a failed upload", async () => {
		await loadSessionWithServerUploads([{ uploadId: 'upload-1', status: 'failed', error: 'Unsupported encoding' }])
		expect(useSessionStore.getState().status).toBe('active')
		expect(useSessionStore.getState().pendingAttachments.get('upload-1')).toEqual({
			uploadId: 'upload-1',
			filename: 'logo.png',
			status: 'failed',
			error: 'Unsupported encoding',
		})
	})

	it('falls back to a generic reason when the server gives none', async () => {
		await loadSessionWithServerUploads([{ uploadId: 'upload-1', status: 'failed' }, { uploadId: 'upload-2', status: 'ready' }])
		const { pendingAttachments } = useSessionStore.getState()
		expect(pendingAttachments.get('upload-1')?.error).toBe('Processing failed')
		expect(pendingAttachments.get('upload-2')?.error).toBeUndefined()
	})

	// Showing no attachments would hide uploads the server still delivers with the next message.
	it('fails the load when the server cannot list its uploads', async () => {
		await loadSessionWithServerUploads('storage failure')
		expect(useSessionStore.getState().status).toBe('error')
		expect(useSessionStore.getState().error).toBe('Could not list uploads')
	})
})

// The server notifies, and may finish processing, before the upload-async response names the upload.
describe('a status notification that overtakes the upload response', () => {
	function uploadWhileServerNotifies(notifications: Array<{ status: 'processing' | 'ready' | 'failed'; error?: string }>): Promise<void> {
		useSessionStore.setState({ sessionId: SessionId('session-1'), pendingAttachments: new Map() })
		const fetchSpy = spyOn(globalThis, 'fetch').mockImplementation(async () => {
			for (const notification of notifications) {
				useSessionStore.getState().handleServerMessage('uploadStatusChanged', { sessionId: 'session-1', uploadId: 'upload-7', ...notification })
			}
			return Response.json({ uploadId: 'upload-7', status: 'processing' }, { status: 202 })
		})
		return useSessionStore.getState().uploadFile(new File(['png'], 'logo.png', { type: 'image/png' })).finally(() => fetchSpy.mockRestore())
	}

	it('keeps a ready status that arrived before the response', async () => {
		await uploadWhileServerNotifies([{ status: 'processing' }, { status: 'ready' }])
		const { pendingAttachments } = useSessionStore.getState()
		expect([...pendingAttachments.values()]).toEqual([{ uploadId: 'upload-7', filename: 'logo.png', status: 'ready', error: undefined }])
		expect(hasInFlightAttachments(useSessionStore.getState())).toBe(false)
	})

	it('keeps a failure that arrived before the response', async () => {
		await uploadWhileServerNotifies([{ status: 'failed', error: 'Unsupported encoding' }])
		expect(useSessionStore.getState().pendingAttachments.get('upload-7')).toEqual({
			uploadId: 'upload-7',
			filename: 'logo.png',
			status: 'failed',
			error: 'Unsupported encoding',
		})
	})

	it('ignores a status for an unknown upload when no upload is in flight', async () => {
		useSessionStore.setState({ sessionId: SessionId('session-1'), pendingAttachments: new Map() })
		useSessionStore.getState().handleServerMessage('uploadStatusChanged', { sessionId: 'session-1', uploadId: 'upload-7', status: 'ready' })
		const fetchSpy = spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ uploadId: 'upload-7', status: 'processing' }, { status: 202 }))
		await useSessionStore.getState().uploadFile(new File(['png'], 'logo.png', { type: 'image/png' })).finally(() => fetchSpy.mockRestore())
		expect(useSessionStore.getState().pendingAttachments.get('upload-7')?.status).toBe('processing')
	})
})

describe('a status notification that overtakes one of two upload responses', () => {
	it('keeps the early status of an upload whose POST answers second', async () => {
		useSessionStore.setState({ sessionId: SessionId('session-1'), pendingAttachments: new Map() })
		const answers = new Map<string, PromiseWithResolvers<void>>([['first.png', Promise.withResolvers()], ['second.png', Promise.withResolvers()]])
		const fetchSpy = spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
			const file = init?.body instanceof FormData ? init.body.get('file') : null
			const name = file instanceof File ? file.name : ''
			await answers.get(name)?.promise
			return Response.json({ uploadId: `upload-${name}`, status: 'processing' }, { status: 202 })
		})
		try {
			const first = useSessionStore.getState().uploadFile(new File(['a'], 'first.png', { type: 'image/png' }))
			const second = useSessionStore.getState().uploadFile(new File(['b'], 'second.png', { type: 'image/png' }))
			for (const name of ['first.png', 'second.png']) {
				useSessionStore.getState().handleServerMessage('uploadStatusChanged', { sessionId: 'session-1', uploadId: `upload-${name}`, status: 'ready' })
			}
			answers.get('first.png')?.resolve()
			await first
			answers.get('second.png')?.resolve()
			await second
		} finally {
			fetchSpy.mockRestore()
		}
		expect([...useSessionStore.getState().pendingAttachments.values()].map(({ uploadId, status }) => ({ uploadId, status }))).toEqual([
			{ uploadId: 'upload-first.png', status: 'ready' },
			{ uploadId: 'upload-second.png', status: 'ready' },
		])
	})

	it('keeps a status a reload restored before the POST answered', async () => {
		useSessionStore.setState({ sessionId: SessionId('session-1'), pendingAttachments: new Map() })
		const fetchSpy = spyOn(globalThis, 'fetch').mockImplementation(async () => {
			// What `loadSession` restores from `uploads.listPending` after a reconnect while the POST is in flight.
			const restored = new Map(useSessionStore.getState().pendingAttachments)
			restored.set('upload-7', { uploadId: 'upload-7', filename: 'logo.png', status: 'ready' })
			useSessionStore.setState({ pendingAttachments: restored })
			return Response.json({ uploadId: 'upload-7', status: 'processing' }, { status: 202 })
		})
		await useSessionStore.getState().uploadFile(new File(['png'], 'logo.png', { type: 'image/png' })).finally(() => fetchSpy.mockRestore())
		expect(useSessionStore.getState().pendingAttachments.get('upload-7')?.status).toBe('ready')
	})
})

// The upload POST belongs to the session it was posted to; `loadSession` may run while it is in flight.
describe('an upload whose POST answers after loadSession', () => {
	type UploadAnswer = { uploadId: string } | 'network failure'

	async function uploadAcrossLoad(nextSessionId: string, answer: UploadAnswer): Promise<void> {
		useSessionStore.setState({ sessionId: SessionId('session-1'), pendingAttachments: new Map() })
		const postAnswered = Promise.withResolvers<void>()
		const connectSpy = spyOn(useConnectionStore.getState(), 'connect').mockResolvedValue()
		const fetchSpy = spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
			if (init?.body instanceof FormData) {
				await postAnswered.promise
				if (answer === 'network failure') throw new TypeError('Failed to fetch')
				return Response.json({ uploadId: answer.uploadId, status: 'processing' }, { status: 202 })
			}
			const body = typeof init?.body === 'string' ? init.body : ''
			if (body.includes('"sessions.get"')) {
				return Response.json({ ok: true, value: { status: 'active', presetId: 'preset', entryAgentId: 'agent-1', agentCount: 1 } })
			}
			if (body.includes('"user-chat.getMessages"')) return Response.json({ ok: true, value: { messages: [] } })
			// The server has not stored the upload yet when the load lists them.
			if (body.includes('"uploads.listPending"')) return Response.json({ ok: true, value: { uploads: [] } })
			return Response.json({ ok: false, error: { type: 'not_found', message: 'not mocked' } })
		})
		const consoleSpy = spyOn(console, 'error').mockImplementation(() => {})
		try {
			const upload = useSessionStore.getState().uploadFile(new File(['png'], 'logo.png', { type: 'image/png' }))
			await useSessionStore.getState().loadSession(SessionId(nextSessionId), 'project-1')
			postAnswered.resolve()
			await upload
		} finally {
			consoleSpy.mockRestore()
			fetchSpy.mockRestore()
			connectSpy.mockRestore()
		}
	}

	it('does not add an upload of the previous session to the loaded one', async () => {
		await uploadAcrossLoad('session-2', { uploadId: 'upload-7' })
		expect(useSessionStore.getState().sessionId).toBe(SessionId('session-2'))
		expect([...useSessionStore.getState().pendingAttachments.keys()]).toEqual([])
	})

	it('does not show a failed upload of the previous session in the loaded one', async () => {
		await uploadAcrossLoad('session-2', 'network failure')
		expect([...useSessionStore.getState().pendingAttachments.keys()]).toEqual([])
	})

	// What the store holds while `loadSession` runs, or after it ends with the session closed: the old map.
	it('removes its uploading entry when the session changed without a reload of the attachments', async () => {
		useSessionStore.setState({ sessionId: SessionId('session-1'), pendingAttachments: new Map() })
		const fetchSpy = spyOn(globalThis, 'fetch').mockImplementation(async () => {
			useSessionStore.setState({ sessionId: SessionId('session-2') })
			return Response.json({ uploadId: 'upload-7', status: 'processing' }, { status: 202 })
		})
		await useSessionStore.getState().uploadFile(new File(['png'], 'logo.png', { type: 'image/png' })).finally(() => fetchSpy.mockRestore())
		expect([...useSessionStore.getState().pendingAttachments.keys()]).toEqual([])
	})

	it('keeps an upload of the session that was reloaded', async () => {
		await uploadAcrossLoad('session-1', { uploadId: 'upload-7' })
		expect(useSessionStore.getState().pendingAttachments.get('upload-7')?.status).toBe('processing')
	})
})

// `useChat` reloads the session it shows after a reconnect; an upload POST may be in flight meanwhile.
describe('a reload of the session while an upload POST is in flight', () => {
	type ServerUpload = { uploadId: string; status: 'processing' | 'ready' | 'failed' }

	async function until(condition: () => boolean): Promise<void> {
		while (!condition()) await new Promise((resolve) => setTimeout(resolve, 0))
	}

	/** Answers each upload POST and each `uploads.listPending` only when the test says so. */
	function mockServer() {
		const posts: Array<(answer: string | 'network failure') => void> = []
		let draining = false
		const lists: Array<(uploads: ServerUpload[]) => void> = []
		const connectSpy = spyOn(useConnectionStore.getState(), 'connect').mockResolvedValue()
		const fetchSpy = spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
			if (init?.body instanceof FormData) {
				const answer = draining ? 'leftover' : await new Promise<string>((resolve) => posts.push(resolve))
				if (answer === 'network failure') throw new TypeError('Failed to fetch')
				return Response.json({ uploadId: answer, status: 'processing' }, { status: 202 })
			}
			const body = typeof init?.body === 'string' ? init.body : ''
			if (body.includes('"sessions.get"')) {
				return Response.json({ ok: true, value: { status: 'active', presetId: 'preset', entryAgentId: 'agent-1', agentCount: 1 } })
			}
			if (body.includes('"user-chat.getMessages"')) return Response.json({ ok: true, value: { messages: [] } })
			if (body.includes('"uploads.listPending"')) {
				const uploads = await new Promise<ServerUpload[]>((resolve) => lists.push(resolve))
				return Response.json({
					ok: true,
					value: { uploads: uploads.map((upload) => ({ ...upload, filename: 'logo.png', mimeType: 'image/png', size: 1, createdAt: 1 })) },
				})
			}
			return Response.json({ ok: false, error: { type: 'not_found', message: 'not mocked' } })
		})
		return {
			/** Answers the oldest upload POST once it was sent: with this upload ID, or by failing. */
			answerPost: async (answer: string | 'network failure') => {
				await until(() => posts.length > 0)
				posts.shift()?.(answer)
			},
			/** Answers every POST, now and later, so no upload stays in flight past its test. */
			drain: () => {
				draining = true
				for (const answer of posts.splice(0)) answer('leftover')
			},
			/** Waits until a load asks for the pending uploads; the returned function answers it. */
			listRequested: async () => {
				await until(() => lists.length > 0)
				const answer = lists.shift()
				return (uploads: ServerUpload[]) => answer?.(uploads)
			},
			restore: () => {
				fetchSpy.mockRestore()
				connectSpy.mockRestore()
			},
		}
	}

	const started: Array<{ server: ReturnType<typeof mockServer>; upload: Promise<void> }> = []
	afterEach(async () => {
		for (const { server, upload } of started.splice(0)) {
			server.drain()
			await upload
			server.restore()
		}
	})

	function startUpload() {
		useSessionStore.setState({ sessionId: SessionId('session-1'), pendingAttachments: new Map() })
		const server = mockServer()
		const upload = useSessionStore.getState().uploadFile(new File(['png'], 'logo.png', { type: 'image/png' }))
		started.push({ server, upload })
		return { server, upload }
	}

	/** Loads a session whose server lists no pending uploads yet. */
	async function loadWithNothingListed(server: ReturnType<typeof mockServer>, sessionId: string): Promise<void> {
		const load = useSessionStore.getState().loadSession(SessionId(sessionId), 'project-1')
		;(await server.listRequested())([])
		await load
	}

	const notify = (uploadId: string, status: ServerUpload['status']) =>
		useSessionStore.getState().handleServerMessage('uploadStatusChanged', { sessionId: 'session-1', uploadId, status })
	const attachments = () => [...useSessionStore.getState().pendingAttachments.values()].map(({ filename, status }) => ({ filename, status }))

	it('keeps the upload in flight, so a send waits for it and its early status is applied', async () => {
		const { server, upload } = startUpload()
		// The server has not stored the upload yet when the reload lists them.
		await loadWithNothingListed(server, 'session-1')
		expect(attachments()).toEqual([{ filename: 'logo.png', status: 'uploading' }])
		expect(hasInFlightAttachments(useSessionStore.getState())).toBe(true)

		// The server notifies before its POST response names the upload.
		notify('upload-7', 'ready')
		await server.answerPost('upload-7')
		await upload
		expect(attachments()).toEqual([{ filename: 'logo.png', status: 'ready' }])
	})

	it('shows an upload whose POST fails while the reload runs', async () => {
		const consoleSpy = spyOn(console, 'error').mockImplementation(() => {})
		const { server, upload } = startUpload()
		const load = useSessionStore.getState().loadSession(SessionId('session-1'), 'project-1')
		const answerList = await server.listRequested()
		await server.answerPost('network failure')
		await upload
		answerList([])
		await load
		consoleSpy.mockRestore()
		expect(attachments()).toEqual([{ filename: 'logo.png', status: 'failed' }])
	})

	it('keeps an upload whose POST answers after the reload took its list', async () => {
		const { server, upload } = startUpload()
		const load = useSessionStore.getState().loadSession(SessionId('session-1'), 'project-1')
		const answerList = await server.listRequested()
		await server.answerPost('upload-7')
		await upload
		answerList([])
		await load
		expect(attachments()).toEqual([{ filename: 'logo.png', status: 'processing' }])
	})

	it('keeps a ready status that a notification brought after the reload took its list', async () => {
		const { server, upload } = startUpload()
		await server.answerPost('upload-7')
		await upload
		const load = useSessionStore.getState().loadSession(SessionId('session-1'), 'project-1')
		const answerList = await server.listRequested()
		notify('upload-7', 'ready')
		answerList([{ uploadId: 'upload-7', status: 'processing' }])
		await load
		expect(attachments()).toEqual([{ filename: 'logo.png', status: 'ready' }])
	})

	it('shows the upload again when its session is loaded back while the POST is in flight', async () => {
		const { server, upload } = startUpload()
		await loadWithNothingListed(server, 'session-2')
		expect(attachments()).toEqual([])
		await loadWithNothingListed(server, 'session-1')
		expect(attachments()).toEqual([{ filename: 'logo.png', status: 'uploading' }])
		await server.answerPost('upload-7')
		await upload
		expect(attachments()).toEqual([{ filename: 'logo.png', status: 'processing' }])
	})

	it('applies a status that arrives while its session is loaded back, before the POST answers', async () => {
		const { server, upload } = startUpload()
		await loadWithNothingListed(server, 'session-2')
		const back = useSessionStore.getState().loadSession(SessionId('session-1'), 'project-1')
		const answerList = await server.listRequested()
		notify('upload-7', 'ready')
		answerList([])
		await back
		await server.answerPost('upload-7')
		await upload
		expect(attachments()).toEqual([{ filename: 'logo.png', status: 'ready' }])
	})

	it('keeps an upload of the session loaded back whose POST answers while that load runs', async () => {
		const { server, upload } = startUpload()
		await loadWithNothingListed(server, 'session-2')
		const back = useSessionStore.getState().loadSession(SessionId('session-1'), 'project-1')
		const answerList = await server.listRequested()
		await server.answerPost('upload-7')
		await upload
		answerList([])
		await back
		expect(attachments()).toEqual([{ filename: 'logo.png', status: 'processing' }])
	})
})

// MessageInput offers the remove button in every status, `uploading` included.
describe('an attachment removed while its upload POST is in flight', () => {
	async function removeWhilePosting(answer: { uploadId: string } | 'network failure'): Promise<string[]> {
		useSessionStore.setState({ sessionId: SessionId('session-1'), pendingAttachments: new Map() })
		const postAnswered = Promise.withResolvers<void>()
		const deleted: string[] = []
		const fetchSpy = spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
			if (init?.body instanceof FormData) {
				await postAnswered.promise
				if (answer === 'network failure') throw new TypeError('Failed to fetch')
				return Response.json({ uploadId: answer.uploadId, status: 'processing' }, { status: 202 })
			}
			const request: { method: string; input: { uploadId?: string } } = JSON.parse(typeof init?.body === 'string' ? init.body : '{}')
			if (request.method === 'uploads.delete' && request.input.uploadId !== undefined) {
				deleted.push(request.input.uploadId)
				return Response.json({ ok: true, value: {} })
			}
			return Response.json({ ok: false, error: { type: 'not_found', message: 'not mocked' } })
		})
		const consoleSpy = spyOn(console, 'error').mockImplementation(() => {})
		try {
			const upload = useSessionStore.getState().uploadFile(new File(['png'], 'logo.png', { type: 'image/png' }))
			const [tempId] = useSessionStore.getState().pendingAttachments.keys()
			if (tempId === undefined) throw new Error('uploadFile added no attachment')
			useSessionStore.getState().removeAttachment(tempId)
			postAnswered.resolve()
			await upload
			return deleted
		} finally {
			consoleSpy.mockRestore()
			fetchSpy.mockRestore()
		}
	}

	it('keeps it removed and deletes the upload the server stored', async () => {
		const deleted = await removeWhilePosting({ uploadId: 'upload-7' })
		expect([...useSessionStore.getState().pendingAttachments.keys()]).toEqual([])
		expect(deleted).toEqual(['upload-7'])
	})

	it('keeps it removed when the POST fails', async () => {
		const deleted = await removeWhilePosting('network failure')
		expect([...useSessionStore.getState().pendingAttachments.keys()]).toEqual([])
		expect(deleted).toEqual([])
	})
})

// A caller that tracks its own uploads (e.g. a question's upload box) needs both IDs an upload goes by.
describe('the IDs uploadFile reports', () => {
	function postAnsweringWith(uploadId: string | 'network failure'): { answer: () => void; restore: () => void } {
		const postAnswered = Promise.withResolvers<void>()
		const fetchSpy = spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
			if (init?.body instanceof FormData) {
				await postAnswered.promise
				if (uploadId === 'network failure') throw new TypeError('Failed to fetch')
				return Response.json({ uploadId, status: 'processing' }, { status: 202 })
			}
			return Response.json({ ok: true, value: {} })
		})
		return { answer: () => postAnswered.resolve(), restore: () => fetchSpy.mockRestore() }
	}

	it('reports the temp ID at once and the server ID before the attachment is keyed by it', async () => {
		useSessionStore.setState({ sessionId: SessionId('session-1'), pendingAttachments: new Map() })
		const post = postAnsweringWith('upload-7')
		const reported: string[] = []
		let keysWhenServerIdReported: string[] = []
		try {
			const upload = useSessionStore.getState().uploadFile(new File(['png'], 'logo.png', { type: 'image/png' }), {
				onTemporaryId: (temporaryId) => reported.push(temporaryId),
				onServerId: (temporaryId, serverId) => {
					reported.push(`${temporaryId} -> ${serverId}`)
					keysWhenServerIdReported = [...useSessionStore.getState().pendingAttachments.keys()]
				},
			})
			const [tempId] = useSessionStore.getState().pendingAttachments.keys()
			expect(reported).toEqual([tempId])
			post.answer()
			await upload
			expect(reported).toEqual([tempId, `${tempId} -> upload-7`])
			expect(keysWhenServerIdReported).toEqual([tempId])
			expect([...useSessionStore.getState().pendingAttachments.keys()]).toEqual(['upload-7'])
		} finally {
			post.restore()
		}
	})

	it('keeps a ready status that arrived before the POST answered', async () => {
		useSessionStore.setState({ sessionId: SessionId('session-1'), pendingAttachments: new Map() })
		const post = postAnsweringWith('upload-7')
		const serverIds: string[] = []
		try {
			const upload = useSessionStore.getState().uploadFile(new File(['png'], 'logo.png', { type: 'image/png' }), {
				onServerId: (_temporaryId, serverId) => serverIds.push(serverId),
			})
			useSessionStore.getState().handleServerMessage('uploadStatusChanged', { sessionId: 'session-1', uploadId: 'upload-7', status: 'ready' })
			post.answer()
			await upload
			expect(serverIds).toEqual(['upload-7'])
			expect(useSessionStore.getState().pendingAttachments.get('upload-7')?.status).toBe('ready')
		} finally {
			post.restore()
		}
	})

	it('reports no server ID for an upload removed while posting, nor for one posted to another session', async () => {
		const reported: string[] = []
		const callbacks = { onServerId: (_temporaryId: string, serverId: string) => reported.push(serverId) }

		useSessionStore.setState({ sessionId: SessionId('session-1'), pendingAttachments: new Map() })
		const removed = postAnsweringWith('upload-7')
		try {
			const upload = useSessionStore.getState().uploadFile(new File(['png'], 'logo.png', { type: 'image/png' }), {
				...callbacks,
				onTemporaryId: (temporaryId) => useSessionStore.getState().removeAttachment(temporaryId),
			})
			removed.answer()
			await upload
		} finally {
			removed.restore()
		}
		expect(useSessionStore.getState().pendingAttachments.size).toBe(0)

		const switched = postAnsweringWith('upload-8')
		try {
			const upload = useSessionStore.getState().uploadFile(new File(['png'], 'logo.png', { type: 'image/png' }), callbacks)
			useSessionStore.setState({ sessionId: SessionId('session-2'), pendingAttachments: new Map() })
			switched.answer()
			await upload
		} finally {
			switched.restore()
		}
		expect(reported).toEqual([])
		expect(useSessionStore.getState().pendingAttachments.size).toBe(0)
	})

	it('reports no server ID for a failed POST and keeps the failure under the temp ID', async () => {
		useSessionStore.setState({ sessionId: SessionId('session-1'), pendingAttachments: new Map() })
		const post = postAnsweringWith('network failure')
		const consoleSpy = spyOn(console, 'error').mockImplementation(() => {})
		const serverIds: string[] = []
		let tempId = ''
		try {
			const upload = useSessionStore.getState().uploadFile(new File(['png'], 'logo.png', { type: 'image/png' }), {
				onTemporaryId: (temporaryId) => (tempId = temporaryId),
				onServerId: (_temporaryId, serverId) => serverIds.push(serverId),
			})
			post.answer()
			await upload
		} finally {
			post.restore()
			consoleSpy.mockRestore()
		}
		expect(serverIds).toEqual([])
		expect(useSessionStore.getState().pendingAttachments.get(tempId)).toMatchObject({ status: 'failed', error: 'Failed to fetch' })
	})

	it('settles the upload even when a callback throws', async () => {
		useSessionStore.setState({ sessionId: SessionId('session-1'), pendingAttachments: new Map() })
		const post = postAnsweringWith('upload-7')
		const consoleSpy = spyOn(console, 'error').mockImplementation(() => {})
		try {
			const upload = useSessionStore.getState().uploadFile(new File(['png'], 'logo.png', { type: 'image/png' }), {
				onTemporaryId: () => {
					throw new Error('caller bug')
				},
				onServerId: () => {
					throw new Error('caller bug')
				},
			})
			post.answer()
			await upload
		} finally {
			post.restore()
			consoleSpy.mockRestore()
		}
		expect([...useSessionStore.getState().pendingAttachments.values()]).toEqual([
			{ uploadId: 'upload-7', filename: 'logo.png', status: 'processing', error: undefined },
		])
		expect(hasInFlightAttachments(useSessionStore.getState())).toBe(true)
	})
})

// `useChat` reloads the session after a reconnect; the user may remove or send an attachment meanwhile.
describe('an attachment that leaves while a reload of the session runs', () => {
	/** Loads the session; `meanwhile` runs after the server listed `upload-1` as ready, before the load reads the list. */
	async function reloadWhile(meanwhile: () => Promise<void>): Promise<void> {
		useSessionStore.setState({
			sessionId: SessionId('session-1'),
			entryAgentId: 'agent-1',
			pendingQuestions: [],
			pendingAttachments: new Map([['upload-1', { uploadId: 'upload-1', filename: 'logo.png', status: 'ready' }]]),
		})
		const listRequested = Promise.withResolvers<void>()
		const listAnswered = Promise.withResolvers<void>()
		const connectSpy = spyOn(useConnectionStore.getState(), 'connect').mockResolvedValue()
		const fetchSpy = spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
			const body = typeof init?.body === 'string' ? init.body : ''
			if (body.includes('"sessions.get"')) {
				return Response.json({ ok: true, value: { status: 'active', presetId: 'preset', entryAgentId: 'agent-1', agentCount: 1 } })
			}
			if (body.includes('"user-chat.getMessages"')) return Response.json({ ok: true, value: { messages: [] } })
			if (body.includes('"uploads.listPending"')) {
				listRequested.resolve()
				await listAnswered.promise
				return Response.json({
					ok: true,
					value: { uploads: [{ uploadId: 'upload-1', status: 'ready', filename: 'logo.png', mimeType: 'image/png', size: 1, createdAt: 1 }] },
				})
			}
			if (body.includes('"uploads.delete"')) return Response.json({ ok: true, value: {} })
			if (body.includes('"user-chat.sendMessage"')) return Response.json({ ok: true, value: { messageId: 'm1' } })
			if (body.includes('"user-chat.answerQuestion"')) return Response.json({ results: [{ ok: true, value: {} }] })
			return Response.json({ ok: false, error: { type: 'not_found', message: 'not mocked' } })
		})
		try {
			const load = useSessionStore.getState().loadSession(SessionId('session-1'), 'project-1')
			await listRequested.promise
			await meanwhile()
			listAnswered.resolve()
			await load
		} finally {
			fetchSpy.mockRestore()
			connectSpy.mockRestore()
		}
	}

	it('keeps an attachment removed during the reload removed', async () => {
		await reloadWhile(async () => useSessionStore.getState().removeAttachment('upload-1'))
		expect(useSessionStore.getState().status).toBe('active')
		expect([...useSessionStore.getState().pendingAttachments.keys()]).toEqual([])
	})

	it('does not restore an attachment a message sent during the reload delivered', async () => {
		await reloadWhile(async () => {
			await useSessionStore.getState().sendMessage('Put it in the footer')
			expect(useSessionStore.getState().error).toBeNull()
		})
		expect(useSessionStore.getState().status).toBe('active')
		expect([...useSessionStore.getState().pendingAttachments.keys()]).toEqual([])
	})

	it('does not restore an attachment that ask_user answers submitted during the reload delivered', async () => {
		await reloadWhile(async () => {
			useSessionStore.setState({ pendingQuestions: [question], draftAnswers: new Map([[question.questionId, 'This one']]) })
			await useSessionStore.getState().submitAllAnswers()
			expect(useSessionStore.getState().questionSubmitStatus.get(question.questionId)).toBe('success')
		})
		expect(useSessionStore.getState().status).toBe('active')
		expect([...useSessionStore.getState().pendingAttachments.keys()]).toEqual([])
	})
})

// The server stores the upload before its POST answers, so a reload may list it under its server ID.
describe('an attachment removed while its upload POST and a reload of the session run', () => {
	async function removeWhilePostingAndReloading(postAnswers: 'before the load ends' | 'after the load ends'): Promise<string[]> {
		useSessionStore.setState({ sessionId: SessionId('session-1'), entryAgentId: 'agent-1', pendingQuestions: [], pendingAttachments: new Map() })
		const postAnswered = Promise.withResolvers<void>()
		const listRequested = Promise.withResolvers<void>()
		const listAnswered = Promise.withResolvers<void>()
		const deleted: string[] = []
		const connectSpy = spyOn(useConnectionStore.getState(), 'connect').mockResolvedValue()
		const fetchSpy = spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
			if (init?.body instanceof FormData) {
				await postAnswered.promise
				return Response.json({ uploadId: 'upload-7', status: 'processing' }, { status: 202 })
			}
			const request: { method?: string; input?: { uploadId?: string } } = JSON.parse(typeof init?.body === 'string' ? init.body : '{}')
			if (request.method === 'sessions.get') {
				return Response.json({ ok: true, value: { status: 'active', presetId: 'preset', entryAgentId: 'agent-1', agentCount: 1 } })
			}
			if (request.method === 'user-chat.getMessages') return Response.json({ ok: true, value: { messages: [] } })
			if (request.method === 'uploads.listPending') {
				listRequested.resolve()
				await listAnswered.promise
				return Response.json({
					ok: true,
					value: { uploads: [{ uploadId: 'upload-7', status: 'processing', filename: 'logo.png', mimeType: 'image/png', size: 1, createdAt: 1 }] },
				})
			}
			if (request.method === 'uploads.delete' && request.input?.uploadId !== undefined) {
				deleted.push(request.input.uploadId)
				return Response.json({ ok: true, value: {} })
			}
			return Response.json({ ok: false, error: { type: 'not_found', message: 'not mocked' } })
		})
		try {
			const upload = useSessionStore.getState().uploadFile(new File(['png'], 'logo.png', { type: 'image/png' }))
			const [tempId] = useSessionStore.getState().pendingAttachments.keys()
			if (tempId === undefined) throw new Error('uploadFile added no attachment')
			useSessionStore.getState().removeAttachment(tempId)
			const load = useSessionStore.getState().loadSession(SessionId('session-1'), 'project-1')
			await listRequested.promise
			if (postAnswers === 'before the load ends') {
				postAnswered.resolve()
				await upload
				listAnswered.resolve()
				await load
			} else {
				listAnswered.resolve()
				await load
				// The listed upload is back until the POST answer names it as the removed one.
				expect([...useSessionStore.getState().pendingAttachments.keys()]).toEqual(['upload-7'])
				postAnswered.resolve()
				await upload
			}
			return deleted
		} finally {
			fetchSpy.mockRestore()
			connectSpy.mockRestore()
		}
	}

	it.each(['before the load ends', 'after the load ends'] as const)('keeps it removed when the POST answers %s', async (postAnswers) => {
		const deleted = await removeWhilePostingAndReloading(postAnswers)
		expect(useSessionStore.getState().status).toBe('active')
		expect([...useSessionStore.getState().pendingAttachments.keys()]).toEqual([])
		expect(deleted).toEqual(['upload-7'])
	})
})

describe('attachments that went out with a single answer', () => {
	function answerWithAttachment(answered: Promise<void>): Promise<void> {
		sessionWithAttachment('ready', [question])
		const fetchSpy = spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
			const body = typeof init?.body === 'string' ? init.body : ''
			if (!body.includes('"user-chat.answerQuestion"')) return Response.json({ ok: false, error: { type: 'not_found', message: 'not mocked' } })
			await answered
			return Response.json({ ok: true, value: {} })
		})
		return useSessionStore.getState().answerQuestion(question.questionId, 'This one').finally(() => fetchSpy.mockRestore())
	}

	it('clears them once the answer is accepted, as sendMessage does', async () => {
		await answerWithAttachment(Promise.resolve())
		expect(useSessionStore.getState().questionSubmitStatus.get(question.questionId)).toBe('success')
		expect([...useSessionStore.getState().pendingAttachments.keys()]).toEqual([])
	})

	it('keeps one added while the answer was on its way', async () => {
		const answered = Promise.withResolvers<void>()
		const answering = answerWithAttachment(answered.promise)
		useSessionStore.setState({
			pendingAttachments: new Map(useSessionStore.getState().pendingAttachments).set('upload-2', { uploadId: 'upload-2', filename: 'later.png', status: 'ready' }),
		})
		answered.resolve()
		await answering
		expect([...useSessionStore.getState().pendingAttachments.keys()]).toEqual(['upload-2'])
	})
})

// The server stores an upload before its POST answers; a message sent before the delete lands would deliver it.
describe('Send after removing an upload the server may still hold', () => {
	async function until(condition: () => boolean): Promise<void> {
		while (!condition()) await new Promise((resolve) => setTimeout(resolve, 0))
	}

	type ServerUpload = { uploadId: string; status: 'processing' | 'ready' | 'failed' }

	/**
	 * Answers the upload POST, `uploads.delete` and a load's `uploads.listPending` only when the test says so; a list
	 * asked for after a failed delete answers `listedAfterFailure` once `recoveryList` resolves. Records the messages sent.
	 */
	function mockServer(listedAfterFailure: ServerUpload[] | 'list failure' = [], recoveryList: Promise<void> = Promise.resolve()) {
		const recoveryListRequested = Promise.withResolvers<void>()
		const post = Promise.withResolvers<'upload-7' | 'network failure'>()
		const deleteAnswer = Promise.withResolvers<'ok' | 'error'>()
		const loadList = Promise.withResolvers<ServerUpload[]>()
		const loadListRequested = Promise.withResolvers<void>()
		let deleteFailed = false
		const deleted: string[] = []
		const sent: string[] = []
		const connectSpy = spyOn(useConnectionStore.getState(), 'connect').mockResolvedValue()
		const fetchSpy = spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
			if (init?.body instanceof FormData) {
				const answer = await post.promise
				if (answer === 'network failure') throw new TypeError('Failed to fetch')
				return Response.json({ uploadId: answer, status: 'processing' }, { status: 202 })
			}
			const request: { method?: string; input?: { uploadId?: string; content?: string } } = JSON.parse(typeof init?.body === 'string' ? init.body : '{}')
			if (request.method === 'uploads.delete' && request.input?.uploadId !== undefined) {
				deleted.push(request.input.uploadId)
				if (await deleteAnswer.promise === 'ok') return Response.json({ ok: true, value: {} })
				deleteFailed = true
				return Response.json({ ok: false, error: { type: 'validation', message: 'Storage failure' } })
			}
			if (request.method === 'user-chat.sendMessage' && request.input?.content !== undefined) {
				sent.push(request.input.content)
				return Response.json({ ok: true, value: {} })
			}
			if (request.method === 'sessions.get') {
				return Response.json({ ok: true, value: { status: 'active', presetId: 'preset', entryAgentId: 'agent-1', agentCount: 1 } })
			}
			if (request.method === 'user-chat.getMessages') return Response.json({ ok: true, value: { messages: [] } })
			if (request.method === 'uploads.listPending') {
				let uploads: ServerUpload[]
				if (deleteFailed) {
					recoveryListRequested.resolve()
					await recoveryList
					if (listedAfterFailure === 'list failure') throw new TypeError('Failed to fetch')
					uploads = listedAfterFailure
				} else {
					loadListRequested.resolve()
					uploads = await loadList.promise
				}
				return Response.json({ ok: true, value: { uploads: uploads.map((upload) => ({ ...upload, filename: 'logo.png', mimeType: 'image/png', size: 1, createdAt: 1 })) } })
			}
			return Response.json({ ok: false, error: { type: 'not_found', message: 'not mocked' } })
		})
		const consoleSpy = spyOn(console, 'error').mockImplementation(() => {})
		return {
			post,
			deleteAnswer,
			loadList,
			loadListRequested: loadListRequested.promise,
			recoveryListRequested: recoveryListRequested.promise,
			deleted,
			sent,
			restore() {
				consoleSpy.mockRestore()
				fetchSpy.mockRestore()
				connectSpy.mockRestore()
			},
		}
	}

	const attachmentIds = () => [...useSessionStore.getState().pendingAttachments.keys()]

	const inFlight = () => hasInFlightAttachments(useSessionStore.getState())

	function startSession(pendingAttachments: Map<string, PendingAttachment> = new Map()): void {
		useSessionStore.setState({ sessionId: SessionId('session-1'), entryAgentId: 'agent-1', messages: [], pendingQuestions: [], pendingAttachments })
	}

	it('stays disabled from the removal of an uploading attachment until the server deleted the upload', async () => {
		startSession()
		const server = mockServer()
		try {
			const upload = useSessionStore.getState().uploadFile(new File(['png'], 'logo.png', { type: 'image/png' }))
			const [tempId] = useSessionStore.getState().pendingAttachments.keys()
			if (tempId === undefined) throw new Error('uploadFile added no attachment')
			useSessionStore.getState().removeAttachment(tempId)
			expect([...useSessionStore.getState().pendingAttachments.keys()]).toEqual([])
			expect(inFlight()).toBe(true)
			await useSessionStore.getState().sendMessage('Without the logo')

			server.post.resolve('upload-7')
			await upload
			await until(() => server.deleted.length > 0)
			expect(server.deleted).toEqual(['upload-7'])
			expect(inFlight()).toBe(true)
			await useSessionStore.getState().sendMessage('Without the logo')

			server.deleteAnswer.resolve('ok')
			await until(() => !inFlight())
			await useSessionStore.getState().sendMessage('Without the logo')
			expect(server.sent).toEqual(['Without the logo'])
		} finally {
			server.restore()
		}
	})

	it('enables Send again when the POST of the removed upload fails', async () => {
		startSession()
		const server = mockServer()
		try {
			const upload = useSessionStore.getState().uploadFile(new File(['png'], 'logo.png', { type: 'image/png' }))
			const [tempId] = useSessionStore.getState().pendingAttachments.keys()
			if (tempId === undefined) throw new Error('uploadFile added no attachment')
			useSessionStore.getState().removeAttachment(tempId)
			server.post.resolve('network failure')
			await upload
			expect(inFlight()).toBe(false)
			expect(server.deleted).toEqual([])
		} finally {
			server.restore()
		}
	})

	it.each(['ok', 'error'] as const)('stays disabled after removing a ready attachment until the delete answers (%s)', async (answer) => {
		startSession(new Map([['upload-1', { uploadId: 'upload-1', filename: 'logo.png', status: 'ready' }]]))
		const server = mockServer()
		try {
			useSessionStore.getState().removeAttachment('upload-1')
			expect(inFlight()).toBe(true)
			await until(() => server.deleted.length > 0)
			await useSessionStore.getState().sendMessage('Without the logo')
			expect(server.sent).toEqual([])

			server.deleteAnswer.resolve(answer)
			await until(() => !inFlight())
			expect(attachmentIds()).toEqual([])
		} finally {
			server.restore()
		}
	})

	it('shows the attachment again when the delete fails and the server still offers it', async () => {
		startSession(new Map([['upload-1', { uploadId: 'upload-1', filename: 'logo.png', status: 'ready' }]]))
		const server = mockServer([{ uploadId: 'upload-1', status: 'ready' }])
		try {
			useSessionStore.getState().removeAttachment('upload-1')
			server.deleteAnswer.resolve('error')
			await until(() => useSessionStore.getState().releasingUploads.size === 0)
			// Send now goes out with the file, and the composer says so.
			expect(useSessionStore.getState().pendingAttachments.get('upload-1')?.status).toBe('ready')
			expect(inFlight()).toBe(false)
		} finally {
			server.restore()
		}
	})

	it('shows the upload of a removed uploading attachment when its delete fails and the server still offers it', async () => {
		startSession()
		const server = mockServer([{ uploadId: 'upload-7', status: 'processing' }])
		try {
			const upload = useSessionStore.getState().uploadFile(new File(['png'], 'logo.png', { type: 'image/png' }))
			const [tempId] = attachmentIds()
			if (tempId === undefined) throw new Error('uploadFile added no attachment')
			useSessionStore.getState().removeAttachment(tempId)
			server.post.resolve('upload-7')
			await upload
			server.deleteAnswer.resolve('error')
			await until(() => useSessionStore.getState().releasingUploads.size === 0)
			expect(useSessionStore.getState().pendingAttachments.get('upload-7')?.status).toBe('processing')
		} finally {
			server.restore()
		}
	})

	it.each(['ready', 'processing'] as const)('shows a %s attachment again as last known when neither the delete nor the list answers', async (status) => {
		startSession(new Map([['upload-1', { uploadId: 'upload-1', filename: 'logo.png', status }]]))
		const server = mockServer('list failure')
		try {
			useSessionStore.getState().removeAttachment('upload-1')
			server.deleteAnswer.resolve('error')
			await until(() => useSessionStore.getState().releasingUploads.size === 0)
			// Never hidden while Send is enabled: it waits for a processing one and carries a ready one visibly.
			expect(useSessionStore.getState().pendingAttachments.get('upload-1')?.status).toBe(status)
			expect(inFlight()).toBe(status === 'processing')
		} finally {
			server.restore()
		}
	})

	it('restores the status a notification brought while the delete failed, not the older one the list took', async () => {
		startSession(new Map([['upload-1', { uploadId: 'upload-1', filename: 'logo.png', status: 'processing' }]]))
		const recoveryList = Promise.withResolvers<void>()
		const server = mockServer([{ uploadId: 'upload-1', status: 'processing' }], recoveryList.promise)
		try {
			useSessionStore.getState().removeAttachment('upload-1')
			server.deleteAnswer.resolve('error')
			await server.recoveryListRequested
			useSessionStore.getState().handleServerMessage('uploadStatusChanged', { sessionId: 'session-1', uploadId: 'upload-1', status: 'ready' })
			recoveryList.resolve()
			await until(() => useSessionStore.getState().releasingUploads.size === 0)
			expect(useSessionStore.getState().pendingAttachments.get('upload-1')?.status).toBe('ready')
			expect(inFlight()).toBe(false)
		} finally {
			server.restore()
		}
	})

	// `useChat` reloads the session after a reconnect; the load's list may still name the upload being deleted.
	it.each(['before', 'after'] as const)('does not restore it in a reload that took its list during the delete and ends %s it', async (loadEnds) => {
		startSession(new Map([['upload-1', { uploadId: 'upload-1', filename: 'logo.png', status: 'processing' }]]))
		const server = mockServer()
		try {
			useSessionStore.getState().removeAttachment('upload-1')
			const load = useSessionStore.getState().loadSession(SessionId('session-1'), 'project-1')
			await server.loadListRequested
			if (loadEnds === 'before') {
				server.loadList.resolve([{ uploadId: 'upload-1', status: 'processing' }])
				await load
				expect(attachmentIds()).toEqual([])
				server.deleteAnswer.resolve('ok')
			} else {
				server.deleteAnswer.resolve('ok')
				await until(() => useSessionStore.getState().releasingUploads.size === 0)
				server.loadList.resolve([{ uploadId: 'upload-1', status: 'processing' }])
				await load
			}
			await until(() => !inFlight())
			expect(useSessionStore.getState().status).toBe('active')
			expect(attachmentIds()).toEqual([])
		} finally {
			server.restore()
		}
	})

	it('does not hold Send in another session', async () => {
		startSession(new Map([['upload-1', { uploadId: 'upload-1', filename: 'logo.png', status: 'ready' }]]))
		const server = mockServer()
		try {
			useSessionStore.getState().removeAttachment('upload-1')
			useSessionStore.setState({ sessionId: SessionId('session-2') })
			expect(inFlight()).toBe(false)
			server.deleteAnswer.resolve('ok')
			await until(() => useSessionStore.getState().releasingUploads.size === 0)
		} finally {
			server.restore()
		}
	})
})

describe('the error of a failed send', () => {
	type SendAnswer = 'accepted' | 'lost'
	let sends: Array<PromiseWithResolvers<SendAnswer>>
	let restore: () => void

	const store = () => useSessionStore.getState()
	/** Starts a send and returns how to end it. */
	const startSend = (text: string) => {
		const sent = store().sendMessage(text)
		const request = sends.at(-1)
		if (!request) throw new Error('No request went out')
		return (answer: SendAnswer) => {
			request.resolve(answer)
			return sent
		}
	}

	beforeEach(() => {
		sends = []
		const consoleSpy = spyOn(console, 'error').mockImplementation(() => {})
		const fetchSpy = spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
			const body = String(init?.body)
			if (body.includes('"user-chat.answerQuestion"')) throw new Error('Failed to fetch')
			if (!body.includes('"user-chat.sendMessage"')) return Response.json({ ok: false, error: { type: 'not_found', message: 'not mocked' } })
			const request = Promise.withResolvers<SendAnswer>()
			sends.push(request)
			const messageId = `m${sends.length}`
			if (await request.promise === 'lost') throw new Error('Failed to fetch')
			return Response.json({ ok: true, value: { messageId } })
		})
		restore = () => {
			fetchSpy.mockRestore()
			consoleSpy.mockRestore()
		}
		useSessionStore.setState({ sessionId: SessionId('session-1'), entryAgentId: 'agent-1', status: 'active', error: null })
	})

	afterEach(() => {
		store().clearSession()
		restore()
	})

	it.each(['Make it green', 'Make it blue'])('goes away once a later message is accepted (%s)', async (later) => {
		await startSend('Make it blue')('lost')
		expect(store().error).toBe('Failed to fetch')
		expect(await startSend(later)('accepted')).toBe(true)
		expect(store().error).toBeNull()
	})

	it('goes away when the chat shows a later message whose response got lost', async () => {
		await startSend('Make it blue')('lost')
		const endLater = startSend('Make it green')
		useSessionStore.setState({ messages: [...store().messages, { type: 'user_message', messageId: ChatMessageId('m9'), content: 'Make it green', timestamp: 1 }] })
		expect(await endLater('lost')).toBe(true)
		expect(store().error).toBeNull()
	})

	it('gives way to the same error of a load, which stays', async () => {
		const connected = Promise.withResolvers<void>()
		const connectSpy = spyOn(useConnectionStore.getState(), 'connect').mockImplementation(() => connected.promise)
		try {
			const loading = store().loadSession(SessionId('session-1'), 'project-1')
			await startSend('Make it blue')('lost')
			connected.reject(new Error('Failed to fetch'))
			await loading
			expect(store().status).toBe('error')
			await startSend('Make it green')('accepted')
			expect(store().error).toBe('Failed to fetch')
		} finally {
			connectSpy.mockRestore()
		}
	})

	it('stays when a message sent earlier is accepted', async () => {
		const endFirst = startSend('Make it blue')
		await startSend('Make it green')('lost')
		await endFirst('accepted')
		expect(store().error).toBe('Failed to fetch')
	})

	it.each(['The agent crashed', 'Failed to fetch'])('gives way to an error of the server, which stays (%s)', async (message) => {
		await startSend('Make it blue')('lost')
		store().handleServerMessage('error', { message })
		await startSend('Make it green')('accepted')
		expect(store().error).toBe(message)
	})

	it.each([
		['one answer', () => store().answerQuestion(question.questionId, 'This one')],
		['all answers', () => store().submitAllAnswers()],
	])('gives way to the same error of %s, which stays', async (_name, answer) => {
		await startSend('Make it blue')('lost')
		useSessionStore.setState({ pendingQuestions: [question], draftAnswers: new Map([[question.questionId, 'This one']]) })
		await answer()
		expect(store().error).toBe('Failed to fetch')
		useSessionStore.setState({ pendingQuestions: [] })
		await startSend('Make it green')('accepted')
		expect(store().error).toBe('Failed to fetch')
	})
})
