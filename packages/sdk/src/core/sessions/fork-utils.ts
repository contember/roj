import type { DomainEvent, FactoryEventType } from '~/core/events/types.js'
import type { llmEvents } from '~/core/llm/state.js'
import type { SessionId } from '~/core/sessions/schema.js'
import type { toolEvents } from '~/core/tools/state.js'
import type { SessionCreatedEvent } from './state.js'
import { isSessionCreatedEvent } from './state.js'

type BilledEvent = (typeof llmEvents)['Events']['inference_completed' | 'auxiliary_inference_completed']

const isBilledEvent = (event: DomainEvent): event is BilledEvent =>
	event.type === 'inference_completed' || event.type === 'auxiliary_inference_completed'

/**
 * Rewrite events for a fork: slice to eventIndex (inclusive), rewrite sessionId,
 * add forkedFrom to the session_created event, and drop the cost of copied calls:
 * they were paid for in the source session. Their tokens stay, as limits count them.
 */
export function rewriteEventsForFork(
	sourceEvents: DomainEvent[],
	eventIndex: number,
	newSessionId: SessionId,
	sourceSessionId: SessionId,
): DomainEvent[] {
	const sliced = sourceEvents.slice(0, eventIndex + 1)

	return sliced.map((event) => {
		if (isSessionCreatedEvent(event)) {
			return {
				...event,
				sessionId: newSessionId,
				forkedFrom: { sessionId: sourceSessionId, eventIndex },
			} satisfies SessionCreatedEvent
		}
		if (isBilledEvent(event)) {
			return { ...event, sessionId: newSessionId, metrics: { ...event.metrics, cost: undefined } } satisfies BilledEvent
		}
		return { ...event, sessionId: newSessionId }
	})
}

/**
 * Snapshot refs found at a given event index.
 */
export interface SnapshotRefsAtIndex {
	sessionRef?: string
	workspaceRef?: string
}

type SnapshotRefEvent = FactoryEventType<typeof toolEvents>

/**
 * Scan backwards from eventIndex to find the most recent sessionRef and workspaceRef
 * from tool_completed or tool_failed events.
 */
export function findSnapshotRefsAtIndex(
	events: DomainEvent[],
	eventIndex: number,
): SnapshotRefsAtIndex {
	let sessionRef: string | undefined
	let workspaceRef: string | undefined

	for (let i = eventIndex; i >= 0; i--) {
		const event = events[i] as SnapshotRefEvent

		if (
			event.type === 'tool_completed'
			|| event.type === 'tool_failed'
		) {
			if (!sessionRef && event.sessionRef) {
				sessionRef = event.sessionRef
			}
			if (!workspaceRef && event.workspaceRef) {
				workspaceRef = event.workspaceRef
			}

			if (sessionRef && workspaceRef) break
		}
	}

	return { sessionRef, workspaceRef }
}
