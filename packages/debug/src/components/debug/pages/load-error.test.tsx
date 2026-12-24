import { configureApiBaseUrl, getApiBaseUrl } from '@roj-ai/client'
import { SessionId } from '@roj-ai/shared'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { JSDOM } from 'jsdom'
import type { ReactNode } from 'react'
import { useEventStore } from '../../../stores/event-store.js'

const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' })
const globals = { window: dom.window, document: dom.window.document, navigator: dom.window.navigator, IS_REACT_ACT_ENVIRONMENT: true }
const previousGlobals = new Map(Object.keys(globals).map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]))

const REASON = 'The session cannot be read now'
const refusal = () => Response.json({ ok: false, error: { type: 'unavailable', message: REASON } }, { status: 503 })
const logs = (...messages: string[]) =>
	Response.json({ ok: true, value: { lines: messages.map((message) => JSON.stringify({ level: 'info', message })), offset: messages.length } })

let answer: () => Response
/** What the page repeats while it is open. */
let repeat: () => void
let show: (page: 'dashboard' | 'logs' | 'services') => Promise<HTMLElement>
let settle: (work?: () => void) => Promise<void>
let unmount = () => {}

const previousBaseUrl = getApiBaseUrl()
const fetchSpy = spyOn(globalThis, 'fetch')
const intervalSpy = spyOn(globalThis, 'setInterval')

beforeAll(async () => {
	for (const [name, value] of Object.entries(globals)) Object.defineProperty(globalThis, name, { value, configurable: true, writable: true })
	// React DOM reads the globals when it loads.
	const [{ act }, { createRoot }, { DebugContext }, { DashboardPage }, { LogsPage }, { ServicesPage }] = await Promise.all([
		import('react'),
		import('react-dom/client'),
		import('../DebugContext.js'),
		import('./DashboardPage.js'),
		import('./LogsPage.js'),
		import('./ServicesPage.js'),
	])
	settle = (work) => act(async () => {
		work?.()
		await Bun.sleep(5)
	})
	show = async (page) => {
		const container = document.createElement('div')
		const root = createRoot(container)
		const context = { sessionId: SessionId('session-1'), params: {}, navigate: () => {}, createHref: (path: string) => path, isActive: () => false }
		const render = (children: ReactNode) => root.render(<DebugContext.Provider value={context}>{children}</DebugContext.Provider>)
		const pages = { dashboard: <DashboardPage />, logs: <LogsPage />, services: <ServicesPage /> }
		await settle(() => render(pages[page]))
		unmount = () => act(() => root.unmount())
		return container
	}
})

beforeEach(() => {
	configureApiBaseUrl('http://localhost')
	fetchSpy.mockImplementation(Object.assign(async () => answer(), { preconnect: fetch.preconnect }))
	intervalSpy.mockImplementation(Object.assign((run: () => void) => {
		repeat = run
		return setTimeout(() => {}, 0)
	}, setInterval))
})

afterEach(() => {
	unmount()
	useEventStore.getState().reset()
})

afterAll(() => {
	configureApiBaseUrl(previousBaseUrl)
	fetchSpy.mockRestore()
	intervalSpy.mockRestore()
	for (const [name, descriptor] of previousGlobals) {
		if (descriptor) Object.defineProperty(globalThis, name, descriptor)
		else Reflect.deleteProperty(globalThis, name)
	}
	dom.window.close()
})

describe('a session that cannot be read', () => {
	test('the dashboard says why instead of loading for good', async () => {
		const page = await show('dashboard')
		expect(page.textContent).toBe('Loading session data...')

		answer = refusal
		await settle(() => void useEventStore.getState().loadSession(SessionId('session-1')))

		expect(page.textContent).toBe(REASON)
	})

	test('the services say why instead of claiming that none are configured', async () => {
		const page = await show('services')
		expect(page.textContent).toBe('No services configured')

		answer = refusal
		await settle(() => void useEventStore.getState().loadSession(SessionId('session-1')))

		expect(page.textContent).toBe(REASON)
	})

	test('the error of a session that was left does not show in the next one', async () => {
		const page = await show('services')
		const slowRefusal = Promise.withResolvers<Response>()
		const { loadSession } = useEventStore.getState()
		fetchSpy.mockImplementationOnce(Object.assign(() => slowRefusal.promise, { preconnect: fetch.preconnect }))
		answer = () => Response.json({ ok: true, value: { events: [], lastIndex: -1 } })
		await settle(() => {
			void loadSession(SessionId('session-1'))
			void loadSession(SessionId('session-2'))
		})
		await settle(() => slowRefusal.resolve(refusal()))

		expect(page.textContent).toBe('No services configured')
	})

	test('the logs say why instead of being empty, until they can be read', async () => {
		answer = refusal
		const page = await show('logs')
		expect(page.textContent).toContain(REASON)
		expect(page.textContent).not.toContain('No log entries yet')

		answer = () => logs()
		await settle(() => repeat())
		expect(page.textContent).not.toContain(REASON)
		expect(page.textContent).toContain('No log entries yet')
	})

	test('the logs keep the entries they have', async () => {
		let reads = 0
		answer = () => (reads++ === 0 ? logs('the first entry') : refusal())
		const page = await show('logs')

		expect(page.textContent).toContain('the first entry')
		expect(page.textContent).toContain(REASON)
	})
})
