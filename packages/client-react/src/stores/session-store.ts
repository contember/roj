import type { AskUserInputType, ChatMessage } from '@roj-ai/shared'
import { AgentId, ChatMessageId, SessionId, UploadId } from '@roj-ai/shared'
import { useEffect } from 'react'
import { create } from 'zustand'
import { api, configureProjectId, instanceApi, RpcError, unwrap } from '@roj-ai/client'
import { type ConnectionStatus, useConnectionStore } from './connection-store.js'

function isChatMessage(msg: unknown): msg is ChatMessage {
	return typeof msg === 'object' && msg !== null && 'type' in msg && 'timestamp' in msg
}

export interface PendingQuestion {
	questionId: string
	question: string
	inputType: AskUserInputType
	timestamp: number
}

function unansweredQuestions(messages: ChatMessage[]): PendingQuestion[] {
	return messages
		.filter((msg): msg is Extract<ChatMessage, { type: 'ask_user' }> => msg.type === 'ask_user' && !msg.answered)
		.map((msg) => ({
			questionId: msg.questionId,
			question: msg.question,
			inputType: msg.inputType,
			timestamp: msg.timestamp,
		}))
}

interface PendingMessageData {
	content: string
	timestamp: number
}

/** `conflict`: the question was answered before with something else, which the agent keeps; the later answer was not taken. */
export type QuestionSubmitStatus = 'idle' | 'submitting' | 'success' | 'error' | 'conflict'

export interface PendingAttachment {
	uploadId: string
	filename: string
	/**
	 * - `uploading`: HTTP POST in flight (client→server)
	 * - `processing`: server received the file and is preprocessing (e.g. vision-LLM annotation)
	 * - `ready` / `failed`: terminal states from the server
	 */
	status: 'uploading' | 'processing' | 'ready' | 'failed'
	error?: string
}

function withoutAttachments(attachments: ReadonlyMap<string, PendingAttachment>, uploadIds: readonly string[]): Map<string, PendingAttachment> {
	const remaining = new Map(attachments)
	for (const uploadId of uploadIds) remaining.delete(uploadId)
	return remaining
}

/** The server's reason for a failed upload; a server older than the `error` field of `uploads.listPending` sends none. */
function uploadFailure(status: PendingAttachment['status'], error: string | undefined): string | undefined {
	return status === 'failed' ? (error ?? 'Processing failed') : undefined
}

/**
 * Settles attachments that were `processing` when the server listed its unconsumed uploads and still are. One the list
 * lacks was delivered, deleted or rejected meanwhile; one that started processing later may postdate the list.
 */
function withServerUploadStatus(
	attachments: ReadonlyMap<string, PendingAttachment>,
	processingWhenListed: ReadonlySet<string>,
	serverUploads: ReadonlyArray<{ uploadId: string; status: 'processing' | 'ready' | 'failed'; error?: string }>,
): Map<string, PendingAttachment> {
	const serverUploadById = new Map(serverUploads.map((upload) => [upload.uploadId, upload]))
	const updated = new Map<string, PendingAttachment>()
	for (const [uploadId, attachment] of attachments) {
		if (attachment.status !== 'processing' || !processingWhenListed.has(uploadId)) {
			updated.set(uploadId, attachment)
			continue
		}
		const upload = serverUploadById.get(uploadId)
		if (upload === undefined) continue
		updated.set(uploadId, { ...attachment, status: upload.status, error: uploadFailure(upload.status, upload.error) })
	}
	return updated
}

/**
 * Send and Submit wait for an attachment still on its way, which the server delivers with the message sent after it
 * is ready, and for a removed upload the server has not released yet, which it would deliver with that message.
 */
export function hasInFlightAttachments(state: {
	sessionId: SessionId | null
	pendingAttachments: ReadonlyMap<string, PendingAttachment>
	releasingUploads: ReadonlyMap<string, SessionId>
}): boolean {
	return [...state.pendingAttachments.values()].some((attachment) => attachment.status === 'uploading' || attachment.status === 'processing')
		|| [...state.releasingUploads.values()].some((sessionId) => sessionId === state.sessionId)
}

export interface ServiceInfo {
	serviceType: string
	status: string
	port?: number
	code?: string
}

interface SessionState {
	sessionId: SessionId | null
	projectId: string | null
	presetId: string | null
	entryAgentId: string | null
	status: 'idle' | 'loading' | 'active' | 'closed' | 'error'
	messages: ChatMessage[]
	pendingQuestions: PendingQuestion[]
	draftAnswers: Map<string, unknown>
	questionSubmitStatus: Map<string, QuestionSubmitStatus>
	isAgentTyping: boolean
	isAgentConnected: boolean
	error: string | null

	// Map of agentIds currently in the 'thinking' state to the agent's
	// definitionName (e.g. 'orchestrator', 'content-planner'). The SDK fires
	// `agentStatus` per agent (entry + sub-agents), so a single boolean would
	// flip-flop when sub-agents finish before the entry agent. `isAgentTyping`
	// is derived from `activeAgents.size > 0`. The value carries the human-
	// readable agent name so the UI can show "content-planner is thinking".
	activeAgents: Map<string, string>

	// Optimistic messages (before server ack)
	pendingMessages: Map<string, PendingMessageData>

	// Pending attachments for next message
	pendingAttachments: Map<string, PendingAttachment>

	/**
	 * Uploads removed from the composer that the server may still hold, by upload ID (temp ID while the POST runs), with
	 * their session. Kept across loads and clears, which must not restore them: each leaves when its delete or POST answers.
	 */
	releasingUploads: Map<string, SessionId>

	/**
	 * Text in the message field, by session; under `null` while none is open. Kept across loads and clears, as a host
	 * may take the field away meanwhile, for example while a question waits.
	 */
	draftMessages: Map<SessionId | null, string>

	// Message context (invisible to user, visible to LLM)
	messageContext: string | null

	// Services (dev preview, etc.)
	services: Map<string, ServiceInfo>

	// Session state (from sessionState plugin)
	sessionState: Record<string, unknown>

	// Instance init progress (received via WebSocket)
	initStatus: 'connecting' | 'initializing' | 'ready' | 'failed'
	initSteps: Array<{ step: string; detail?: string; timestamp: number }>

	// Actions
	/** Ends with the status `error` after `LOAD_LIMIT_MS`, or when `signal` aborts. A load given up writes nothing any more. */
	loadSession: (sessionId: SessionId, projectId: string, options?: { signal?: AbortSignal }) => Promise<void>
	/** The last load ended because it got no answer in time, so another one may succeed. */
	loadTimedOut: boolean
	/**
	 * Tells whether the server confirmed the message. On `false` the chat does not show it, so the caller should keep
	 * its text; when only the response got lost, the server has the message all the same.
	 */
	sendMessage: (content: string) => Promise<boolean>
	setDraftMessage: (sessionId: SessionId | null, text: string) => void
	uploadFile: (file: File, callbacks?: UploadFileCallbacks) => Promise<void>
	removeAttachment: (uploadId: string) => void
	answerQuestion: (questionId: string, answer: unknown) => Promise<void>
	/** `undefined` removes the draft: the question counts as not answered. */
	setDraftAnswer: (questionId: string, answer: unknown) => void
	submitAllAnswers: () => Promise<void>
	setMessageContext: (context: string | null) => void
	clearSession: () => void
	fetchServiceUrl: (instanceId: string, sessionId: string, serviceType: string) => void
	fetchAllServiceUrls: (sessionId: string) => void
	updateSessionState: (updates: Record<string, unknown>) => Promise<void>

	// Internal
	handleServerMessage: (type: string, payload: unknown) => void
}

let loadGeneration = 0

/** Waking a paused agent can take tens of seconds; past this nobody waits for the answer. */
const LOAD_LIMIT_MS = 60_000

/** Whether to load the session again by itself. A load that ran out of time leaves the connection as it is, often a working one. */
export function needsReload(session: Pick<SessionState, 'status' | 'loadTimedOut'>, connectionStatus: ConnectionStatus): boolean {
	if (session.status === 'idle') return false
	return session.loadTimedOut || connectionStatus === 'disconnected' || connectionStatus === 'error'
}

/** The only load that may still write into the store. */
let runningLoad: AbortController | null = null

function giveUpRunningLoad(): void {
	loadGeneration++
	runningLoad?.abort()
	runningLoad = null
	// Reads that began before write nothing any more, even when their answer never comes.
	historyReads.clear()
}

/** Settles as `work`, or rejects at once when `signal` aborts: opening a WebSocket cannot be aborted. */
function unlessAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
	return new Promise((resolve, reject) => {
		signal.addEventListener('abort', () => reject(signal.reason), { once: true })
		work.then(resolve, reject)
	})
}

/** A read of the chat's history, with what came to the chat since it began: the answer may lack it. */
interface HistoryRead {
	sessionId: SessionId
	/** The order in which reads asked the server for the messages. */
	order: number
	/** Keys of the messages the server accepted from the user, and of those the agent sent. The chat shows them already. */
	arrived: Set<string>
	/** By question ID. */
	answers: Map<string, unknown>
}

/** With the type, as an older server could give two messages that came at once the same ID. */
function chatMessageKey(message: ChatMessage): string {
	return `${message.type}:${message.type === 'ask_user' ? message.questionId : message.messageId}`
}

/** IDs of messages and questions repeat across sessions, so each read takes only what belongs to its own. */
const historyReads = new Set<HistoryRead>()
let lastReadOrder = 0
/** The read that the chat shows, and the latest one that had asked by then. */
let shownRead: { order: number; revision: number | undefined; lastOrderThen: number } = { order: 0, revision: undefined, lastOrderThen: 0 }

/**
 * Whether the chat shows a newer list than this one. Requests can overtake each other on the network, so for reads that
 * ran at once the server's revision decides. One that asked later saw the newer state, also in a session restored to an
 * earlier point. An older server sends no revision; the order of asking has to do then.
 */
function isOutdated(read: HistoryRead, revision: number | undefined): boolean {
	if (read.order > shownRead.lastOrderThen) return false
	if (revision === undefined || shownRead.revision === undefined) return read.order < shownRead.order
	return revision < shownRead.revision
}

function startHistoryRead(sessionId: SessionId): HistoryRead {
	const read: HistoryRead = { sessionId, order: ++lastReadOrder, arrived: new Set(), answers: new Map() }
	historyReads.add(read)
	return read
}

function noteInReads(sessionId: SessionId, note: (read: HistoryRead) => void): void {
	for (const read of historyReads) if (read.sessionId === sessionId) note(read)
}

/**
 * Shows what a read found: the server's history, what came meanwhile, and the drafts of questions still open.
 * Does nothing when a newer list is shown already.
 */
function showHistory(read: HistoryRead, listed: ChatMessage[], revision: number | undefined): void {
	if (isOutdated(read, revision)) return
	shownRead = { order: read.order, revision, lastOrderThen: lastReadOrder }
	const { messages: shown, pendingMessages, draftAnswers, questionSubmitStatus } = useSessionStore.getState()
	const listedKeys = new Set(listed.map(chatMessageKey))
	const listedDeliveries = new Set(listed.flatMap((m) => (m.type === 'user_message' && m.deliveryId !== undefined ? [m.deliveryId] : [])))
	const landedIds = new Set([...sendsInFlight].flatMap(([send, shownAs]) => (listedDeliveries.has(send.deliveryId) ? [shownAs] : [])))
	const messages = [
		...listed.map((m) => (m.type === 'ask_user' && !m.answered && read.answers.has(m.questionId) ? { ...m, answered: true, answer: read.answers.get(m.questionId) } : m)),
		...shown.filter((m) => {
			// A send still in flight is not on the server yet, unless the list names its delivery.
			if (m.type === 'user_message' && pendingMessages.has(m.messageId)) return !landedIds.has(m.messageId)
			const key = chatMessageKey(m)
			return read.arrived.has(key) && !listedKeys.has(key)
		}),
	]
	const pendingQuestions = unansweredQuestions(messages)
	const open = new Set(pendingQuestions.map((q) => q.questionId))
	const shownKeys = new Set(shown.map(chatMessageKey))
	const agentWrote = listed.some((m) => m.type !== 'user_message' && !shownKeys.has(chatMessageKey(m)))
	if (agentWrote) conversationTurns++
	const undecided = settleUnconfirmedSends(read, listed, agentWrote)
	const submitStatus = new Map([...questionSubmitStatus].filter(([questionId, status]) => open.has(questionId) || status === 'conflict'))
	for (const m of listed) {
		// The user tried to send another answer than the one the agent has.
		if (
			m.type === 'ask_user' && m.answered && questionSubmitStatus.get(m.questionId) === 'error'
			&& draftAnswers.has(m.questionId) && !isSameAnswer(draftAnswers.get(m.questionId), m.answer)
		) submitStatus.set(m.questionId, 'conflict')
	}
	useSessionStore.setState({
		messages,
		pendingQuestions,
		draftAnswers: new Map([...draftAnswers].filter(([questionId]) => open.has(questionId))),
		questionSubmitStatus: submitStatus,
	})
	if (undecided) refreshHistory(read.sessionId)
}

/** As JSON, the form in which an answer is sent and stored. The order in which choices were picked says nothing. */
function isSameAnswer(a: unknown, b: unknown): boolean {
	const [first, second] = [a, b].map((answer) => JSON.stringify(Array.isArray(answer) ? [...answer].sort() : answer))
	return first === second
}

function isAnswerConflict(error: { type: string }): boolean {
	return error.type === 'user_chat_answer_conflict'
}

/** A message whose sending failed, maybe only after the server took it. */
interface UnconfirmedSend {
	sessionId: SessionId
	content: string
	context: string | undefined
	attachmentIds: ReadonlySet<string>
	deliveryId: string
	/** The order in which messages were first sent. */
	order: number
	/** Messages that are not this one: those with the same text that the chat showed before, and those of the sends around it. */
	earlierIds: Set<string>
	/** The conversation went on, so the same text is a new message. Kept until a read tells whether the server has this one. */
	isOver: boolean
	/** The latest read asked before the failure. Only a later one can tell that the server does not have the message. */
	failedAfterRead: number
}

/**
 * Newest first. The same text sent again goes out as the same delivery, so that the agent gets it once. No longer when
 * the conversation goes on or the chat shows the message: the same text is a new message then, and must not be dropped.
 */
let unconfirmedSends: UnconfirmedSend[] = []
let lastSendOrder = 0
/** How many times the agent wrote or the user answered. */
let conversationTurns = 0

/** What the user writes from now on is not a repeat. Shows first whether the server had the messages it did not confirm. */
function noteConversationTurn(sessionId: SessionId): void {
	conversationTurns++
	if (!unconfirmedSends.some((send) => send.sessionId === sessionId && !send.isOver)) return
	unconfirmedSends = unconfirmedSends.map((send) => (send.sessionId === sessionId ? { ...send, isOver: true } : send))
	if (useSessionStore.getState().sessionId === sessionId) refreshHistory(sessionId)
}

/** With the ID under which the chat shows the message until the server accepts it. */
const sendsInFlight = new Map<UnconfirmedSend, string>()

/** Counts every call that sends, also a repeat, which keeps the `order` of its first send. */
let lastSendAttempt = 0
/** The attempt whose failure `error` shows. Reset with every other error, as two can have the same text. */
let failedAttemptShown: number | null = null

/** What an accepted send changes in `error`: the failure of an attempt before it is over, any other error stays. */
function withoutEarlierSendError(acceptedAttempt: number): { error?: null } {
	if (failedAttemptShown === null || failedAttemptShown > acceptedAttempt) return {}
	failedAttemptShown = null
	return { error: null }
}

/** The message is this send, so another one with the same text must not be taken for it. */
function claimMessage(send: UnconfirmedSend, messageId: string): void {
	for (const other of [...sendsInFlight.keys(), ...unconfirmedSends]) {
		if (other.deliveryId !== send.deliveryId && other.sessionId === send.sessionId) other.earlierIds.add(messageId)
	}
}

/** Claims the message that the send became, if `messages` have it. By text only where the server does not name the delivery. */
function claimLanded(messages: ChatMessage[], send: UnconfirmedSend): boolean {
	const listed = messages.filter((m) => m.type === 'user_message')
	const landed = listed.find((m) => m.deliveryId === send.deliveryId)
		?? listed.find((m) => m.deliveryId === undefined && m.content === send.content && !send.earlierIds.has(m.messageId))
	if (landed === undefined) return false
	claimMessage(send, landed.messageId)
	return true
}

/** Forgets the sends the read decided. Tells whether it leaves one that is over and that only a later read can decide. */
function settleUnconfirmedSends(read: HistoryRead, listed: ChatMessage[], agentWrote: boolean): boolean {
	const landed: UnconfirmedSend[] = []
	const missing: UnconfirmedSend[] = []
	// Oldest first: of two with the same text, one listed message is the first.
	for (const send of [...unconfirmedSends].reverse()) {
		if (send.sessionId !== read.sessionId) continue
		if (claimLanded(listed, send)) landed.push(send)
		else missing.push({ ...send, isOver: send.isOver || agentWrote })
	}
	const kept = missing.filter((send) => !send.isOver || read.order <= send.failedAfterRead)
	unconfirmedSends = [...unconfirmedSends.filter((send) => send.sessionId !== read.sessionId), ...kept.reverse()]
	takeOutOfComposer(read.sessionId, landed.filter((send) => !missing.some(({ content }) => content === send.content)))
	return kept.some((send) => send.isOver)
}

/** The composer got the text and files back when the sending failed, but the server has them. */
function takeOutOfComposer(sessionId: SessionId, landed: UnconfirmedSend[]): void {
	const { draftMessages, setDraftMessage, pendingAttachments } = useSessionStore.getState()
	const draft = draftMessages.get(sessionId) ?? ''
	// Longest first: one text can be the beginning of another.
	const texts = landed.map((send) => send.content).sort((a, b) => b.length - a.length)
	// `MessageInput` puts each text that came back on lines of its own, before what was typed since.
	let rest = draft
	for (let text = texts.find((t) => startsWithLines(rest, t)); text !== undefined; text = texts.find((t) => startsWithLines(rest, t))) {
		texts.splice(texts.indexOf(text), 1)
		rest = rest.trimStart().slice(text.length).replace(/^[^\S\n]*\n?/, '')
	}
	if (rest !== draft) setDraftMessage(sessionId, rest)
	const attachmentIds = landed.flatMap((send) => [...send.attachmentIds])
	markGone(attachmentIds)
	useSessionStore.setState({ pendingAttachments: withoutAttachments(pendingAttachments, attachmentIds) })
}

function startsWithLines(draft: string, text: string): boolean {
	const start = draft.trimStart()
	return start.startsWith(text) && /^[^\S\n]*(\n|$)/.test(start.slice(text.length))
}

/** The server refused these before it took the message, or would refuse every repeat of the delivery. */
function isRefusedForGood(error: unknown): boolean {
	return error instanceof RpcError && ['validation_error', 'user_chat_delivery_conflict'].includes(error.error.type)
}

/**
 * Takes out the unconfirmed send that this one repeats. One with a file attached since is a new message: the server
 * would take it for the first one and not deliver the file.
 */
function takeRepeatedSend(sessionId: SessionId, content: string, attachmentIds: readonly string[]): UnconfirmedSend | undefined {
	const repeated = unconfirmedSends.find((send) =>
		!send.isOver && send.sessionId === sessionId && send.content === content && attachmentIds.every((id) => send.attachmentIds.has(id))
	)
	unconfirmedSends = unconfirmedSends.filter((send) => send !== repeated)
	return repeated
}

/** Shows a message or question a notification brought, unless a read has listed it already, and keeps it through running reads. */
function showArrived(message: ChatMessage): void {
	const { sessionId, messages: shown } = useSessionStore.getState()
	const key = chatMessageKey(message)
	if (sessionId) noteConversationTurn(sessionId)
	if (sessionId) noteInReads(sessionId, (read) => read.arrived.add(key))
	if (shown.some((m) => chatMessageKey(m) === key)) return
	const messages = [...shown, message]
	useSessionStore.setState({ messages, ...(message.type === 'ask_user' ? { pendingQuestions: unansweredQuestions(messages) } : {}) })
}

/** Shows a user message a notification brought: from a host or another client, or one this client sends, whose answer is still to come. */
function showUserMessage(sessionId: SessionId, message: Extract<ChatMessage, { type: 'user_message' }>): void {
	const sends = [...sendsInFlight].filter(([send]) => send.sessionId === sessionId)
	const own = sends.find(([send]) => send.deliveryId === message.deliveryId)
	// An older server does not name the delivery. The answer to the send shows the message then.
	if (own === undefined && message.deliveryId === undefined && sends.some(([send]) => send.content === message.content)) return
	const key = chatMessageKey(message)
	noteInReads(sessionId, (read) => read.arrived.add(key))
	const { messages: shown } = useSessionStore.getState()
	if (!shown.some((m) => chatMessageKey(m) === key)) {
		const optimistic = shown.find((m) => m.type === 'user_message' && m.messageId === own?.[1])
		// The one the sender sees keeps its text: when only files are sent, the server has another.
		const messages = optimistic?.type === 'user_message'
			? shown.map((m) => (m === optimistic ? { ...message, content: optimistic.content } : m))
			: [...shown, message]
		useSessionStore.setState({ messages })
	}
	// The server has a message whose sending failed here: the read takes it out of the composer.
	if (unconfirmedSends.some((send) => send.sessionId === sessionId && send.deliveryId === message.deliveryId)) refreshHistory(sessionId)
}

const HISTORY_READ_ATTEMPTS = 3
const HISTORY_READ_PAUSE_MS = 2_000

/** Reads the chat again in the background and keeps the shown one meanwhile. A read that hangs is given up; that one and one that fails are repeated. */
function refreshHistory(sessionId: SessionId, attempt = 1): void {
	const thisGeneration = loadGeneration
	const read = startHistoryRead(sessionId)
	const request = new AbortController()
	const limit = setTimeout(() => request.abort(), LOAD_LIMIT_MS)
	api.call('user-chat.getMessages', { sessionId }, { signal: request.signal })
		.then((result) => {
			// A load that began since reads the chat itself.
			if (thisGeneration !== loadGeneration) return
			const { messages: listed, revision } = unwrap(result)
			const messages = listed.filter(isChatMessage)
			if (messages.length > 0) showHistory(read, messages, revision)
		})
		.catch(() => {
			const readAgain = () => {
				if (attempt < HISTORY_READ_ATTEMPTS && thisGeneration === loadGeneration) refreshHistory(sessionId, attempt + 1)
			}
			if (request.signal.aborted) readAgain()
			else setTimeout(readAgain, HISTORY_READ_PAUSE_MS)
		})
		.finally(() => {
			clearTimeout(limit)
			historyReads.delete(read)
		})
}

/**
 * Closes the refused questions with the answers the agent has: which of several were refused shows only when the chat is
 * read again. Files that went out with those answers leave the composer.
 */
function settleRefusedAnswers(sessionId: SessionId, attachmentIds: readonly string[]): void {
	refreshHistory(sessionId)
	if (attachmentIds.length === 0) return
	const thisGeneration = loadGeneration
	api.call('uploads.listPending', { sessionId })
		.then((result) => {
			if (thisGeneration !== loadGeneration || !result.ok) return
			const pending = new Set<string>(result.value.uploads.map((upload) => upload.uploadId))
			const delivered = attachmentIds.filter((id) => !pending.has(id))
			markGone(delivered)
			useSessionStore.setState({ pendingAttachments: withoutAttachments(useSessionStore.getState().pendingAttachments, delivered) })
		})
		.catch(() => {})
}

/**
 * The IDs `uploadFile` gives an upload, so a caller can track its own uploads in `pendingAttachments`: the temp ID
 * synchronously, before the first `await`; the server's ID when the POST answers, before the attachment is re-keyed
 * to it, and only while the attachment is still offered in the session it was posted to. An attachment can leave
 * without a callback (removal elsewhere, a send, a session switch), so filter tracked IDs by `pendingAttachments`.
 */
export interface UploadFileCallbacks {
	onTemporaryId?: (temporaryId: string) => void
	onServerId?: (temporaryId: string, serverId: string) => void
}

/** Runs a caller's callback so that its exception cannot derail the upload's own bookkeeping. */
function notifyCaller(callback: () => void): void {
	try {
		callback()
	} catch (error) {
		console.error('An uploadFile callback threw:', error)
	}
}

type UploadStatusUpdate = { status: 'processing' | 'ready' | 'failed'; error?: string }

/**
 * Status notifications for uploads whose POST has not answered yet: the server notifies, and may finish processing,
 * before its response names the upload. Kept only while a POST is in flight, applied when it answers.
 */
const earlyUploadStatuses = new Map<string, UploadStatusUpdate>()

/** Upload POSTs not answered yet, by temp ID, with the session each was posted to. Removing the attachment drops its entry. */
const inFlightUploads = new Map<string, { sessionId: SessionId; filename: string }>()

/**
 * The last known state of each upload being released, by upload ID, kept current by status notifications: what a
 * failed delete restores, as the server keeps the upload and its notifications skip a removed attachment.
 */
const releasedAttachments = new Map<string, PendingAttachment>()

/** Uploads removed or delivered with a message since the latest load began; its `uploads.listPending` may predate that. */
const goneSinceLoadStart = new Set<string>()

function markGone(uploadIds: Iterable<string>): void {
	for (const uploadId of uploadIds) goneSinceLoadStart.add(uploadId)
}

/**
 * A load's restored attachments plus what the server's list cannot show: uploads of the loaded session whose POST is
 * still in flight, and attachments added while the load ran (a POST that answered after the list was taken).
 */
function withUnlistedAttachments(
	restored: ReadonlyMap<string, PendingAttachment>,
	current: ReadonlyMap<string, PendingAttachment>,
	atLoadStart: ReadonlyMap<string, PendingAttachment>,
	releasing: ReadonlyMap<string, SessionId>,
	sessionId: SessionId,
): Map<string, PendingAttachment> {
	const merged = new Map(restored)
	for (const [tempId, upload] of inFlightUploads) {
		if (upload.sessionId === sessionId) merged.set(tempId, { uploadId: tempId, filename: upload.filename, status: 'uploading' })
	}
	for (const [uploadId, attachment] of current) {
		if (attachment.status === 'uploading') continue
		const listed = restored.get(uploadId)
		if (listed === undefined) {
			// A POST that settled during the load, including one that failed and so never reaches the list.
			const statusAtLoadStart = atLoadStart.get(uploadId)?.status
			if (statusAtLoadStart === undefined || statusAtLoadStart === 'uploading') merged.set(uploadId, attachment)
			continue
		}
		// Processing only moves on to ready or failed, so a notification that came after the list is the newer status.
		if (listed.status === 'processing' && attachment.status !== 'processing') merged.set(uploadId, attachment)
	}
	for (const uploadId of goneSinceLoadStart) merged.delete(uploadId)
	for (const uploadId of releasing.keys()) merged.delete(uploadId)
	return merged
}

function withoutRelease(key: string): void {
	const releasing = new Map(useSessionStore.getState().releasingUploads)
	if (releasing.delete(key)) useSessionStore.setState({ releasingUploads: releasing })
}

/**
 * Deletes a removed upload on the server; Send waits for the answer, see `hasInFlightAttachments`. When the delete
 * fails, the attachment comes back if the server still offers it, as it would go out with the next message.
 */
async function releaseRemovedUpload(sessionId: SessionId, removed: PendingAttachment): Promise<void> {
	const { uploadId } = removed
	releasedAttachments.set(uploadId, removed)
	try {
		unwrap(await api.call('uploads.delete', { sessionId, uploadId: UploadId(uploadId) }))
		// A load that listed it before the delete landed must not restore it.
		markGone([uploadId])
		releasedAttachments.delete(uploadId)
		withoutRelease(uploadId)
		return
	} catch (error) {
		console.error('Failed to delete upload on server:', error)
	}
	let stillOffered: PendingAttachment | undefined
	try {
		const { uploads } = unwrap(await api.call('uploads.listPending', { sessionId }))
		const listed = uploads.find((upload) => upload.uploadId === uploadId)
		const known = releasedAttachments.get(uploadId) ?? removed
		if (listed) {
			// Processing only moves on to ready or failed, so a notification that came after the list is the newer status.
			stillOffered = listed.status === 'processing' && known.status !== 'processing'
				? known
				: { uploadId, filename: listed.filename, status: listed.status, error: uploadFailure(listed.status, listed.error) }
		}
	} catch (error) {
		console.error('Failed to list uploads after a failed delete:', error)
		// Unknown whether the server still holds it, so show it as last known: Send then waits for it or carries it visibly.
		stillOffered = releasedAttachments.get(uploadId) ?? removed
	}
	releasedAttachments.delete(uploadId)
	const { releasingUploads, pendingAttachments, sessionId: currentSessionId } = useSessionStore.getState()
	const releasing = new Map(releasingUploads)
	releasing.delete(uploadId)
	if (stillOffered === undefined || currentSessionId !== sessionId) {
		useSessionStore.setState({ releasingUploads: releasing })
		return
	}
	goneSinceLoadStart.delete(uploadId)
	useSessionStore.setState({ releasingUploads: releasing, pendingAttachments: new Map(pendingAttachments).set(uploadId, stillOffered) })
}

/** What the store holds about one chat, so that nothing of it is shown, or answered, in another session. */
function emptyChat() {
	return {
		presetId: null,
		entryAgentId: null,
		messages: [],
		pendingQuestions: [],
		draftAnswers: new Map(),
		questionSubmitStatus: new Map(),
		isAgentTyping: false,
		activeAgents: new Map(),
		pendingMessages: new Map(),
		pendingAttachments: new Map(),
		sessionState: {},
	} satisfies Partial<SessionState>
}

/** Asks the registry, not the attachments: a load replaces them, the POST of the loaded session still answers. */
function hasUploadInFlight(sessionId: SessionId | null): boolean {
	return [...inFlightUploads.values()].some((upload) => upload.sessionId === sessionId)
}

/** How many times the server reported each service as down. */
const serviceStops = new Map<string, number>()

/** Tells whether a service URL asked for now is still true when its answer comes. */
function watchServicesSinceAsk(sessionId: string): (serviceType: string) => boolean {
	const thisGeneration = loadGeneration
	const stopsAtAsk = new Map(serviceStops)
	return (serviceType) =>
		thisGeneration === loadGeneration
		&& useSessionStore.getState().sessionId === sessionId
		// Also when it runs again since: it may have another URL now.
		&& serviceStops.get(serviceType) === stopsAtAsk.get(serviceType)
}

function isSameService(a: ServiceInfo | undefined, b: ServiceInfo): boolean {
	return a !== undefined && a.status === b.status && a.code === b.code && a.port === b.port
}

export const useSessionStore = create<SessionState>((set, get) => ({
	sessionId: null,
	projectId: null,
	presetId: null,
	entryAgentId: null,
	status: 'idle',
	messages: [],
	pendingQuestions: [],
	draftAnswers: new Map(),
	questionSubmitStatus: new Map(),
	isAgentTyping: false,
	isAgentConnected: false,
	error: null,
	activeAgents: new Map(),
	pendingMessages: new Map(),
	pendingAttachments: new Map(),
	releasingUploads: new Map(),
	draftMessages: new Map(),
	messageContext: null,
	services: new Map(),
	sessionState: {},
	initStatus: 'connecting',
	initSteps: [],
	loadTimedOut: false,

	loadSession: async (sessionId, projectId, options) => {
		giveUpRunningLoad()
		const thisGeneration = loadGeneration
		const load = new AbortController()
		runningLoad = load
		const { signal } = load
		let timedOut = false
		const limit = setTimeout(() => {
			timedOut = true
			load.abort(new Error('The session took too long to load'))
		}, LOAD_LIMIT_MS)
		const cancel = () => load.abort(new Error('Loading the session was cancelled'))
		if (options?.signal?.aborted) cancel()
		options?.signal?.addEventListener('abort', cancel)
		const read = startHistoryRead(sessionId)

		earlyUploadStatuses.clear()
		goneSinceLoadStart.clear()
		const attachmentsAtLoadStart = get().pendingAttachments
		// What the user typed before any session was open goes to the one that opens.
		const earlyDraft = get().sessionId === null ? get().draftMessages.get(null) : undefined
		if (earlyDraft !== undefined) {
			const known = get().draftMessages.get(sessionId)
			get().setDraftMessage(sessionId, known ? `${known}\n${earlyDraft}` : earlyDraft)
			get().setDraftMessage(null, '')
		}
		failedAttemptShown = null
		set({
			status: 'loading',
			error: null,
			sessionId,
			projectId,
			loadTimedOut: false,
			...(get().sessionId !== sessionId ? emptyChat() : {}),
		})

		// Configure project ID for RPC calls (adds ?project= to /rpc requests)
		configureProjectId(projectId)

		const fetchSession = async () => {
			signal.throwIfAborted()
			// Connect to the project with sessionId (subscription is implicit via URL)
			await useConnectionStore.getState().connect(projectId, sessionId)
			signal.throwIfAborted()

			const session = unwrap(await api.call('sessions.get', { sessionId }, { signal }))
			if (session.status === 'closed') return null

			// A background read may have asked since the load began.
			read.order = ++lastReadOrder
			const { messages, revision } = unwrap(await api.call('user-chat.getMessages', { sessionId }, { signal }))
			// Pending (unused) uploads
			const { uploads } = unwrap(await api.call('uploads.listPending', { sessionId }, { signal }))
			return { session, messages: messages.filter(isChatMessage), revision, uploads }
		}

		try {
			const loaded = await unlessAborted(fetchSession(), signal)
			signal.throwIfAborted()
			if (loaded === null) {
				set({ status: 'closed' })
				return
			}

			const { session, messages, revision, uploads } = loaded
			const restoredAttachments = new Map<string, PendingAttachment>()
			for (const upload of uploads) {
				restoredAttachments.set(upload.uploadId, {
					uploadId: upload.uploadId,
					filename: upload.filename,
					status: upload.status,
					error: uploadFailure(upload.status, upload.error),
				})
			}

			showHistory(read, messages, revision)
			failedAttemptShown = null
			set({
				status: 'active',
				error: null,
				presetId: session.presetId,
				entryAgentId: session.entryAgentId,
				pendingAttachments: withUnlistedAttachments(restoredAttachments, get().pendingAttachments, attachmentsAtLoadStart, get().releasingUploads, sessionId),
				// If agents are already connected, mark init as ready immediately
				// (initProgress messages were sent before this client connected)
				...(session.agentCount > 0 ? { initStatus: 'ready' as const, isAgentConnected: true } : {}),
			})

			// Fetch service URLs eagerly — don't wait for WS notification
			get().fetchAllServiceUrls(sessionId)

			// Fetch session state (plugin may not be configured — ignore errors)
			api.call('sessionState.get', { sessionId })
				.then(result => {
					if (thisGeneration !== loadGeneration) return
					if (result.ok && typeof result.value === 'object' && result.value !== null && 'state' in result.value) {
						set({ sessionState: (result.value as { state: Record<string, unknown> }).state })
					}
				})
				.catch(() => {/* sessionState plugin not configured */})
		} catch (error) {
			// A newer load or `clearSession` took over
			if (runningLoad !== load) return
			failedAttemptShown = null
			set({
				status: 'error',
				error: error instanceof Error ? error.message : 'Failed to load session',
				loadTimedOut: timedOut,
			})
		} finally {
			clearTimeout(limit)
			options?.signal?.removeEventListener('abort', cancel)
			historyReads.delete(read)
			if (runningLoad === load) runningLoad = null
		}
	},

	sendMessage: async (content) => {
		const { sessionId, entryAgentId, pendingQuestions, pendingAttachments, messageContext } = get()
		if (!sessionId || !entryAgentId || pendingQuestions.length > 0) return false
		if (hasInFlightAttachments(get())) return false
		const sentAttachmentIds = [...pendingAttachments.keys()]

		// Collect ready attachments for display
		const readyAttachments = Array.from(pendingAttachments.values()).filter(
			(a) => a.status === 'ready',
		)

		// Don't send if no content and no attachments
		if (!content.trim() && readyAttachments.length === 0) return false

		const messageId = ChatMessageId(crypto.randomUUID())
		const timestamp = Date.now()

		// Build display content
		const displayContent = content.trim() || readyAttachments.map((a) => `[File: ${a.filename}]`).join(' ')

		// Optimistic update - add to pending
		const pendingMessages = new Map(get().pendingMessages)
		pendingMessages.set(messageId, { content: displayContent, timestamp })
		set({ pendingMessages })

		// Add to messages immediately
		const message = { type: 'user_message' as const, messageId, content: displayContent, timestamp }
		set({ messages: [...get().messages, message] })

		// Use content or a placeholder if only attachments
		const messageContent = content.trim() || (readyAttachments.length > 0 ? `[${readyAttachments.map((a) => a.filename).join(', ')}]` : '')
		const repeated = takeRepeatedSend(sessionId, messageContent, sentAttachmentIds)
		// The server compares the context too, so a repeat keeps the one it was first sent with.
		const send: UnconfirmedSend = repeated ?? {
			sessionId,
			content: messageContent,
			context: messageContext ?? undefined,
			attachmentIds: new Set(sentAttachmentIds),
			deliveryId: messageId,
			order: ++lastSendOrder,
			earlierIds: new Set(get().messages.flatMap((m) => (m.type === 'user_message' && m.messageId !== messageId && m.content === messageContent ? [m.messageId] : []))),
			isOver: false,
			failedAfterRead: 0,
		}

		const attempt = ++lastSendAttempt
		const turnsBefore = conversationTurns
		sendsInFlight.set(send, messageId)

		// Send via REST API
		try {
			const accepted = unwrap(await api.call('user-chat.sendMessage', {
				sessionId,
				agentId: AgentId(entryAgentId),
				content: send.content,
				context: send.context,
				deliveryId: send.deliveryId,
			}))
			claimMessage(send, accepted.messageId)
			// After a message sent later, the same text is a new one.
			const isPassed = (earlier: UnconfirmedSend) => earlier.sessionId === sessionId && earlier.order < send.order
			const hasPassed = unconfirmedSends.some(isPassed)
			unconfirmedSends = unconfirmedSends.map((earlier) => (isPassed(earlier) ? { ...earlier, isOver: true } : earlier))
			// Remove from pending on success, and the attachments that went out with the message
			const newPendingMessages = new Map(get().pendingMessages)
			newPendingMessages.delete(messageId)
			markGone(sentAttachmentIds)
			const acceptedMessage = { ...message, messageId: accepted.messageId }
			noteInReads(sessionId, (read) => read.arrived.add(chatMessageKey(acceptedMessage)))
			if (get().sessionId !== sessionId) return true
			// A reload may have listed it before this answer came, and a visit to another session drops the optimistic one.
			const shown = get().messages
			const isShownAs = (id: string) => shown.some((m) => m.type === 'user_message' && m.messageId === id)
			const messages = isShownAs(accepted.messageId)
				? shown.filter((m) => m.type !== 'user_message' || m.messageId !== messageId)
				: isShownAs(messageId)
				? shown.map((m) => (m.type === 'user_message' && m.messageId === messageId ? acceptedMessage : m))
				: [...shown, acceptedMessage]
			set({
				messages,
				pendingMessages: newPendingMessages,
				pendingAttachments: withoutAttachments(get().pendingAttachments, sentAttachmentIds),
				...withoutEarlierSendError(attempt),
			})
			if (hasPassed) refreshHistory(sessionId)
			return true
		} catch (error) {
			console.error('Failed to send message:', error)
			const isOpen = get().sessionId === sessionId
			const isRefused = isRefusedForGood(error)
			// Remove from pending and messages on error
			const pendingIds = get().pendingMessages
			const confirmed = get().messages.filter((m) => m.type !== 'user_message' || !pendingIds.has(m.messageId))
			const messages = get().messages.filter((m) => m.type !== 'user_message' || m.messageId !== messageId)
			const newPendingMessages = new Map(pendingIds)
			newPendingMessages.delete(messageId)
			if (isOpen && !isRefused && claimLanded(confirmed, send)) {
				markGone(sentAttachmentIds)
				set({
					messages,
					pendingMessages: newPendingMessages,
					pendingAttachments: withoutAttachments(get().pendingAttachments, sentAttachmentIds),
					...withoutEarlierSendError(attempt),
				})
				return true
			}
			const isOver = conversationTurns !== turnsBefore
			if (!isRefused) unconfirmedSends = [{ ...send, isOver, failedAfterRead: lastReadOrder }, ...unconfirmedSends]
			if (!isOpen) return false
			if (isOver) refreshHistory(sessionId)
			failedAttemptShown = attempt
			set({
				pendingMessages: newPendingMessages,
				messages,
				error: error instanceof Error ? error.message : 'Failed to send message',
			})
			return false
		} finally {
			sendsInFlight.delete(send)
		}
	},

	setDraftMessage: (sessionId, text) => {
		const drafts = new Map(get().draftMessages)
		if (text) drafts.set(sessionId, text)
		else drafts.delete(sessionId)
		set({ draftMessages: drafts })
	},

	uploadFile: async (file, callbacks) => {
		const { sessionId } = get()
		if (!sessionId) return

		// Temp ID for the brief window before the server returns its uploadId.
		const tempId = crypto.randomUUID()

		const newAttachments = new Map(get().pendingAttachments)
		newAttachments.set(tempId, {
			uploadId: tempId,
			filename: file.name,
			status: 'uploading',
		})
		set({ pendingAttachments: newAttachments })
		inFlightUploads.set(tempId, { sessionId, filename: file.name })
		const { onTemporaryId, onServerId } = callbacks ?? {}
		if (onTemporaryId) notifyCaller(() => onTemporaryId(tempId))

		try {
			const result = await api.uploadFileAsync(sessionId, file)
			if (!inFlightUploads.has(tempId)) {
				// Removed while posting: the server stored it anyway, and would deliver it with the next message.
				const early = earlyUploadStatuses.get(result.uploadId)
				earlyUploadStatuses.delete(result.uploadId)
				markGone([result.uploadId])
				const releasing = new Map(get().releasingUploads)
				releasing.delete(tempId)
				set({
					pendingAttachments: withoutAttachments(get().pendingAttachments, [result.uploadId]),
					releasingUploads: releasing.set(result.uploadId, sessionId),
				})
				void releaseRemovedUpload(sessionId, {
					uploadId: result.uploadId,
					filename: file.name,
					status: early?.status ?? 'processing',
					error: early?.error,
				})
				return
			}
			// The upload belongs to the session it was posted to; a reload of that session still wants the answer.
			if (get().sessionId !== sessionId) {
				set({ pendingAttachments: withoutAttachments(get().pendingAttachments, [tempId]) })
				return
			}

			// Server accepted the file; preprocessing continues server-side and an `uploadStatusChanged`
			// notification settles it. One may have come already, or a reload may have listed the upload meanwhile.
			const early = earlyUploadStatuses.get(result.uploadId)
			earlyUploadStatuses.delete(result.uploadId)
			const updatedAttachments = new Map(get().pendingAttachments)
			const known = early ?? updatedAttachments.get(result.uploadId)
			updatedAttachments.delete(tempId)
			updatedAttachments.set(result.uploadId, {
				uploadId: result.uploadId,
				filename: file.name,
				status: known?.status ?? 'processing',
				error: known?.error,
			})
			if (onServerId) notifyCaller(() => onServerId(tempId, result.uploadId))
			set({ pendingAttachments: updatedAttachments })
		} catch (error) {
			console.error('Failed to upload file:', error)
			if (!inFlightUploads.has(tempId)) {
				withoutRelease(tempId)
				return
			}
			if (get().sessionId !== sessionId) {
				set({ pendingAttachments: withoutAttachments(get().pendingAttachments, [tempId]) })
				return
			}
			const updatedAttachments = new Map(get().pendingAttachments)
			updatedAttachments.set(tempId, {
				uploadId: tempId,
				filename: file.name,
				status: 'failed',
				error: error instanceof Error ? error.message : 'Upload failed',
			})
			set({ pendingAttachments: updatedAttachments })
		} finally {
			inFlightUploads.delete(tempId)
			if (!hasUploadInFlight(get().sessionId)) earlyUploadStatuses.clear()
		}
	},

	removeAttachment: (uploadId) => {
		const { sessionId } = get()
		const attachment = get().pendingAttachments.get(uploadId)
		const posting = inFlightUploads.get(uploadId)
		// The server may already hold it: an `uploading` one has no server ID yet, so `uploadFile` deletes it when its
		// POST answers; `processing` and `ready` ones are deleted now.
		const serverHolds = attachment?.status === 'ready' || attachment?.status === 'processing'
		const releasingSessionId = posting?.sessionId ?? (serverHolds ? sessionId : null)

		inFlightUploads.delete(uploadId)
		markGone([uploadId])
		const newAttachments = new Map(get().pendingAttachments)
		newAttachments.delete(uploadId)
		set({
			pendingAttachments: newAttachments,
			...(releasingSessionId !== null ? { releasingUploads: new Map(get().releasingUploads).set(uploadId, releasingSessionId) } : {}),
		})

		if (serverHolds && sessionId && attachment) void releaseRemovedUpload(sessionId, attachment)
	},

	answerQuestion: async (questionId, answer) => {
		const { sessionId, entryAgentId, pendingQuestions, pendingAttachments } = get()
		const pendingQuestion = pendingQuestions.find((q) => q.questionId === questionId)
		const draftBefore = get().draftAnswers.get(questionId)
		if (!sessionId || !entryAgentId || !pendingQuestion) return
		if (hasInFlightAttachments(get())) return
		const sentAttachmentIds = [...pendingAttachments.keys()]

		// Set submitting status
		const newStatus = new Map(get().questionSubmitStatus)
		newStatus.set(questionId, 'submitting')
		set({ questionSubmitStatus: newStatus })

		// Send via REST API
		try {
			unwrap(await api.call('user-chat.answerQuestion', { sessionId, agentId: AgentId(entryAgentId), questionId: ChatMessageId(questionId), answer }))
			noteInReads(sessionId, (read) => read.answers.set(questionId, answer))
			noteConversationTurn(sessionId)
			if (get().sessionId !== sessionId) return

			// Remove from pending questions and mark as answered
			set({
				pendingQuestions: get().pendingQuestions.filter((q) => q.questionId !== questionId),
				messages: get().messages.map((m) =>
					m.type === 'ask_user' && m.questionId === questionId
						? { ...m, answered: true, answer }
						: m
				),
				questionSubmitStatus: (() => {
					const s = new Map(get().questionSubmitStatus)
					s.set(questionId, 'success')
					return s
				})(),
			})

			// Clear draft answer
			const newDrafts = new Map(get().draftAnswers)
			newDrafts.delete(questionId)
			set({ draftAnswers: newDrafts })

			// The uploads plugin delivers the ready attachments with the answer, as with a message; one added since stays.
			markGone(sentAttachmentIds)
			set({ pendingAttachments: withoutAttachments(get().pendingAttachments, sentAttachmentIds) })
		} catch (error) {
			console.error('Failed to answer question:', error)
			if (get().sessionId !== sessionId) return
			const conflict = error instanceof RpcError && isAnswerConflict(error.error)
			const errorStatus = new Map(get().questionSubmitStatus)
			errorStatus.set(questionId, conflict ? 'conflict' : 'error')
			if (conflict) settleRefusedAnswers(sessionId, sentAttachmentIds)
			failedAttemptShown = null
			set({
				// A later read compares it with the answer the agent has. One typed meanwhile stays.
				draftAnswers: get().draftAnswers.get(questionId) === draftBefore ? new Map(get().draftAnswers).set(questionId, answer) : get().draftAnswers,
				questionSubmitStatus: errorStatus,
				error: error instanceof Error ? error.message : 'Failed to answer question',
			})
		}
	},

	setDraftAnswer: (questionId, answer) => {
		const newDrafts = new Map(get().draftAnswers)
		if (answer === undefined) newDrafts.delete(questionId)
		else newDrafts.set(questionId, answer)
		set({ draftAnswers: newDrafts })
	},

	submitAllAnswers: async () => {
		const { sessionId, entryAgentId, pendingQuestions, draftAnswers, pendingAttachments } = get()
		if (!sessionId || !entryAgentId) return
		if (hasInFlightAttachments(get())) return
		const sentAttachmentIds = [...pendingAttachments.keys()]

		const toSubmit = pendingQuestions
			.map((q) => ({ question: q, answer: draftAnswers.get(q.questionId) }))
			.filter((entry): entry is { question: PendingQuestion; answer: unknown } => entry.answer !== undefined)
		if (toSubmit.length === 0) return

		const submittingStatus = new Map(get().questionSubmitStatus)
		for (const { question } of toSubmit) {
			submittingStatus.set(question.questionId, 'submitting')
		}
		set({ questionSubmitStatus: submittingStatus })

		const agentId = AgentId(entryAgentId)
		const result = await api.batch((b) =>
			toSubmit.map(({ question, answer }) =>
				b.add('user-chat.answerQuestion', {
					sessionId,
					agentId,
					questionId: ChatMessageId(question.questionId),
					answer,
				}),
			),
		).catch((error: unknown) => ({ ok: false as const, error: { message: error instanceof Error ? error.message : 'Failed to submit answers' } }))

		if (!result.ok) {
			console.error('Failed to submit answers:', result.error)
			if (get().sessionId !== sessionId) return
			const errorStatus = new Map(get().questionSubmitStatus)
			for (const { question } of toSubmit) {
				errorStatus.set(question.questionId, 'error')
			}
			failedAttemptShown = null
			set({
				questionSubmitStatus: errorStatus,
				error: result.error.message,
			})
			if ('type' in result.error && isAnswerConflict(result.error)) settleRefusedAnswers(sessionId, sentAttachmentIds)
			return
		}

		const submittedIds = new Set(toSubmit.map(({ question }) => question.questionId))
		const submittedAnswers = new Map(toSubmit.map(({ question, answer }) => [question.questionId, answer]))
		noteInReads(sessionId, (read) => {
			for (const [questionId, answer] of submittedAnswers) read.answers.set(questionId, answer)
		})
		noteConversationTurn(sessionId)
		if (get().sessionId !== sessionId) return
		const successStatus = new Map(get().questionSubmitStatus)
		for (const id of submittedIds) {
			successStatus.set(id, 'success')
		}
		const newDrafts = new Map(get().draftAnswers)
		for (const id of submittedIds) {
			newDrafts.delete(id)
		}
		set({
			pendingQuestions: get().pendingQuestions.filter((q) => !submittedIds.has(q.questionId)),
			messages: get().messages.map((m) =>
				m.type === 'ask_user' && submittedIds.has(m.questionId)
					? { ...m, answered: true, answer: submittedAnswers.get(m.questionId) }
					: m,
			),
			questionSubmitStatus: successStatus,
			draftAnswers: newDrafts,
		})

		// Files staged before the answers went out (ask_user `allowAttachments` or the chat composer) were
		// settled, so the uploads plugin delivers the ready ones with these answers; one added since stays.
		markGone(sentAttachmentIds)
		set({ pendingAttachments: withoutAttachments(get().pendingAttachments, sentAttachmentIds) })
	},

	setMessageContext: (context) => {
		set({ messageContext: context })
	},

	clearSession: () => {
		giveUpRunningLoad()

		// Disconnect WebSocket (session was tied to the connection URL)
		useConnectionStore.getState().disconnect()

		// Clear project ID from RPC client
		configureProjectId(null)

		failedAttemptShown = null
		set({
			sessionId: null,
			projectId: null,
			...emptyChat(),
			status: 'idle',
			loadTimedOut: false,
			isAgentConnected: false,
			error: null,
			messageContext: null,
			services: new Map(),
			initStatus: 'connecting',
			initSteps: [],
		})
	},

	fetchServiceUrl: (_instanceId, sessionId, serviceType) => {
		// Fire-and-forget: call platform instance RPC to get/start service.
		// Goes through `instanceApi` so the bearer token configured by `useChat`
		// is attached — raw fetch would land at the instance route without a
		// credential and 401.
		const isStillTrue = watchServicesSinceAsk(sessionId)
		instanceApi.call('getServiceUrl', { sessionId, serviceType })
			.then(result => {
				if (!result.ok || !result.value.url || !isStillTrue(serviceType)) return
				const service = { serviceType, status: 'ready', code: result.value.url, port: get().services.get(serviceType)?.port }
				if (isSameService(get().services.get(serviceType), service)) return
				set({ services: new Map(get().services).set(serviceType, service) })
			})
			.catch(() => {/* ignore — service will appear via WS when ready */})
	},

	fetchAllServiceUrls: (sessionId) => {
		// Bulk fetch all service URLs — does not depend on WS notification.
		const isStillTrue = watchServicesSinceAsk(sessionId)
		instanceApi.call('getServiceUrls', { sessionId })
			.then(result => {
				if (!result.ok) return
				const { services } = get()
				const changed = result.value.services
					.map(({ serviceType, code, port }) => ({ serviceType, status: 'ready', code, port }))
					.filter((service) => isStillTrue(service.serviceType) && !isSameService(services.get(service.serviceType), service))
				if (changed.length === 0) return
				const newServices = new Map(services)
				for (const service of changed) newServices.set(service.serviceType, service)
				set({ services: newServices })
			})
			.catch(() => {/* ignore */})
	},

	updateSessionState: async (updates) => {
		const { sessionId } = get()
		if (!sessionId) return
		const result = await api.call('sessionState.update', { sessionId, updates })
		if (get().sessionId !== sessionId) return
		if (result.ok && typeof result.value === 'object' && result.value !== null && 'state' in result.value) {
			set({ sessionState: (result.value as { state: Record<string, unknown> }).state })
		}
	},

	handleServerMessage: (type, payload) => {
		const { sessionId } = get()

		// Ignore messages for other sessions
		if (typeof payload === 'object' && payload !== null && 'sessionId' in payload) {
			const msgSessionId = (payload as { sessionId: unknown }).sessionId
			if (msgSessionId !== sessionId) {
				return
			}
		}

		switch (type) {
			case 'agentMessage': {
				if (typeof payload !== 'object' || payload === null) return
				const p = payload as Record<string, unknown>
				if (typeof p.content !== 'string' || typeof p.timestamp !== 'number') return
				// Keep `activeAgents` intact — a chat message from the entry agent
				// doesn't imply the whole turn is done; sub-agents may still be
				// running, and entry agent will itself emit `agentStatus(idle)` via
				// the agent-status plugin when its run actually completes.
				const serverId = typeof p.messageId === 'string' ? p.messageId : null
				const message = {
					type: 'agent_message' as const,
					messageId: ChatMessageId(serverId ?? crypto.randomUUID()),
					content: p.content,
					format: typeof p.format === 'string' ? (p.format as 'text' | 'markdown') : 'text',
					timestamp: p.timestamp,
				}
				if (serverId !== null) {
					showArrived(message)
				} else {
					// An older server sends no ID. A running read replaces the message, as its list may have it too.
					set({ messages: [...get().messages, message] })
				}
				break
			}

			case 'userMessage': {
				if (typeof payload !== 'object' || payload === null || !sessionId) return
				const p = payload as Record<string, unknown>
				if (typeof p.messageId !== 'string' || typeof p.content !== 'string' || typeof p.timestamp !== 'number') return
				showUserMessage(sessionId, {
					type: 'user_message',
					messageId: ChatMessageId(p.messageId),
					content: p.content,
					timestamp: p.timestamp,
					...(typeof p.deliveryId === 'string' ? { deliveryId: p.deliveryId } : {}),
				})
				break
			}

			case 'askUser': {
				if (typeof payload !== 'object' || payload === null) return
				const p = payload as Record<string, unknown>
				if (typeof p.questionId !== 'string' || typeof p.question !== 'string' || typeof p.timestamp !== 'number') return
				// Don't wipe `activeAgents` here — only the entry agent could be
				// waiting on a user answer, and the agent-status plugin will emit
				// its `idle` once the run truly pauses. Sub-agents that happen to
				// be running stay visible until they emit `idle` themselves.
				showArrived({
					type: 'ask_user',
					questionId: ChatMessageId(p.questionId),
					question: p.question,
					inputType: p.inputType as AskUserInputType,
					answered: false,
					timestamp: p.timestamp,
				})
				break
			}

			case 'agentStatus': {
				if (typeof payload !== 'object' || payload === null) return
				const p = payload as Record<string, unknown>
				const agentId = typeof p.agentId === 'string' ? p.agentId : null
				const status = typeof p.status === 'string' ? p.status : null
				if (!agentId || !status) return
				const definitionName = typeof p.definitionName === 'string' ? p.definitionName : agentId

				const next = new Map(get().activeAgents)
				if (status === 'thinking') {
					next.set(agentId, definitionName)
				} else {
					next.delete(agentId)
					// Entry agent reaching `idle` means the whole conversation turn is
					// done — drop any stale sub-agent ids whose `idle` we may have missed.
					if (status === 'idle' && agentId === get().entryAgentId) {
						next.clear()
					}
				}
				set({
					activeAgents: next,
					isAgentTyping: next.size > 0,
				})
				break
			}

			case 'error': {
				if (typeof payload !== 'object' || payload === null) return
				const p = payload as Record<string, unknown>
				if (typeof p.message === 'string') {
					failedAttemptShown = null
					set({ error: p.message })
				}
				break
			}

			case 'initProgress': {
				if (typeof payload !== 'object' || payload === null) return
				const p = payload as Record<string, unknown>
				const step = typeof p.step === 'string' ? p.step : null
				if (!step) return

				const newStatus = step === 'ready' ? 'ready' as const
					: step === 'failed' ? 'failed' as const
						: 'initializing' as const

				set({
					initStatus: newStatus,
					initSteps: [
						...get().initSteps,
						{
							step,
							detail: typeof p.detail === 'string' ? p.detail : undefined,
							timestamp: Date.now(),
						},
					],
				})

				// When init completes, reload session data from agent
				// (initial loadSession may have received stub responses while session was pending)
				if (newStatus === 'ready') {
					const { sessionId } = get()
					if (sessionId) {
						const thisGeneration = loadGeneration
						api.call('sessions.get', { sessionId }).then(result => {
							if (thisGeneration !== loadGeneration || !result.ok) return
							set({ entryAgentId: result.value.entryAgentId, isAgentConnected: result.value.agentCount > 0 })
						}).catch(() => {})
						refreshHistory(sessionId)
					}
				}

				break
			}

			case 'agentEvent': {
				if (typeof payload !== 'object' || payload === null) return
				const p = payload as Record<string, unknown>
				const event = p.event as Record<string, unknown> | undefined
				if (event?.eventType === 'agent_connected') {
					set({
						isAgentConnected: true,
						...(get().initStatus !== 'ready' ? { initStatus: 'ready' as const } : {}),
					})
				} else if (event?.eventType === 'agent_disconnected') {
					set({ isAgentConnected: false })
				}
				break
			}

			case 'serviceStatus': {
				if (typeof payload !== 'object' || payload === null) return
				const p = payload as Record<string, unknown>
				const serviceType = typeof p.serviceType === 'string' ? p.serviceType : null
				if (!serviceType) return

				const { services } = get()
				const status = typeof p.status === 'string' ? p.status : 'unknown'
				if (status !== 'ready' && status !== 'starting') serviceStops.set(serviceType, (serviceStops.get(serviceType) ?? 0) + 1)
				if (status === 'ready') {
					const service = {
						serviceType,
						status,
						port: typeof p.port === 'number' ? p.port : undefined,
						code: typeof p.code === 'string' ? p.code : undefined,
					}
					if (!isSameService(services.get(serviceType), service)) set({ services: new Map(services).set(serviceType, service) })
				} else if (services.has(serviceType)) {
					const newServices = new Map(services)
					newServices.delete(serviceType)
					set({ services: newServices })
				}
				break
			}

			case 'sessionStateChanged': {
				if (typeof payload !== 'object' || payload === null) return
				const p = payload as Record<string, unknown>
				if (typeof p.state === 'object' && p.state !== null) {
					set({ sessionState: p.state as Record<string, unknown> })
				}
				break
			}

			case 'uploadStatusChanged': {
				if (typeof payload !== 'object' || payload === null) return
				const p = payload as Record<string, unknown>
				if (typeof p.uploadId !== 'string') return
				if (p.status !== 'processing' && p.status !== 'ready' && p.status !== 'failed') return

				const update: UploadStatusUpdate = {
					status: p.status,
					error: uploadFailure(p.status, typeof p.error === 'string' ? p.error : undefined),
				}
				const { pendingAttachments, sessionId } = get()
				const existing = pendingAttachments.get(p.uploadId)
				const released = releasedAttachments.get(p.uploadId)
				if (released) releasedAttachments.set(p.uploadId, { ...released, ...update })
				if (!existing) {
					// It may name an upload whose POST has not answered yet; `uploadFile` applies it then.
					if (hasUploadInFlight(sessionId)) {
						earlyUploadStatuses.set(p.uploadId, update)
					}
					return
				}

				const updated = new Map(pendingAttachments)
				updated.set(p.uploadId, { ...existing, ...update })
				set({ pendingAttachments: updated })
				break
			}
		}
	},
}))

/** Re-fetches what notifications sent while the WebSocket was reconnecting would have changed. */
function resyncAfterReconnect(): void {
	const { sessionId, status: sessionStatus, fetchAllServiceUrls } = useSessionStore.getState()
	if (sessionId && sessionStatus !== 'closed') {
		// A loadSession while these are in flight makes them the wrong
		// session's answers — same guard loadSession uses on its own writes.
		const thisGeneration = loadGeneration
		// Drop stale agent activity — we may have missed `idle` events while disconnected.
		useSessionStore.setState({ activeAgents: new Map(), isAgentTyping: false })
		fetchAllServiceUrls(sessionId)
		// Chat notifications sent during the gap were never delivered.
		refreshHistory(sessionId)
		// A missed `uploadStatusChanged` would leave an attachment processing, and Send and Submit disabled, for good.
		const processingWhenListed = new Set(
			[...useSessionStore.getState().pendingAttachments.values()].flatMap((a) => (a.status === 'processing' ? [a.uploadId] : [])),
		)
		api.call('uploads.listPending', { sessionId })
			.then(result => {
				if (thisGeneration !== loadGeneration) return
				if (!result.ok) return
				const { pendingAttachments } = useSessionStore.getState()
				useSessionStore.setState({ pendingAttachments: withServerUploadStatus(pendingAttachments, processingWhenListed, result.value.uploads) })
			})
			.catch(() => {})
		// Refetch session state
		api.call('sessionState.get', { sessionId })
			.then(result => {
				if (thisGeneration !== loadGeneration) return
				if (result.ok && typeof result.value === 'object' && result.value !== null && 'state' in result.value) {
					useSessionStore.setState({ sessionState: (result.value as { state: Record<string, unknown> }).state })
				}
			})
			.catch(() => {})
	}
}

const reconnectResyncUsers = new Set<symbol>()
let stopReconnectResync: (() => void) | null = null

/** Re-syncs the session after each reconnect, once however many hooks ask for it. Returns the unsubscribe. */
export function subscribeToReconnectResync(): () => void {
	const user = Symbol('reconnect-resync')
	reconnectResyncUsers.add(user)
	stopReconnectResync ??= useConnectionStore.subscribe(
		(s) => s.status,
		(status, prevStatus) => {
			if (status === 'connected' && prevStatus === 'reconnecting') resyncAfterReconnect()
		},
	)
	return () => {
		reconnectResyncUsers.delete(user)
		if (reconnectResyncUsers.size > 0) return
		stopReconnectResync?.()
		stopReconnectResync = null
	}
}

/**
 * Hook for setting up message handler to forward server messages to session store.
 * Also re-syncs the session on WebSocket reconnect and re-fetches service URLs on browser tab visibility change.
 */
export function useSessionMessageHandler(): void {
	const handleServerMessage = useSessionStore((s) => s.handleServerMessage)
	const addHandler = useConnectionStore((s) => s.addMessageHandler)
	const removeHandler = useConnectionStore((s) => s.removeMessageHandler)

	useEffect(() => {
		const handlerId = 'session-store'
		addHandler(handlerId, handleServerMessage)
		return () => removeHandler(handlerId)
	}, [handleServerMessage, addHandler, removeHandler])

	// Re-sync what the gap may have missed on WS reconnect
	useEffect(() => subscribeToReconnectResync(), [])

	// Re-fetch services when browser tab becomes visible again
	useEffect(() => {
		const handleVisibilityChange = () => {
			if (document.hidden) return
			const { sessionId, fetchAllServiceUrls } = useSessionStore.getState()
			const { status } = useConnectionStore.getState()
			if (sessionId && status === 'connected') {
				fetchAllServiceUrls(sessionId)
			}
		}
		document.addEventListener('visibilitychange', handleVisibilityChange)
		return () => document.removeEventListener('visibilitychange', handleVisibilityChange)
	}, [])
}
