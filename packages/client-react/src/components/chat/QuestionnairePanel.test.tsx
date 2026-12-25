import { afterAll, afterEach, beforeAll, beforeEach, expect, it, spyOn } from 'bun:test'
import { type AskUserInputType, SessionId } from '@roj-ai/shared'
import { JSDOM } from 'jsdom'

import { type PendingQuestion, useSessionStore } from '../../stores/session-store.js'

const dom = new JSDOM('<!doctype html><html><body></body></html>')
const globals = { window: dom.window, document: dom.window.document, navigator: dom.window.navigator, IS_REACT_ACT_ENVIRONMENT: true }
const previousGlobals = new Map(Object.keys(globals).map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]))
const initialState = useSessionStore.getState()

let act: typeof import('react').act
let createRoot: typeof import('react-dom/client').createRoot
let QuestionnairePanel: typeof import('./QuestionnairePanel.js').QuestionnairePanel

let requests: Array<{ url: string; body: string }>
/** What an upload waits for. */
let uploadsAnswered: PromiseWithResolvers<void>
let cleanup = () => {}

beforeAll(async () => {
	for (const [name, value] of Object.entries(globals)) Object.defineProperty(globalThis, name, { value, configurable: true, writable: true })
	// The DOM globals must exist before react-dom loads.
	;[{ act }, { createRoot }, { QuestionnairePanel }] = await Promise.all([import('react'), import('react-dom/client'), import('./QuestionnairePanel.js')])
})

afterAll(() => {
	for (const [name, descriptor] of previousGlobals) {
		if (descriptor) Object.defineProperty(globalThis, name, descriptor)
		else Reflect.deleteProperty(globalThis, name)
	}
	dom.window.close()
})

beforeEach(() => {
	requests = []
	uploadsAnswered = Promise.withResolvers()
	const fetchSpy = spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
		const body = typeof init?.body === 'string' ? init.body : ''
		requests.push({ url: String(url), body })
		if (String(url).includes('/upload-async')) {
			await uploadsAnswered.promise
			return Response.json({ uploadId: `upload-${requests.length}`, status: 'processing' })
		}
		return Response.json({ results: body.match(/"method"/g)?.map(() => ({ ok: true, value: {} })) })
	})
	cleanup = () => {
		fetchSpy.mockRestore()
		useSessionStore.setState(initialState, true)
	}
})

afterEach(() => cleanup())

const ask = (questionId: string, inputType: AskUserInputType): PendingQuestion => ({ questionId, question: `Question ${questionId}?`, inputType, timestamp: 1 })

function Panel() {
	return <QuestionnairePanel questions={useSessionStore((s) => s.pendingQuestions)} />
}

async function show(...pendingQuestions: PendingQuestion[]): Promise<void> {
	useSessionStore.setState({ sessionId: SessionId('session-1'), entryAgentId: 'agent-1', status: 'active', pendingQuestions })
	const container = document.createElement('div')
	document.body.appendChild(container)
	const root = createRoot(container)
	const restore = cleanup
	cleanup = () => {
		act(() => root.unmount())
		container.remove()
		restore()
	}
	await act(async () => root.render(<Panel />))
}

const settle = () => act(async () => new Promise<void>((resolve) => setImmediate(resolve)))

it('uploads all files to the session in which they were attached', async () => {
	await show(ask('q1', { type: 'text', allowAttachments: true }))
	const input = document.querySelector<HTMLInputElement>('input[type=file]')
	if (!input) throw new Error('No file input')
	Object.defineProperty(input, 'files', { value: [new File(['1'], 'one.txt'), new File(['2'], 'two.txt')] })
	await act(async () => {
		input.dispatchEvent(new dom.window.Event('change', { bubbles: true }))
	})
	await act(async () => useSessionStore.setState({ sessionId: SessionId('session-2') }))
	uploadsAnswered.resolve()
	await settle()

	expect(requests.map(({ url }) => /sessions\/([^/]+)\/upload-async/.exec(url)?.[1])).toEqual(['session-1', 'session-1'])
})
