import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, jest, spyOn } from 'bun:test'
import { SessionId } from '@roj-ai/shared'
import { JSDOM } from 'jsdom'
import { type ReactNode, StrictMode } from 'react'

import { useSessionStore } from './stores/session-store.js'
import { useChat } from './useChat.js'
import { usePreviewUrl } from './usePreviewUrl.js'

const MINUTE = 60_000
const INSTANCE = 'instance-1'

const dom = new JSDOM('<!doctype html><html><body></body></html>')
const globals = { window: dom.window, document: dom.window.document, navigator: dom.window.navigator, IS_REACT_ACT_ENVIRONMENT: true }
const previousGlobals = new Map(Object.keys(globals).map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]))
const initialState = useSessionStore.getState()

let act: typeof import('react').act
let createRoot: typeof import('react-dom/client').createRoot
const unmounts: Array<() => void> = []

// The hooks remember their asks per session, so every test has its own.
let sessionId = SessionId('session-0')
let sessionCount = 0

/** What the platform does when it is asked for the URL of a service. */
let onAsk: (serviceType: string) => void = () => {}
/** The answers still to come, oldest first; a test that wants a late one resolves it. */
let answers: Array<(url: string | null) => void> = []
let askedAt: number[] = []
let fetchSpy: { mockRestore: () => void }

beforeAll(async () => {
	for (const [name, value] of Object.entries(globals)) Object.defineProperty(globalThis, name, { value, configurable: true, writable: true })
	// The DOM globals must exist before react-dom loads.
	;[{ act }, { createRoot }] = await Promise.all([import('react'), import('react-dom/client')])
})

afterAll(() => {
	for (const [name, descriptor] of previousGlobals) {
		if (descriptor) Object.defineProperty(globalThis, name, descriptor)
		else Reflect.deleteProperty(globalThis, name)
	}
	dom.window.close()
})

beforeEach(() => {
	jest.useFakeTimers()
	sessionId = SessionId(`session-${++sessionCount}`)
	onAsk = () => {}
	answers = []
	askedAt = []
	fetchSpy = spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
		const body = typeof init?.body === 'string' ? init.body : ''
		if (body.includes('"getServiceUrls"')) {
			const answer = Promise.withResolvers<string | null>()
			answers.push(answer.resolve)
			return Response.json({ ok: true, value: { services: [{ serviceType: 'dev', code: await answer.promise, port: 5173 }] } })
		}
		if (!body.includes('"getServiceUrl"')) return Response.json({ ok: false, error: { type: 'not_found', message: 'not mocked' } })
		askedAt.push(performance.now())
		const answer = Promise.withResolvers<string | null>()
		answers.push(answer.resolve)
		onAsk(body.includes('"docs"') ? 'docs' : 'dev')
		return Response.json({ ok: true, value: { url: await answer.promise } })
	})
	useSessionStore.setState({ sessionId, status: 'active' })
})

afterEach(() => {
	for (const unmount of unmounts.splice(0)) unmount()
	jest.useRealTimers()
	fetchSpy.mockRestore()
	useSessionStore.setState(initialState, true)
})

function report(status: string, serviceType = 'dev'): void {
	useSessionStore.getState().handleServerMessage('serviceStatus', { sessionId, serviceType, status, code: 'abc', port: 5173 })
}

/** The statuses come one by one over the WebSocket, not within the ask. */
function failAtOnce(serviceType: string): void {
	setTimeout(() => report('starting', serviceType), 10)
	setTimeout(() => report('failed', serviceType), 60)
}

/** In small steps, so that React renders and runs its effects between the statuses. */
function pass(ms: number, step = 50): void {
	for (let passed = 0; passed < ms; passed += step) act(() => void jest.advanceTimersByTime(Math.min(step, ms - passed)))
}

function render(node: ReactNode): { rerender: (node: ReactNode) => void; unmount: () => void; text: () => string | null } {
	const container = document.createElement('div')
	const root = createRoot(container)
	act(() => root.render(node))
	const unmount = () => act(() => root.unmount())
	unmounts.push(unmount)
	return { rerender: (next) => act(() => root.render(next)), unmount, text: () => container.textContent }
}

function Preview({ serviceType = 'dev' }: { serviceType?: string }) {
	return usePreviewUrl({ instanceId: INSTANCE, baseDomain: 'example.com', serviceType }) ?? 'no preview'
}

/** Passes `services` as a new array on every render, as an inline literal does. */
function Chat({ services = ['dev'] }: { services?: string[] }) {
	const chat = useChat({ platformUrl: 'https://example.com', instanceId: INSTANCE, sessionId, token: 'token', autoConnect: false, services: [...services] })
	return `${chat.services.size} services`
}

const pausesOfAsks = () => askedAt.map((at) => Math.round(at - (askedAt[0] ?? 0)))

describe('a service that fails right after its start', () => {
	it.each([
		['usePreviewUrl', () => <Preview />],
		['useChat with a new array on every render', () => <Chat />],
		['both hooks together', () => <><Chat /><Preview /><Preview /></>],
		['both hooks in the strict mode', () => <StrictMode><Chat /><Preview /></StrictMode>],
	])('is asked for a limited number of times with pauses by %s', (_name, renderHosts) => {
		onAsk = failAtOnce
		const host = render(<div>{renderHosts()}</div>)
		const rerenderFor = (ms: number, step: number) => {
			for (let passed = 0; passed < ms; passed += step) {
				pass(step)
				// A new state of the store renders the hooks again without a change of the services.
				act(() => useSessionStore.setState({ messages: [] }))
			}
		}
		rerenderFor(4_000, 50)
		expect(askedAt).toHaveLength(1)
		rerenderFor(10 * MINUTE, 500)
		expect(host.text()).not.toBe('')
		expect(pausesOfAsks()).toEqual([0, 5_000, 15_000, 45_000, 120_000])
	})

	it('is not asked for again when a component is mounted again on every status', () => {
		onAsk = failAtOnce
		const host = render(<Preview key={0} />)
		for (let i = 1; i <= 80; i++) {
			host.rerender(<Preview key={i} />)
			pass(50)
		}
		expect(askedAt).toHaveLength(1)
	})

	it('is asked for again when the user comes back to it later', () => {
		onAsk = failAtOnce
		render(<Preview />).unmount()
		const first = render(<Preview />)
		pass(3 * MINUTE, 500)
		expect(askedAt).toHaveLength(5)
		first.unmount()
		pass(MINUTE, 500)
		render(<Preview />)
		pass(1_000)
		expect(askedAt).toHaveLength(6)
	})
})

it('asks for each service of useChat on its own', () => {
	const asked: string[] = []
	onAsk = (serviceType) => asked.push(serviceType)
	render(<Chat services={['dev', 'docs', 'dev']} />)
	pass(1_000)
	expect(asked.sort()).toEqual(['dev', 'docs'])
})

it('asks for nothing before the session is loaded', () => {
	useSessionStore.setState({ status: 'loading' })
	render(<><Chat /><Preview /></>)
	pass(MINUTE, 500)
	expect(askedAt).toHaveLength(0)
	act(() => useSessionStore.setState({ status: 'active' }))
	pass(100)
	expect(askedAt).toHaveLength(1)
})

describe('a service that becomes ready', () => {
	it('shows without a reload, also after the last ask', () => {
		onAsk = failAtOnce
		const host = render(<Preview />)
		pass(10 * MINUTE, 500)
		expect(host.text()).toBe('no preview')
		act(() => report('ready'))
		expect(host.text()).toContain('abc')
	})

	it('shows from the answer when its status never came', async () => {
		const host = render(<Preview />)
		pass(100)
		await act(async () => answers[0]?.('from-answer'))
		expect(host.text()).toContain('from-answer')
	})

	it('is started again at once when it stops after a long run', () => {
		onAsk = () => setTimeout(() => report('ready'), 10)
		render(<Preview />)
		pass(5 * MINUTE, 500)
		expect(askedAt).toHaveLength(1)
		act(() => report('stopped'))
		pass(100)
		expect(askedAt).toHaveLength(2)
	})

	it('is started again after a long run although its component was mounted again meanwhile', () => {
		onAsk = failAtOnce
		const host = render(<Preview key={0} />)
		pass(110_000, 500)
		expect(askedAt).toHaveLength(4)
		onAsk = () => setTimeout(() => report('ready'), 10)
		pass(15_000, 500)
		expect(askedAt).toHaveLength(5)
		for (let i = 1; i <= 3; i++) {
			host.rerender(<Preview key={i} />)
			pass(30_000, 500)
		}
		act(() => report('stopped'))
		pass(100)
		expect(askedAt).toHaveLength(6)
	})

	it('does not get new asks by a short run that ended while no component wanted it', () => {
		onAsk = failAtOnce
		const host = render(<Preview />)
		pass(110_000, 500)
		onAsk = () => setTimeout(() => report('ready'), 10)
		pass(11_000, 500)
		expect(askedAt).toHaveLength(5)
		host.unmount()
		pass(1_000)
		report('failed')
		pass(63_000, 500)
		render(<Preview />)
		pass(1_000)
		expect(askedAt).toHaveLength(5)
	})

	it('does not get new asks by a short run', () => {
		onAsk = () => {
			setTimeout(() => report('ready'), 10)
			setTimeout(() => report('failed'), 3_000)
		}
		render(<Preview />)
		pass(10 * MINUTE, 500)
		expect(askedAt).toHaveLength(5)
	})
})

describe('a late URL answer', () => {
	const dev = () => useSessionStore.getState().services.get('dev')
	const settle = async (index: number, url: string) => {
		answers[index]?.(url)
		// The answer passes the response, its body and the RPC client before it reaches the store.
		for (let i = 0; i < 20; i++) await Promise.resolve()
		await new Response('{}').json()
		for (let i = 0; i < 20; i++) await Promise.resolve()
	}
	const ask = () => useSessionStore.getState().fetchServiceUrl(INSTANCE, sessionId, 'dev')

	it('does not bring back a service that failed since the ask', async () => {
		ask()
		report('starting')
		report('failed')
		await settle(0, 'late')
		expect(dev()).toBeUndefined()
	})

	it('does not replace the URL of a service that failed and started again since the ask', async () => {
		ask()
		report('failed')
		report('starting')
		report('ready')
		await settle(0, 'late')
		expect(dev()?.code).toBe('abc')
	})

	it('does not bring back a failed service from the list of all URLs either', async () => {
		useSessionStore.getState().fetchAllServiceUrls(sessionId)
		report('failed')
		report('starting')
		await settle(0, 'late')
		expect(dev()).toBeUndefined()
	})

	it('is used from the list of all URLs when nothing stopped', async () => {
		useSessionStore.getState().fetchAllServiceUrls(sessionId)
		await settle(0, 'listed')
		expect(dev()?.code).toBe('listed')
	})

	it('is used when the service only started since the ask', async () => {
		report('failed')
		ask()
		report('starting')
		await settle(0, 'fresh')
		expect(dev()?.code).toBe('fresh')
	})

	it('is not written into another session', async () => {
		ask()
		useSessionStore.setState({ sessionId: SessionId('another-session') })
		await settle(0, 'late')
		expect(dev()).toBeUndefined()
	})

	it('is not written after the session was loaded again', async () => {
		ask()
		void useSessionStore.getState().loadSession(sessionId, 'project-1')
		await settle(0, 'late')
		expect(dev()).toBeUndefined()
	})
})

it('keeps the services as they are when a status changes nothing', () => {
	report('ready')
	const { services } = useSessionStore.getState()
	report('ready')
	expect(useSessionStore.getState().services).toBe(services)
	report('failed')
	const empty = useSessionStore.getState().services
	expect(empty.size).toBe(0)
	report('starting')
	report('failed')
	expect(useSessionStore.getState().services).toBe(empty)
})
