/**
 * Agent Status Plugin
 *
 * Emits agentStatus notifications to connected clients whenever an agent
 * (entry or sub) becomes active or idle. Powers real-time "thinking" indicators.
 *
 * `thinking` is re-emitted on every iteration of the agent loop (inference and
 * tool exec) — idempotent on the client (`activeAgents.set(agentId, …)`) — so
 * the indicator survives sub-agent re-invocation. `onStart` would only fire
 * once per agent lifetime; sub-agents called repeatedly by an orchestrator
 * would emit `idle` (per onComplete) but never another `thinking`, leaving the
 * UI looking frozen.
 *
 * `idle` fires on `onComplete`, `onError`, and `onPause` — covers every terminal
 * state of an agent turn, including hard-limit pauses (limits-guard) and manual
 * `Session.pauseAgent` calls that would otherwise leave the indicator hung.
 *
 * Every `agentStatus` names the failure or pause it belongs to in `stop`, null when there is none, so one status is enough
 * to know where the agent stands:
 * - `thinking` with a stop: the agent's own retry runs and the outage may still last; with null: it works, or has recovered
 * - `error`: that retry failed again. Not `idle`, and no second `agentStopped`: hosts alert and take the end of a turn from them
 * - `idle` with a stop whose `willRetry` is false: the agent waits for new input
 *
 * Alongside the `idle` status, abnormal terminal states (pause / error) also emit
 * a dedicated `agentStopped` notification carrying the pause reason / error detail,
 * so consumers (e.g. a Cloudflare worker) can alert on a budget pause or crash —
 * which the coarse `idle` status alone can't distinguish from a normal completion.
 * The notifications are live only; `sessions.get` lists the same stops (`stoppedAgents`) and who works (`workingAgents`)
 * for a client that connects.
 */

import z from 'zod/v4'
import { type AgentId, agentIdSchema, protocolAgentStatusSchema } from '~/core/agents/schema.js'
import { type AgentState, type AgentStop, agentStopSchema, getAgentStop } from '~/core/agents/state.js'
import { definePlugin } from '~/core/plugins/index.js'
import { type SessionId, sessionIdSchema } from '~/core/sessions/schema.js'
import { errorAtRest } from '~/core/sessions/state.js'
import { describeThrown } from '~/lib/utils/describe-thrown.js'

/**
 * Payload for the `agentStopped` notification — emitted when an agent reaches an
 * abnormal terminal state (paused or errored), as opposed to a normal idle.
 */
export const agentStoppedNotificationSchema = agentStopSchema.extend({
	sessionId: sessionIdSchema,
})

export type AgentStoppedNotification = z.infer<typeof agentStoppedNotificationSchema>

/** The outage the agent's own retry has not ended yet. Any other stop is over once the agent works. */
const stopBehindWork = (agent: AgentState) =>
	agent.status !== 'paused' && agent.inferenceError?.willRetry === true ? getAgentStop(agent) : null

const statusOf = (ctx: { sessionId: SessionId; agentId: AgentId; agentState: AgentState }, status: 'thinking' | 'idle' | 'error', stop: AgentStop | null) => ({
	sessionId: ctx.sessionId,
	agentId: ctx.agentId,
	status,
	definitionName: ctx.agentState.definitionName,
	stop,
	timestamp: Date.now(),
})

export const agentStatusPlugin = definePlugin('agent-status')
	.order(50)
	.notification('agentStatus', {
		schema: z.object({
			sessionId: sessionIdSchema,
			agentId: agentIdSchema,
			status: protocolAgentStatusSchema,
			definitionName: z.string().optional(),
			/** The failure or pause behind the status, null when there is none. Absent from a version that does not tell. */
			stop: agentStopSchema.nullable().optional(),
			timestamp: z.number(),
		}),
	})
	.notification('agentStopped', {
		schema: agentStoppedNotificationSchema,
	})
	.hook('onStart', async (ctx) => {
		ctx.notify('agentStatus', statusOf(ctx, 'thinking', null))
		return null
	})
	.hook('beforeInference', async (ctx) => {
		ctx.notify('agentStatus', statusOf(ctx, 'thinking', stopBehindWork(ctx.agentState)))
		return null
	})
	.hook('afterInference', async (ctx) => {
		// The outage is over. The next step may be a long silent tool, so this does not wait for it.
		if (stopBehindWork(ctx.agentState) !== null) ctx.notify('agentStatus', statusOf(ctx, 'thinking', null))
		return null
	})
	.hook('beforeToolCall', async (ctx) => {
		try {
			ctx.notify('agentStatus', statusOf(ctx, 'thinking', null))
		} catch (error) {
			// A throw from this hook would block the tool, and the status guards nothing.
			ctx.logger.error('Agent status not sent', error instanceof Error ? error : new Error(describeThrown(error)), { agentId: ctx.agentId })
		}
		return null
	})
	.hook('onRetryFailed', async (ctx) => {
		ctx.notify('agentStatus', statusOf(ctx, 'error', getAgentStop(ctx.agentState)))
		return null
	})
	.hook('onComplete', async (ctx) => {
		ctx.notify('agentStatus', statusOf(ctx, 'idle', getAgentStop({ ...ctx.agentState, inferenceError: errorAtRest(ctx.agentState) })))
		return null
	})
	.hook('onError', async (ctx) => {
		// Emit idle for both entry and sub-agents — without this the client's
		// `activeAgents` map keeps the agent flagged thinking until reconnect,
		// since the session-store no longer clears it on chat_message/ask_user.
		ctx.notify('agentStatus', statusOf(ctx, 'idle', getAgentStop(ctx.agentState)))
		// Paused while the failing call ran: the agent is not errored, and its stop is the pause.
		if (ctx.agentState.status === 'paused') return null
		// Additive abnormal-terminal signal for alerting (e.g. worker crash alert).
		ctx.notify('agentStopped', {
			sessionId: ctx.sessionId,
			agentId: ctx.agentId,
			definitionName: ctx.agentState.definitionName,
			kind: 'errored',
			message: ctx.error,
			inferenceFailure: ctx.inferenceFailure,
			willRetry: ctx.agentState.inferenceError?.willRetry,
			timestamp: Date.now(),
		})
		return null
	})
	.hook('onPause', async (ctx) => {
		// Pause never reaches onComplete (e.g. limits-guard hard limit, manual
		// pauseAgent API). Without this the indicator stays "thinking" until the
		// agent is resumed.
		ctx.notify('agentStatus', statusOf(ctx, 'idle', getAgentStop(ctx.agentState)))
		// Additive abnormal-terminal signal carrying the structured pause reason and
		// message. Read from agentState (set by the agent_paused reducer) rather than
		// the loosely-typed `ctx.reason`, which actually carries the message string.
		// A budget breach surfaces as reason:'handler' with the budget detail in
		// `message` (limits-guard pauses via beforeInference `{action:'pause'}`).
		ctx.notify('agentStopped', {
			sessionId: ctx.sessionId,
			agentId: ctx.agentId,
			definitionName: ctx.agentState.definitionName,
			kind: 'paused',
			reason: ctx.agentState.pauseReason,
			message: ctx.agentState.pauseMessage,
			inferenceFailure: ctx.agentState.pauseInferenceFailure,
			resumesOnInput: ctx.agentState.pauseResumesOnInput === true,
			timestamp: Date.now(),
		})
		return null
	})
	.build()
