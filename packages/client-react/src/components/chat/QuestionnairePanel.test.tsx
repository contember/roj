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
const colours = (limits: { minSelect?: number; maxSelect?: number } = {}): AskUserInputType => ({
	type: 'multi_choice',
	options: [{ value: 'red', label: 'Red' }, { value: 'blue', label: 'Blue' }, { value: 'green', label: 'Green' }],
	...limits,
})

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
const buttons = (label: string) => [...document.querySelectorAll('button')].filter((button) => button.textContent?.trim().startsWith(label))

async function click(label: string): Promise<void> {
	const button = buttons(label).at(0)
	if (!button) throw new Error(`No button ${label}`)
	await act(async () => button.click())
	await settle()
}

const sentAnswers = () => requests.flatMap(({ body }) => [...body.matchAll(/"answer":(\[[^\]]*\]|"[^"]*")/g)]).map((match) => JSON.parse(match[1]))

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

it('sends the choices that the screen shows', async () => {
	await show(ask('q1', colours()))
	await click('Red')
	await click('Blue')
	await click('Submit')
	expect(sentAnswers()).toEqual([['red', 'blue']])
})

it('does not count a question with no choice left as answered', async () => {
	await show(ask('q1', colours()), ask('q2', colours()))
	await click('Red')
	expect(buttons('Answer all questions (1/2)')).toHaveLength(1)
	await click('Red')
	expect(buttons('Answer all questions (0/2)')).toHaveLength(1)
	expect(useSessionStore.getState().draftAnswers.size).toBe(0)
})

it('waits for the smallest allowed number of choices and says so', async () => {
	await show(ask('q1', colours({ minSelect: 2, maxSelect: 2 })), ask('q2', colours()))
	await click('Red')
	expect(buttons('Answer all questions (0/2)')).toHaveLength(1)
	expect(document.body.textContent).toContain('Select at least 2')
})

it('does not count a reopened question as answered', async () => {
	await show(ask('q1', { type: 'text' }), ask('q2', { type: 'text' }))
	await click('Skip')
	expect(buttons('Answer all questions (1/2)')).toHaveLength(1)
	await click('Back to answer')
	expect(buttons('Answer all questions (0/2)')).toHaveLength(1)
})

it('shows the saved choices again when the panel comes back', async () => {
	await show(ask('q1', colours()))
	await click('Red')
	const question = useSessionStore.getState().pendingQuestions
	await act(async () => useSessionStore.setState({ pendingQuestions: [] }))
	await act(async () => useSessionStore.setState({ pendingQuestions: question }))
	await click('Blue')
	await click('Submit')
	expect(sentAnswers()).toEqual([['red', 'blue']])
})

it('shows a custom answer again when the panel comes back', async () => {
	await show(ask('q1', colours()))
	await click('Write custom answer')
	await act(async () => useSessionStore.getState().setDraftAnswer('q1', 'Purple'))
	const question = useSessionStore.getState().pendingQuestions
	await act(async () => useSessionStore.setState({ pendingQuestions: [] }))
	await act(async () => useSessionStore.setState({ pendingQuestions: question }))
	expect(document.querySelector<HTMLInputElement>('input')?.value).toBe('Purple')
})

it('shows a picked rating and a custom answer to a single choice again when the panel comes back', async () => {
	await show(ask('q1', { type: 'rating', min: 1, max: 5 }), ask('q2', { type: 'single_choice', options: [{ value: 'red', label: 'Red' }] }))
	await click('4')
	// The first of the two belongs to the rating.
	await act(async () => buttons('Write custom answer').at(1)?.click())
	await act(async () => useSessionStore.getState().setDraftAnswer('q2', 'Purple'))
	const questions = useSessionStore.getState().pendingQuestions
	await act(async () => useSessionStore.setState({ pendingQuestions: [] }))
	expect(buttons('4')).toHaveLength(0)
	await act(async () => useSessionStore.setState({ pendingQuestions: questions }))
	expect(['3', '4'].map((label) => buttons(label).at(0)?.classList.contains('bg-foreground'))).toEqual([false, true])
	expect(document.querySelector<HTMLInputElement>('input')?.value).toBe('Purple')
})

it('shows the options again when the answer to a single choice is one of them', async () => {
	await show(ask('q1', { type: 'single_choice', options: [{ value: 'red', label: 'Red' }] }))
	await click('Red')
	const questions = useSessionStore.getState().pendingQuestions
	await act(async () => useSessionStore.setState({ pendingQuestions: [] }))
	await act(async () => useSessionStore.setState({ pendingQuestions: questions }))
	expect(buttons('Red').at(0)?.classList.contains('bg-foreground')).toBe(true)
})

it('starts a custom answer empty, without the choices', async () => {
	await show(ask('q1', colours()))
	await click('Red')
	await click('Write custom answer')
	expect(document.querySelector<HTMLInputElement>('input')?.value).toBe('')
	expect(useSessionStore.getState().draftAnswers.size).toBe(0)
})
