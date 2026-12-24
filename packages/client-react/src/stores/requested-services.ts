import { useSessionStore } from './session-store.js'

/** The pause before each ask for a missing service, counted from the ask before it. After the last one nothing asks. */
const ASK_PAUSES_MS = [0, 5_000, 10_000, 30_000, 75_000]

/** A service that ran this long works: when it stops later, it gets all the asks again. */
const STABLE_AFTER_MS = 60_000

/** How long after the last ask a service that no component wants any more loses its count of asks. */
const FORGET_AFTER_MS = 75_000

interface ServiceKeeper {
	hold: () => void
	release: () => void
}

/** One per service, so that all the components that want it share its asks, also after a remount. */
const keepers = new Map<string, ServiceKeeper>()

/**
 * Asks the platform to start a service while the session lacks it, until the returned function is called. Every ask
 * restarts a failed service, whose statuses come back to the store, so the asks follow the clock and never the statuses.
 */
export function keepServiceStarted(instanceId: string, sessionId: string, serviceType: string): () => void {
	const key = JSON.stringify([instanceId, sessionId, serviceType])
	let keeper = keepers.get(key)
	if (!keeper) {
		keeper = createKeeper({ instanceId, sessionId, serviceType, onForgotten: () => keepers.delete(key) })
		keepers.set(key, keeper)
	}
	keeper.hold()
	return keeper.release
}

function createKeeper({ instanceId, sessionId, serviceType, onForgotten }: {
	instanceId: string
	sessionId: string
	serviceType: string
	onForgotten: () => void
}): ServiceKeeper {
	let holders = 0
	let service: 'missing' | 'running' | 'unknown' = 'unknown'
	let asks = 0
	// `performance.now()` times: the wall clock can jump.
	let askedAt = Number.NEGATIVE_INFINITY
	let runningSince = 0
	let askTimer: ReturnType<typeof setTimeout> | undefined
	let forgetTimer: ReturnType<typeof setTimeout> | undefined
	let unsubscribe = () => {}

	const scheduleAsk = () => {
		const pause = ASK_PAUSES_MS[asks]
		if (pause === undefined) return
		askTimer = setTimeout(() => {
			asks++
			askedAt = performance.now()
			scheduleAsk()
			useSessionStore.getState().fetchServiceUrl(instanceId, sessionId, serviceType)
		}, Math.max(0, askedAt + pause - performance.now()))
	}

	const setService = (next: typeof service) => {
		if (next === service) return
		if (service === 'running' && performance.now() - runningSince >= STABLE_AFTER_MS) asks = 0
		service = next
		clearTimeout(askTimer)
		if (service === 'missing' && holders > 0) scheduleAsk()
		if (service === 'running') runningSince = performance.now()
	}

	const readStore = () => {
		const state = useSessionStore.getState()
		if (state.status !== 'active' || state.sessionId !== sessionId) {
			// Unmounting `useChat` clears the session, which says nothing about the service.
			if (holders > 0) setService('unknown')
		}
		else setService(state.services.has(serviceType) ? 'running' : 'missing')
	}

	return {
		hold: () => {
			holders++
			if (holders > 1) return
			clearTimeout(forgetTimer)
			unsubscribe()
			unsubscribe = useSessionStore.subscribe(readStore)
			// What was missing without a holder is asked for now.
			if (service === 'missing') service = 'unknown'
			readStore()
		},
		release: () => {
			holders--
			if (holders > 0) return
			// A run goes on over a remount, and its end is still noticed; asks wait for the next holder.
			clearTimeout(askTimer)
			forgetTimer = setTimeout(() => {
				unsubscribe()
				onForgotten()
			}, Math.max(0, askedAt + FORGET_AFTER_MS - performance.now()))
		},
	}
}
