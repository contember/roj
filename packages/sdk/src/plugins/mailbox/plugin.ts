/**
 * Mailbox Plugin - Inter-agent communication via message passing
 *
 * Level 1 (Preset): Empty config (mailbox is always enabled)
 * Level 2 (Session): Events factory + state slice + methods + tools
 * Level 3 (Agent): send_message tool for communication
 */

import z from "zod/v4";
import { getAgentRole } from "~/core/agents/agent-roles.js";
import { type AgentId, agentIdSchema } from "~/core/agents/schema.js";
import { closedTurnAdvice, missingDefinitionRefusal } from "~/core/agents/state.js";
import { type DomainError, SessionErrors, ValidationErrors } from "~/core/errors.js";
import type { InferenceFailure } from "~/core/llm/schema.js";
import { llmEvents } from "~/core/llm/state.js";
import { definePlugin } from "~/core/plugins/plugin-builder.js";
import type { SessionContext } from "~/core/sessions/context.js";
import { selectPluginState } from "~/core/sessions/reducer.js";
import type { SessionState } from "~/core/sessions/state.js";
import { createTool } from "~/core/tools/definition.js";
import type { ToolError } from "~/core/tools/index.js";
import { agentWakeKey } from "~/core/wake-key.js";
import { Err, Ok, type Result } from "~/lib/utils/result.js";
import { hasOpenQuestion, hasPendingUserInput } from "~/plugins/user-chat/plugin.js";
import type { WorkerEntry, WorkerId } from "~/plugins/workers/worker.js";
import { canCommunicateWith, getCommunicableAgents } from "./helpers.js";
import {
	CHILD_REPORTING_SECTION,
	COMMUNICATOR_FLOW_SECTION,
	ENTRY_ROLE_SECTION,
	formatMailboxForLLM,
	ORCHESTRATOR_REPORTING_SECTION,
} from "./prompts.js";
import {
	getAgentUnconsumedMailbox,
	type MailboxPluginState,
	selectMailboxState,
} from "./query.js";
import { generateMessageId, type MessageId } from "./schema.js";
import type { MailboxMessage, MailboxMessageSender } from "./schema.js";
import { mailboxEvents } from "./state.js";

/**
 * Session-wide mailbox configuration.
 */
export type MailboxPresetConfig = {};

/**
 * Agent-specific mailbox configuration.
 */
export interface MailboxAgentConfig {
	/** If true, agent sends a completion message to its parent when it has no more work. */
	sendCompletionMessage?: boolean;
}

/** What a parent reads when its child's turn failed, with the way to go on when there is one. */
function describeFailure(error: string, failure: InferenceFailure | undefined): string {
	const advice = closedTurnAdvice(failure);
	const report = `Agent encountered an error: ${error}`;
	return advice === null ? report : `${report}. ${advice}`;
}

type MissingAgentReporting = Pick<
	SessionContext,
	"getSessionState" | "emitEvent" | "emitEvents" | "reserveMailboxMessageSequence"
> & { scheduleAgent: (agentId: AgentId) => void; pluginContext: MailboxPluginContext };

interface MailboxPluginContext {
	/** Agents whose report is being written, so a concurrent one does not repeat it. */
	reporting: Set<AgentId>;
}

/**
 * Tells, once, the nearest defined agent above one without a definition that no answer will come from that branch.
 * The report names the child of that agent, the one it knows.
 */
async function reportMissingAgent(ctx: MissingAgentReporting, agentId: AgentId): Promise<void> {
	const state = ctx.getSessionState();
	let agent = state.agents.get(agentId);
	if (!agent?.definitionMissing) return;
	let parent = agent.parentId ? state.agents.get(agent.parentId) : undefined;
	while (parent?.definitionMissing) {
		agent = parent;
		parent = agent.parentId ? state.agents.get(agent.parentId) : undefined;
	}
	const { reporting } = ctx.pluginContext;
	if (!parent || reporting.has(agent.id) || selectMailboxState(state).reportedMissing?.has(agent.id)) return;

	reporting.add(agent.id);
	try {
		const sequence = ctx.reserveMailboxMessageSequence();
		await ctx.emitEvents([
			mailboxEvents.create("mailbox_message", {
				toAgentId: parent.id,
				sequence,
				message: {
					id: generateMessageId(sequence),
					from: agent.id,
					content: describePause(agent.id, agent.pauseMessage),
					timestamp: Date.now(),
					consumed: false,
				},
			}),
			mailboxEvents.create("missing_agent_reported", { agentId: agent.id, parentId: parent.id }),
		]);
	} finally {
		reporting.delete(agent.id);
	}
	ctx.scheduleAgent(parent.id);
}

/** Stores a message and wakes its reader. */
async function deliverMessage(
	ctx: MissingAgentReporting,
	{ toAgentId, from, content, sequence }: { toAgentId: AgentId; from: MailboxMessageSender; content: string; sequence: number },
): Promise<MessageId> {
	const messageId = generateMessageId(sequence);
	await ctx.emitEvent(
		mailboxEvents.create("mailbox_message", {
			toAgentId,
			sequence,
			message: { id: messageId, from, content, timestamp: Date.now(), consumed: false },
		}),
	);
	ctx.scheduleAgent(toAgentId);
	await reportMissingAgent(ctx, toAgentId);
	return messageId;
}

type ChildHookContext = Omit<MissingAgentReporting, "scheduleAgent"> & Pick<SessionContext, "sessionId" | "platform" | "logger"> & {
	agentId: AgentId;
	self: { send: (input: { fromAgentId: AgentId; toAgentId: AgentId; content: string }) => Promise<Result<{ messageId: string }, DomainError>> };
};

/**
 * Tells the parent how its child ended. This is the runtime's own report, not an action of the agent: a guard may refuse it,
 * but one that only failed must not leave the parent waiting for good.
 */
async function reportToParent(ctx: ChildHookContext, parentId: AgentId, content: string): Promise<void> {
	const sent = await ctx.self.send({ fromAgentId: ctx.agentId, toAgentId: parentId, content });
	if (sent.ok || sent.error.type !== "method_guard_failed") return;
	// An agent's hook can schedule only its own agent; a delivered retry wake schedules the one it names.
	const scheduleAgent = (agentId: AgentId): void => {
		ctx.platform.scheduler.wake(agentWakeKey(ctx.sessionId, agentId, "retry"), 0).catch((error) => {
			ctx.logger.error("Parent not woken for its child's report", error instanceof Error ? error : undefined, { agentId });
		});
	};
	await deliverMessage({ ...ctx, scheduleAgent }, { toAgentId: parentId, from: ctx.agentId, content, sequence: ctx.reserveMailboxMessageSequence() });
}

/** Whether an agent without a definition has something left to do or to wait for, so its parent may wait for it. */
function isUnfinished(state: SessionState, agentId: AgentId, released: boolean): boolean {
	const workers = selectPluginState<ReadonlyMap<WorkerId, WorkerEntry>>(state, "workers");
	return state.agents.get(agentId)?.definitionMissing?.hadWork === true
		|| getAgentUnconsumedMailbox(selectMailboxState(state), agentId).length > 0
		|| hasPendingUserInput(state, agentId)
		|| hasOpenQuestion(state, agentId)
		|| [...workers?.values() ?? []].some((worker) =>
			worker.agentId === agentId
			&& (worker.status === "running" || (worker.status === "paused" && (released || worker.pauseResumesOnInput !== true))));
}

/** Reports every agent without a definition that its parent may be waiting for. What a restore holds waits for `released`. */
async function reportMissingAgents(ctx: MissingAgentReporting, { released }: { released: boolean }): Promise<void> {
	const state = ctx.getSessionState();
	for (const agent of state.agents.values()) {
		if (!agent.definitionMissing || (agent.definitionMissing.held && !released)) continue;
		if (isUnfinished(state, agent.id, released)) await reportMissingAgent(ctx, agent.id);
	}
}

/** What a parent reads when its child paused. */
function describePause(agentId: AgentId, reason: string | undefined): string {
	return `<child-paused agent="${agentId}">${reason ?? "no reason given"}</child-paused>`;
}

function withoutReport(state: MailboxPluginState, agentId: AgentId): MailboxPluginState {
	if (!state.reportedMissing?.has(agentId)) return state;
	const reportedMissing = new Map(state.reportedMissing);
	reportedMissing.delete(agentId);
	return { ...state, reportedMissing };
}

export const mailboxPlugin = definePlugin("mailbox")
	.order(30)
	.pluginConfig<MailboxPresetConfig>()
	.agentConfig<MailboxAgentConfig>()
	.events([mailboxEvents, llmEvents])
	.state<MailboxPluginState>({
		key: "mailbox",
		initial: (): MailboxPluginState => ({
			agentMailboxes: new Map(),
			messageSequence: 0,
		}),
		reduce: (state, event) => {
			switch (event.type) {
				case "mailbox_message": {
					const agentMailbox = state.agentMailboxes.get(event.toAgentId) ?? [];
					const newMailboxes = new Map(state.agentMailboxes);
					newMailboxes.set(event.toAgentId, [...agentMailbox, event.message]);
					const parsedSequence = /^m(\d+)$/.exec(event.message.id);
					const messageSequence = Math.max(
						state.messageSequence ?? 0,
						event.sequence ?? 0,
						parsedSequence ? Number(parsedSequence[1]) : (state.messageSequence ?? 0) + 1,
					);
					// New work from the parent that was told: the next absence is news again.
					const answered = state.reportedMissing?.get(event.toAgentId) === event.message.from;
					return {
						...(answered ? withoutReport(state, event.toAgentId) : state),
						agentMailboxes: newMailboxes,
						messageSequence,
					};
				}

				case "mailbox_consumed": {
					const mailbox = state.agentMailboxes.get(event.agentId);
					if (!mailbox) return state;
					const consumedSet = new Set(event.messageIds);
					const newMailboxes = new Map(state.agentMailboxes);
					const remaining = mailbox.filter((message) => !consumedSet.has(message.id));
					if (remaining.length === 0) newMailboxes.delete(event.agentId);
					else newMailboxes.set(event.agentId, remaining);
					return { ...state, agentMailboxes: newMailboxes };
				}

				case "missing_agent_reported":
					return { ...state, reportedMissing: new Map(state.reportedMissing).set(event.agentId, event.parentId) };

				case "inference_started":
					return withoutReport(state, event.agentId);

				default:
					return state;
			}
		},
	})
	.context(async (): Promise<MailboxPluginContext> => ({ reporting: new Set() }))
	.method("send", {
		input: z.object({
			fromAgentId: agentIdSchema.optional(),
			toAgentId: agentIdSchema,
			content: z.string(),
			debug: z.boolean().optional(),
			fromSupervisor: z.boolean().optional(),
		}),
		output: z.object({ messageId: z.string() }),
		handler: async (ctx, input) => {
			const { toAgentId, content } = input;
			if (ctx.getSessionState().status === "closed") {
				return Err(SessionErrors.closed(String(ctx.sessionId)));
			}

			let from: MailboxMessageSender;
			if (input.fromSupervisor) from = "supervisor";
			else if (input.debug) from = "debug";
			else {
				const fromAgentId = input.fromAgentId;
				if (!fromAgentId) {
					return Err(
						ValidationErrors.invalid(
							"fromAgentId is required for non-debug messages",
						),
					);
				}

				if (!canCommunicateWith(ctx.getSessionState(), fromAgentId, toAgentId)) {
					const allowed = getCommunicableAgents(ctx.getSessionState(), fromAgentId);
					const allowedStr = allowed.length > 0 ? allowed.join(", ") : "none";
					return Err(
						ValidationErrors.invalid(
							`Cannot send message to agent ${toAgentId}. You can only communicate with your parent or children. Allowed agents: ${allowedStr}`,
						),
					);
				}
				from = fromAgentId;

				// The sender would wait for an answer that cannot come. A child's report is kept for when the agent is back.
				const target = ctx.getSessionState().agents.get(toAgentId);
				const refusal = target && ctx.getSessionState().agents.get(fromAgentId)?.parentId !== toAgentId ? missingDefinitionRefusal(target) : null;
				if (refusal !== null) return Err(ValidationErrors.invalid(refusal));
			}

			let sequence: number;
			try {
				sequence = ctx.reserveMailboxMessageSequence();
			} catch {
				return Err(SessionErrors.closed(String(ctx.sessionId)));
			}
			return Ok({ messageId: await deliverMessage(ctx, { toAgentId, from, content, sequence }) });
		},
	})
	.dequeue({
		hasPendingMessages: (ctx) => {
			return getAgentUnconsumedMailbox(ctx.pluginState, ctx.agentId).length > 0;
		},

		getPendingMessages: (ctx) => {
			const unconsumed = getAgentUnconsumedMailbox(
				ctx.pluginState,
				ctx.agentId,
			);
			if (unconsumed.length === 0) return null;
			return {
				messages: [
					{
						role: "user",
						content: formatMailboxForLLM(unconsumed, Date.now()),
						sourceMessageIds: unconsumed.map((m: MailboxMessage) => m.id),
					},
				],
				token: unconsumed.map((m: MailboxMessage) => m.id),
			};
		},

		markConsumed: async (ctx, token) => {
			await ctx.emitEvent(
				mailboxEvents.create("mailbox_consumed", {
					agentId: ctx.agentId,
					messageIds: token,
				}),
			);
		},
	})
	.sessionHook("onSessionReady", async (ctx) => {
		if (ctx.resumeInterruptedWork) await reportMissingAgents(ctx, { released: false });
	})
	.sessionHook("onHoldRelease", async (ctx) => {
		await reportMissingAgents(ctx, { released: true });
	})
	.hook("onComplete", async (ctx) => {
		if (!ctx.agentState.parentId) return null;
		const failed = ctx.agentState.inferenceError;
		if (failed !== undefined) {
			// onError has just reported it, unless a crash or a resume came in between: then the agent is no longer errored.
			if (ctx.agentState.status === "errored") return null;
			await reportToParent(ctx, ctx.agentState.parentId, describeFailure(failed.message, failed.failure));
			return null;
		}
		if (!ctx.pluginAgentConfig?.sendCompletionMessage) return null;
		if (ctx.agentState.historyRewritten) return null;

		await reportToParent(ctx, ctx.agentState.parentId, "Task completed.");
		return null;
	})
	.hook("onError", async (ctx) => {
		if (!ctx.agentState.parentId) return null;

		// A paused agent keeps the failed turn for its resume, so the advice for a closed one does not apply.
		const failure = ctx.agentState.status === "paused" ? undefined : ctx.inferenceFailure;
		await reportToParent(ctx, ctx.agentState.parentId, describeFailure(ctx.error, failure));
		return null;
	})
	.hook("onPause", async (ctx) => {
		// Notify the parent immediately when a child pauses (budget/limit exhaustion,
		// manual pause, …) so it can react: resume after addressing the cause,
		// reassign the work, or stop. Lives here (not in the agents plugin) because
		// the agents plugin is disabled on leaf agents that can't spawn — but those
		// are exactly the agents that pause and need to report upward. mailbox is
		// enabled on every agent, and self.send wakes the parent. Root agents
		// (no parent) have no one to notify.
		const parentId = ctx.agentState.parentId;
		if (!parentId || !ctx.sessionState.agents.has(parentId)) return null;
		// A restore's hold: the child never ran here, and telling the parent would wake it unattended.
		if (ctx.agentState.pauseResumesOnInput) return null;

		await reportToParent(ctx, parentId, describePause(ctx.agentId, ctx.reason));
		return null;
	})
	.systemPrompt((ctx) => {
		const role = getAgentRole(ctx.agentState, ctx.sessionState);
		switch (role) {
			case "child":
				return CHILD_REPORTING_SECTION;
			case "orchestrator":
				return ORCHESTRATOR_REPORTING_SECTION;
			case "communicator":
				return COMMUNICATOR_FLOW_SECTION;
			case "entry":
				return ENTRY_ROLE_SECTION;
		}
	})
	.tools((ctx) => {
		return [
			createTool({
				name: "send_message",
				description:
					'Send a message to another agent. Use to: "parent" to report back to your parent agent, or a specific agent ID for child agents. (async, in response will ONLY confirm sending)',
				input: z.object({
					to: z
						.string()
						.describe(
							'Target agent ID, or "parent" to send to your parent agent',
						),
					message: z.string().describe("Message content to send"),
				}),
				execute: async (input, context) => {
					let toAgentId = input.to as AgentId;

					// Resolve "parent" alias to actual parentId
					if (toAgentId === ("parent" as AgentId)) {
						const agentState = ctx.sessionState.agents.get(context.agentId);
						if (!agentState?.parentId) {
							return Err({
								message:
									'Cannot send message to "parent": this agent has no parent.',
								recoverable: false,
							} satisfies ToolError);
						}
						toAgentId = agentState.parentId;
					}

					const result = await ctx.self.send({
						fromAgentId: context.agentId,
						toAgentId,
						content: input.message,
					});

					if (!result.ok)
						return Err({ message: result.error.message, recoverable: false });

					return Ok(
						`Message sent to ${input.to} (message ID: ${result.value.messageId}).`,
					);
				},
			}),
		];
	})
	.build();
