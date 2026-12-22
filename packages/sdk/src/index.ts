/**
 * Roj Agent Server
 *
 * WebSocket bridge server connecting agent framework with worker/SPA
 */

// Config
export { loadConfig, validateConfig } from './config.js'
export type { Config } from './config.js'

// Bootstrap
export { bootstrap, createSystemFromServices, fullPlugins, isolatePlugins } from './bootstrap.js'
export type {
	BootstrapOptions,
	BootstrapUploadOptions,
	BuiltinMethodSchemas,
	IsolateMethodSchemas,
	PluginProfile,
	Services,
	UploadPreprocessorDeps,
} from './bootstrap.js'

// Scheduler wake keys — a host delivering its own wakes mints and reads them
export { agentWakeKey, parseAgentWakeKey, pluginWakeKey, parsePluginWakeKey } from './core/wake-key.js'
export type { AgentWake, AgentWakeKind, PluginWake } from './core/wake-key.js'

// System
export { createSystem } from './core/system.js'
export type { CreateSystemOptions, System } from './core/system.js'

// Lib exports
export { BaseEventStore, EventAppendError, EventStoreError, FileEventStore, MemoryEventStore, SessionNotFoundError } from '~/core/events/index.js'
export type { EventStore, LoadRangeOptions, LoadRangeResult } from '~/core/events/index.js'
export { MockLLMProvider, OpenRouterProvider, RequestMatchers } from '~/core/llm/index.js'
export type { MockInferenceHandler, OpenRouterConfig } from '~/core/llm/index.js'
export { ConsoleLogger, JsonLogger } from '~/lib/logger/index.js'
export type { ConsoleLoggerConfig } from '~/lib/logger/index.js'
export type { LogLevel, Logger } from '~/lib/logger/logger.js'

// User config
export { defineConfig, parseExtraBinds, parseUploadSettings, parseWorkspacesDir } from './user-config.js'
export type { LocalResource, RojConfig, SessionDefaults, UploadSettings } from './user-config.js'

// Transport adapters
export { ClientAdapter, createAgentTransport, ServerAdapter } from './transport/adapter/index.js'
export type { AgentTransportConfig, IAgentTransport, PluginNotification } from './transport/adapter/index.js'

// Runtime
export { Agent } from '~/core/agents/agent.js'
export type { AgentConfig } from '~/core/agents/agent.js'
export type { DebounceCallback, DebounceContext, DebounceDecision } from '~/core/agents/debounce.js'
export { SessionManager } from '~/core/sessions/session-manager.js'
export type { InterruptedWorkHold, SessionManagerOptions } from '~/core/sessions/session-manager.js'
export { SessionRuntimeDetachedError, SessionStore } from '~/core/sessions/session-store.js'
export { Session } from '~/core/sessions/session.js'
export type { UserOutputCallback } from '~/core/sessions/session.js'

// Preset builder (for defining agent presets)
export { createOrchestrator, createPreset, defineAgent, validatePreset } from '~/core/preset/index.js'
export type { Preset } from '~/core/preset/index.js'

// Domain types (re-exported for external consumers, replacing @roj-ai/shared root exports)
export { AgentId } from '~/core/agents/schema.js'
export type { AgentStatus as DomainAgentStatus, ProtocolAgentStatus, ProtocolAgentStatus as AgentStatus } from '~/core/agents/schema.js'
// Event factories behind BuiltinEvent — a third-party plugin declares these in
// .events([...]) to react to built-in events without reaching into src/.
export { agentEvents, agentStopSchema } from '~/core/agents/state.js'
export type { AgentPauseReason, AgentState, AgentStop, LLMMessage, PreambleLLMMessage } from '~/core/agents/state.js'
export { contextEvents } from '~/core/context/state.js'
export type { DomainEvent } from '~/core/events/types.js'
export type { EventsFactory, EventsMap, FactoryEventType } from '~/core/events/types.js'
// A plugin's own events: what its `.state()` reduces, so the state is rebuilt from the log after a resume.
export { createEventsFactory, isDomainEvent } from '~/core/events/types.js'
export type { CacheTtl, CacheTtlConfig } from '~/core/llm/cache-breakpoints.js'
export type { ChatMessageContentItem, ChatMessageContentItemDocument, LLMCallLogEntry, LLMCallMessage, ToolResultContent } from '~/core/llm/llm-log-types.js'
export { contentToString } from '~/core/llm/llm-log-types.js'
export { applyMiddleware, useProvider, withAnthropic, withMaxTokens, withOpenRouter, withTemperature } from '~/core/llm/middleware.js'
export type { InferenceNext, LLMMiddleware } from '~/core/llm/middleware.js'
export type { OpenRouterProviderRouting, OpenRouterReasoningOptions, OpenRouterRequestOptions } from '~/core/llm/provider.js'
export { ModelId } from '~/core/llm/schema.js'
export type { InferenceFailure, LLMCallId } from '~/core/llm/schema.js'
export { llmEvents } from '~/core/llm/state.js'
export type { InferenceCompletedEvent, InferenceFailedEvent, InferenceStartedEvent } from '~/core/llm/state.js'
export { estimateTokens } from '~/core/llm/tokens.js'
export { applyEvent } from '~/core/sessions/apply-event.js'
export { selectPluginState } from '~/core/sessions/reducer.js'
export { domainEventSchema, isValidSessionId, parseSessionId, SessionId } from '~/core/sessions/schema.js'
export type { RuntimeLeaseRelease, SessionRuntimeActivity, SessionRuntimeActivitySnapshot } from '~/core/sessions/runtime-activity.js'
export { SessionRuntimeUnavailableError } from '~/core/sessions/runtime-activity.js'
export type { SessionRuntimeState } from '~/core/sessions/runtime-activity.js'
export type { ParkOptions, SessionActivation } from '~/core/sessions/session-manager.js'
export { SessionParkTimeoutError } from '~/core/sessions/session-manager.js'
export { ClosedSessionAppendError, EventAppendOutcomeUnknownError, EventLogCorruptionError, FileEventStoreCapabilityError, SessionOwnershipLostError } from '~/core/events/event-store.js'
export type { SessionMetadata } from '~/core/sessions/schema.js'
// Exported so a consumer can validate a callManagerMethod('sessions.list')
// result — that call is typed Result<unknown>, so the plugin's output schema
// does not reach the caller.
export { sessionMetadataSchema } from '~/core/sessions/schema.js'
export type { AgentOverrides, SessionOverrides, SessionOverridesPatch } from '~/core/sessions/state.js'
export {
	agentOverridesSchema,
	createSessionState,
	reconstructSessionState,
	resolveAgentOverrides,
	sessionEvents,
	sessionOverridesPatchSchema,
} from '~/core/sessions/state.js'
export type { SessionState } from '~/core/sessions/state.js'
export { ToolCallId } from '~/core/tools/schema.js'
export { toolEvents } from '~/core/tools/state.js'
export type { ToolStartedEvent } from '~/core/tools/state.js'
export { getAgentMailbox, getAgentUnconsumedMailbox, selectMailboxState } from '~/plugins/mailbox/query.js'
export type { MailboxPluginState } from '~/plugins/mailbox/query.js'
export { mailboxEvents } from '~/plugins/mailbox/state.js'
export { MessageId } from '~/plugins/mailbox/schema.js'
export type { MailboxMessage } from '~/plugins/mailbox/schema.js'
export type { ServiceStatus, ServiceStoppedBy, ServiceStopSource } from '~/plugins/services/schema.js'
export { ChatMessageId } from '~/plugins/user-chat/schema.js'
export { isValidUploadId, parseUploadId, UploadId } from '~/plugins/uploads/schema.js'
export type { AskUserInputType, AskUserInputTypeSchema, AskUserOption } from '~/plugins/user-chat/schema.js'
export type { BuiltinEvent } from './builtin-events.js'

// Chat message types (re-exported for external consumers)
export type { AgentChatMessage, AskUserChatMessage, ChatMessage, UserChatMessage } from '~/plugins/user-chat/index.js'

// Plugins
export { agentStatusPlugin, agentStoppedNotificationSchema } from '~/plugins/agent-status/plugin.js'
export type { AgentStoppedNotification } from '~/plugins/agent-status/plugin.js'
export { agentsPlugin } from '~/plugins/agents/plugin.js'
export type { AgentsPluginConfig } from '~/plugins/agents/plugin.js'
export { contextCompactPlugin } from '~/plugins/context-compact/plugin.js'
export type { ContextCompactPluginConfig } from '~/plugins/context-compact/plugin.js'
export { limitsGuardPlugin, selectAgentCounters, sumSessionSpend } from '~/plugins/limits-guard/plugin.js'
export type { AgentCounters, BudgetExceededEvent, LimitsAgentConfig } from '~/plugins/limits-guard/plugin.js'
export type { AgentLimits, LimitsSessionConfig } from '~/plugins/limits-guard/config.js'
export { mailboxPlugin } from '~/plugins/mailbox/plugin.js'
export type { MailboxAgentConfig, MailboxPresetConfig } from '~/plugins/mailbox/plugin.js'
export { resultEvictionPlugin } from '~/plugins/result-eviction/plugin.js'
export type { EvictionAgentConfig, EvictionConfig } from '~/plugins/result-eviction/plugin.js'
export { servicePlugin } from '~/plugins/services/plugin.js'
export type { ServiceAgentConfig, ServiceStatusChangedEvent } from '~/plugins/services/plugin.js'
export { selectSessionStats, sessionStatsPlugin } from '~/plugins/session-stats/plugin.js'
export type { AgentStats, ProviderStats, SessionStatsState } from '~/plugins/session-stats/plugin.js'
export { sessionStatePlugin } from '~/plugins/session-state/plugin.js'
export type { SessionStatePluginConfig } from '~/plugins/session-state/plugin.js'
export { presetsPlugin, sessionLifecyclePlugin } from '~/plugins/session-lifecycle/plugin.js'
export { selectAgentSkills, skillsPlugin } from '~/plugins/skills/plugin.js'
export type { SkillsAgentConfig, SkillsPluginConfig } from '~/plugins/skills/plugin.js'
export type { SkillLoadedEvent } from '~/plugins/skills/plugin.js'
export type { LoadedSkill } from '~/plugins/skills/schema.js'
export { todoPlugin } from '~/plugins/todo/plugin.js'
export type { TodoAgentConfig, TodoPresetConfig } from '~/plugins/todo/plugin.js'
export { resourcesPlugin } from '~/plugins/resources/plugin.js'
export type { ResourcesPluginConfig, ResourcesTargetDir, ResourcesTargetDirArgs } from '~/plugins/resources/plugin.js'
export { postInjectRules } from '~/plugins/resources/post-inject.js'
export type {
	PostInjectContext,
	PostInjectExecOptions,
	PostInjectHook,
	PostInjectRule,
} from '~/plugins/resources/post-inject.js'
export { RESOURCE_MANIFEST_FILENAME, ResourceManifestSchema } from '~/plugins/resources/manifest.js'
export type { ResourceManifest } from '~/plugins/resources/manifest.js'
export { uploadsPlugin } from '~/plugins/uploads/plugin.js'
export type { UploadsPluginConfig } from '~/plugins/uploads/plugin.js'
export { PreprocessorRegistry } from '~/plugins/uploads/preprocessor.js'
export type {
	Preprocessor,
	PreprocessorContext,
	PreprocessorResult,
	UploadArtifact,
	UploadCapabilities,
} from '~/plugins/uploads/preprocessor.js'
export {
	ImageClassifierPreprocessor,
	MarkitdownPreprocessor,
	PdfPreprocessor,
	ZipPreprocessor,
} from '~/plugins/uploads/preprocessors/index.js'
export type {
	ImageClassifierConfig,
	MarkitdownPreprocessorConfig,
	PdfPreprocessorConfig,
	ZipPreprocessorConfig,
} from '~/plugins/uploads/preprocessors/index.js'
export type { UploadMetadata, UploadSourceRef } from '~/plugins/uploads/schema.js'
export { fileUploadSource } from '~/plugins/uploads/source.js'
export type { UploadBlobContext, UploadBlobStore, UploadSource } from '~/plugins/uploads/source.js'
export type { ArchiveLimitOverrides, ArchiveLimits } from '~/lib/archive/index.js'
export { userChatEvents, userChatPlugin } from '~/plugins/user-chat/plugin.js'
export type { UserChatAgentConfig, UserChatPresetConfig, UserCommunicationMode } from '~/plugins/user-chat/plugin.js'

// Workers plugin
export { workerPlugin } from '~/plugins/workers/index.js'
export type { WorkerAgentConfig, WorkerPresetConfig } from '~/plugins/workers/index.js'
export type { WorkerDefinition } from '~/plugins/workers/index.js'
export { createWorkerDefinition } from '~/plugins/workers/index.js'
export type { WorkerContext } from '~/plugins/workers/index.js'
export type { WorkerError, WorkerResult } from '~/plugins/workers/index.js'

// Plugin builder
export { DEFAULT_PLUGIN_ORDER, definePlugin } from '~/core/plugins/plugin-builder.js'
export type { CallerContext, CallerSource, ConfiguredPlugin, PluginDefinition, SessionCloseReason } from '~/core/plugins/plugin-builder.js'

// Zod (re-export for presets that need schemas)
export { default as z } from 'zod/v4'

// Result utilities
export { Err, Ok } from '~/lib/utils/result.js'
export type { Result } from '~/lib/utils/result.js'

// File store
export type { FileEntry, FileStore, WriteOptions } from '~/core/file-store/types.js'

// Service config
export { PortPool } from '~/plugins/services/port-pool.js'
export type {
	ServiceAvailabilityArgs,
	ServiceCommandArgs,
	ServiceConfig,
	ServiceCwdArgs,
	ServiceStartArgs,
} from '~/plugins/services/schema.js'

// Session environment
export type { SessionEnvironment } from '~/core/sessions/session-environment.js'

// Platform adapters (host-environment abstractions — filesystem, process)
// Interfaces only; concrete impls (createBunPlatform) live in @roj-ai/sdk/bun-platform.
export type {
	ChildProcess,
	Dirent,
	ExecFileOptions,
	ExecFileResult,
	FileHandle,
	FileSystem,
	ImageResizeOptions,
	ImageResizer,
	ImageResizeResult,
	Platform,
	ProcessRunner,
	SpawnOptions,
	Stats,
} from '~/platform/index.js'
export { gitStatusPlugin } from './plugins/git-status/index.js'
export type { GitStatusPluginConfig } from './plugins/git-status/index.js'
