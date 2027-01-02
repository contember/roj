# Changelog

## 0.5.9

- **Behaviour change: the user's next message or answer resumes an entry agent that a loop limit of `limitsGuardPlugin` paused**: `maxRepeatedToolCalls`, `maxRepeatedResponses` or `maxConsecutiveToolFailures`. Before, only `agents.resume` did. An agent that still loops is paused again at the same limit. As with `agents.resume`, the resume sets the counters to zero, except the spent cost and tokens. Budgets and the other limits, such as `maxTurns`, still wait for `agents.resume`, and so does every limit of a sub-agent, whose parent can use `resume_agent`. A message sent before the pause does not count, so one written during the last model call waits for the next. **Check your host:** a notice it sends on its own needs `keepHold: true`, otherwise it restarts a looping agent, and so does a retry with the same `deliveryId`.
- `agentStopped`, the `stop` of `agentStatus` and `stoppedAgents` of `sessions.get` have the new optional field `resumesOnInput`. On a pause it says whether the user's next message resumes the agent, so a client can ask for one only when it helps.
- An `afterInference` hook can return `resumeOnInput: true` with its `pause`, with the same effect for an entry agent.

## 0.5.8

- **Behaviour change: a guard that fails stops the action.** When a `beforeToolCall` hook throws or rejects, the tool does not run: it ends with an error and the agent goes on. When a `beforeMethod` hook does, the method is not called and the caller gets the new error `method_guard_failed` (503). Neither error names the cause, which is in the log. Before, the failure was only logged and the action ran. **Check your plugins:** a hook that guards nothing, such as one that only reports, now stops the tool or method too when it throws, so let it catch its own errors. A scheduler wake whose check fails is tried again every 30 seconds, on `@roj-ai/isolate-runtime` every 5 minutes, until the check works.
- **Behaviour change: an agent whose budget check fails is paused** before the model call, until `agents.resume`. Other `beforeInference` hooks that throw are still only logged. A `pause` from any `beforeInference` hook holds also when the store refuses to record the hook's answer; before, the model was called.
- **Behaviour change: `user-chat.sendMessage` and `answerQuestion` refuse what no agent would read.** An unknown `agentId` gets `agent_not_found`, and an answer to a question that was never asked gets `validation_error`. Before, both reported success.
- **Behaviour change: `agents.rewind` refuses an agent that is working and a `messageIndex` of a tool result.** Pause the agent first, and rewind to the message with the tool call. Before, the running step landed in the shortened history, or a call stayed without its result, which the provider rejects.
- **Behaviour change: a 404 and a 413 of the model provider are not retried.** They were taken for an outage and sent again for good. The agent now stops with `invalid_request`; after a 413 it leaves the attachments out, as after any other refused content.
- **Behaviour change: `promptTokens` of the Anthropic provider includes the cached tokens**, as with OpenRouter, so token limits and automatic compaction see the whole prompt. The cost counts one-hour cache writes at their price and knows the prices of each model version.
- **Behaviour change: old logs are dropped.** A session keeps the newest 200 LLM call files. On `@roj-ai/kompjutr-platform` one database keeps the logs of the 50 sessions written last, and at most five times `maxCallsPerSession` calls in all, besides those still running.
- `user-chat.getMessages` returns `revision`, which is higher in a newer list. The chat client uses it so that a slow read never replaces a newer list. With an older server it goes by the order of the requests.
- The chat client shows a message sent by the host or from another tab at once. The `userMessage` notification has the new optional field `deliveryId`, by which the sender knows its own message.
- The chat client empties the session state when another session opens, and `useChat` uses a changed `token`.
- `sessions.fork` copies the uploads, full messages, tool results, offloaded history and injected resources that the history names, and `resource_injected` names the directory of the fork. The cost of the copied calls stays with the original session, and so do the host blobs of its uploads: deleting an upload in the fork does not release them. A file that cannot be copied, or an injected resource that is no longer a regular file, is left out, and a fork whose files cannot be copied leaves no session behind.
- A `beforeInference` hook that returns `skip` ends the turn: its input goes to the history and is consumed. Before, the agent started the same turn again.
- A model provider or a middleware that throws counts as a failed call and is retried. Before, the agent stayed `inferring`.
- `replace_in_file` refuses a file that is not UTF-8 and an empty search value. Before, it damaged such a file. `read_file` with `offset` or `maxLines` reads a file over `maxReadSize` by parts.
- `@roj-ai/isolate-runtime` runs a wake that comes due while another one is delivered, and `wake` no longer waits for a facet that starts. Before, a long turn of one session held up all others.
- `@roj-ai/kompjutr-platform` and `@roj-ai/isolate-runtime` use `@kompjutr/do` 0.1.14 (before: 0.1.12); see its [release notes](https://github.com/contember/kompjutr/releases/tag/v0.1.14). `git add` with a pattern that matches only ignored files now fails, as in Git, and the first `git status` of each repository reads the whole checkout once. The shell runs `bash -c` and `sh -c`. Install the same version in the host.
- The documentation of both packages says what a link made by an agent can reach: any file of the same database. Give every customer their own.

## 0.5.7

- The `askUser` and `agentMessage` notifications carry the time of the stored event. Before, it could differ by a few milliseconds from the one in the chat history.
- `user-chat.getMessages` lists the new optional field `deliveryId` with a user's message that was sent with one (`UserChatMessage` in `@roj-ai/shared`). Everybody who reads the chat sees it, so use random IDs and put nothing private in them.
- When one of two equal messages sent at once does not reach the server, the chat client no longer counts both as sent. Before, `sendMessage` could return `true` for the lost one and its text was gone. The client tells them apart by `deliveryId`; with an older server it still compares the text.
- A very long message whose answer was lost leaves the message field once the chat shows it. Before, the client did not recognise the text the server had shortened.
- When the answers to two failed messages were lost and the text of one begins with that of the other, the message field is cleared of the whole text once the chat shows both. Before, the rest of the longer one could stay.

## 0.5.6

`@roj-ai/kompjutr-platform` and `@roj-ai/isolate-runtime` use `@kompjutr/do` 0.1.12 (before: 0.1.4). Hosts without a Kompjutr workspace are not affected.

- **The upgrade cannot be rolled back for a workspace with Git.** The first open migrates the Git tables of the database. After that `@kompjutr/do` 0.1.4 to 0.1.6 refuses to open the workspace. Files, repositories and sessions are kept.
- **Behaviour change: the agent's shell follows Bash around links, redirections, `rm`, `mv` and `cp`.** A path such as `link/../f` reaches the file Bash reaches; before, a command could read, overwrite or delete another one. `rm`, `mv` and `cp` go on after an operand they cannot take, `cp f link` writes into the file behind the link, `rm -rf link/` empties the directory behind the link and keeps the link, `cp -r a/. b` merges into `b`, and `sort f > f` empties `f`, as in Bash.
- `rm` refuses `.` and `..` and removes its other operands. A command whose output cannot be opened does not run.
- The shell knows `while`, `until`, `case`, functions, `$((…))` and more commands. A run still has 10,000 operations, but redirections and `git` cost more of them: a loop of `cat f >> log` ends after about 2,500 rounds.
- Hosts that implement Kompjutr's `Filesystem` themselves need its new method `directory` and the new options `inPlace` of `copyFiles`, `linksOnly` of `globPage` and `inode` of `writeFileStream`, which now returns the inode it wrote.

## 0.5.5

- `agentStatus` tells where the agent stands without the notifications before it. Its new field `stop` holds the failure or pause behind the status, or null. `thinking` with a stop means that the agent's own retry runs; `thinking` with null, that the agent works or has just recovered. A client can tell an older server by the missing field.
- A retry that fails again sends `agentStatus` with the status `error`. Before, nothing was sent, so a client that had missed the first failure showed the agent as working. `idle` and `agentStopped` are still sent once per outage. Plugins get the new hook `onRetryFailed`.
- A stop has `willRetry`: true when the agent goes on by itself, false when it waits for input, as after a request that fails behind a tool call. `inference_failed` events store it, and `agent_resumed` events mark the agent's own retry with `afterBackoff`.
- `sessions.get` returns `workingAgents`, the agents in the middle of a turn. `stoppedAgents` lists an agent also while its own retry runs, and no longer lists one that new input or a resume has started again.
- **Behaviour change: `sessions.reopen` runs a turn that the close cut off again**, as loading an open session does. Before, the agent hung as if it were working and answered no new message until the session was loaded again. An agent that failed before the close also tries again at once: one that waited for its next retry, and one whose request behind a tool call was refused, which can send another `agentStopped`. `holdInterruptedWork` does not apply to a reopen.

## 0.5.4

- **Security: ZIP archives that contain links are refused.** All earlier versions can let a crafted archive place a link in the workspace when it is injected as a resource. Everybody on an older version should upgrade.
- A ZIP whose entries carry Unix permissions but no file type, as Python's `zipfile.writestr` writes them, is accepted; a trailing slash in the name marks a directory. Before, it was refused as if it held a symlink. An entry whose mode is all zero is still refused.
- At most 20 pictures of one PDF are described, also when many are extracted at once. Before, every picture found in the same scan was described.
- The chat store clears the error of a failed send once a later message is accepted. Before, it stayed until the session was loaded again.
- A chosen rating and a custom answer to a single choice question are shown again when the questionnaire is mounted again. Before, they counted as answered but were not shown. `Rating` takes the current value through an optional prop.

## 0.5.3

- `oldestWaitingMs` is the time since the agent was scheduled when only plugin input waits, such as a user's chat message (`hasPendingInput`). Before, it stayed at 0, so an entry agent with a callback that decides by it alone never answered a plain chat message. Agents without a `debounceCallback` do not change.
- When the provider rejects a request for good, for example with a 401, and a plugin's `markConsumed` throws in the same turn, the agent is paused with both errors in the reason. The user's message, or the task of a sub-agent, stays queued: `agents.resume`, for the entry agent also the user's next message, sends it again. Before, it was lost. Input of other plugins that was consumed before the failure is not sent again. After a refused, filtered or empty answer the pause names that failure too, but the input is still not repeated.
- **Behaviour change: an agent is paused when a plugin's `status`, `tools` or `systemPrompt` function throws in its step**, as 0.5.2 does for `beforeDequeue` and `dequeue`: the error is logged and stands in the reason. `agents.resume` tries again, for the entry agent also the user's next message. Before, the agent hung as if it were working, or stopped without a sign.
- A session opens, and an agent is created, although a plugin's `tools` function throws: the agent is paused at its next step. An agent whose `hasPendingMessages` throws while its session loads with interrupted work held is held too. Before, both failed the load.

## 0.5.2

- `pendingAgents` of `SessionManager.getStats()` and `GET /status` also counts an agent whose tools have finished and whose next model call has not started. Before, a host that asked in that gap was told that nobody works. Paused, errored and closed agents are still not counted.
- An agent goes on when its `debounceCallback` throws: the error is logged and the agent takes its next step at once. Before, it stopped without a sign until its next input.
- **Behaviour change: an agent whose step fails in a plugin's `beforeDequeue` or `dequeue` function is paused**, with the plugin and the error in the reason, so clients and its parent see the stop. Its input and tool results are kept: `agents.resume` tries again, for the entry agent also the user's next message. Before, it stopped without a sign until any new input, such as a message of another agent or a `schedule()` call; these do not lift the pause. Input whose `markConsumed` failed is delivered again after the resume.
- `oldestWaitingMs` of a `debounceCallback` is the age of the oldest tool result when no message waits. Before, it stayed at about 0, so a callback that decides by it alone waited without end after a tool call.

## 0.5.1

- **Behaviour change: `user-chat.sendMessage` and `user-chat.answerQuestion` return `session_closed` (409) for a closed session**, instead of storing input no agent reads. A retry with the `deliveryId` of a message accepted before the close still returns its message ID, and a repeat of an answer that landed is confirmed. After `sessions.reopen` both work again.
- An agent paused while a model call runs stays paused when the call fails, and a resume runs the turn again. Before, it became `errored` and went on by itself.
- A sub-agent that was only rewound no longer reports "Task completed." to its parent.
- `ClientConnection` accepts a function as `url` and calls it for every attempt. The connection store calls the builder given to `configureConnectionUrl` before each reconnect, so a reconnect uses the current token. Before, the builder was called once per connection.
- **Behaviour change: `useChat({ services })` and `usePreviewUrl` ask for a missing service at most five times**, over two minutes, and not without end when it keeps failing. A service that ran for a minute, or that the user comes back to later, gets new attempts. A service URL asked for before the service stopped is dropped.
- The debug pages Dashboard, Logs and Services show why a session cannot be read, instead of staying empty or loading.
- **Behaviour change: the session cost, session stats and budgets include every paid model call**: attempts whose answer was dropped, descriptions of uploaded images, and the provider's price for OpenRouter calls made with an own key. Reported costs go up, and `maxCost` or `maxSessionCost` can trigger earlier. Sessions stored earlier keep their numbers. `PreprocessorContext.recordInference` lets a custom preprocessor count its model calls.
- **Behaviour change: `user-chat.answerQuestion` returns `user_chat_answer_conflict` (409) for a different answer to a question that was already answered**, instead of confirming it and keeping the first. A repeat of the same answer still succeeds. The chat components show which answer the agent has; `QuestionSubmitStatus` has a new value, `conflict`.
- **Behaviour change: the standalone server refuses requests and WebSockets from a web origin that is neither local nor configured** with 403. If you open your app from anything except `localhost`, `127.0.0.1` or `[::1]`, for example by a LAN address, list its origin in `ALLOWED_ORIGINS`, or in `allowedOrigins` when you call `startStandaloneServer`.
- A stored session opens although its preset no longer defines one of its agents. That agent is shown as paused with the reason, its parent is told when it may be waiting for the agent, and the agent goes on once a preset defines it again.
- A pause made during a `beforeInference` hook, or before a retry that an `afterInference` hook asks for, holds. `agents.pause` runs the `onPause` hooks, so the parent of the agent is told about it. Method handlers of plugins have `ctx.pauseAgent(agentId, message)`.
- In a sandboxed session the system prompt names injected resources by the path the file tools take.
- The timestamp of a stored user message equals the one in its `userMessage` notification.
- The chat keeps what the user sends and what the agent sends while the session reloads, with the drafts of open questions, and shows each message once. Agent messages in the store carry the server's message ID.
- Loading a session ends with an error after 60 seconds without an answer, and `useChat` tries it again up to three times. `loadSession` and `api.call` take an optional `{ signal }` that cancels them.
- `useChat` shows messages and questions that came while the connection was down as soon as it reconnects. Before, they appeared only after a page reload.
- The chat client sends a `deliveryId` with each message. A message whose response got lost reaches the agent once: the same text sent again is recognised until the conversation goes on, and the text leaves the message field when the chat shows that the server has it.
- `sendMessage` of `useChat` and of the session store returns whether the server confirmed the message (`Promise<boolean>`). `MessageInput` keeps the text of a message that was not sent, and the store keeps the text of the field for each session (`draftMessages`). A host that changes the user without a page reload has to reset `draftMessages`.
- All files attached to a question go to the session where they were attached.
- A multi-choice question saves every change, so the panel sends what it shows, and a question reopened with "Back to answer" no longer counts as answered. `MultiChoice` takes `value` and `onChange`.

## 0.5.0

- **Breaking for sandboxed presets: services, post-inject commands (including those of a resource manifest) and git status polling run in bwrap**, like the shell tool. Presets without `sandboxed` run them unconfined.
  - They keep real host paths. The host's home, its data path, `/tmp`, `/run` and processes are out of reach. Writable are the session, the workspace, writable binds, and a home and `/tmp` of their own that end with the command.
  - They share the shell plugin's `extraBinds` and `writablePaths`, else the top-level `extraBinds`. **Bind** a toolchain, package cache, config file or socket under one of those directories, and the main repository of a git worktree.
  - A resource's `targetDir` has to be in the session, the workspace or a writable bind.
  - A service whose sandbox cannot start, for example because a bind is missing, fails to start instead of looking ready. A service ends with its main command: helpers left in the background are killed.
- **Breaking for sandboxed presets: the directories of sessions follow a layout that the configuration decides.** Nothing that a sandbox mounts may lie inside a directory that commands can write to.
  - **A host that names a workspace when it creates a session sets `workspacesDir`**, the directory that holds these workspaces directly, in `roj.config.ts` or in the settings passed to `bootstrap`. Without it such a session is refused. A preset's own `workspaceDir` needs nothing, as long as `{sessionId}` is its last part; the standalone server always uses the directory of its worktrees.
  - The data path's `sessions`, workspaces and writable binds must not contain one another, no bind may lie inside one of them, and none, not even a read-only one, may contain the sessions. Otherwise the host does not start, and the error names both paths.
  - A session whose directories are reached through a link is not opened. Configure real paths, and use `destPath` to keep another name inside the sandbox. Closed sessions stay readable.
- **Behaviour change: when a preset's `plugins` list the same plugin twice, the last entry counts**, for the session and for the binds of its sandbox. Before, that was so only for plugins the host registers (all built-in ones except those a preset has to add itself); for the others, such as `shell` and custom plugins, the first one counted. Check presets that combine lists of plugins. The `plugins` of an agent are not affected: there the first entry counts, as before.
- The shell tool's sandbox no longer shows the host's data path, or its home outside `/home` and `/root`.
- A sandboxed session's `environment` carries its `sandbox`, and `ShellExecutor` refuses a sandboxed command without it, or with a bind that the preset's configuration does not have. Pass on the `environment` of a plugin context; a test can build one with `createSandboxedEnvironment` from `@roj-ai/sdk/testing`.
- When the mounts of a shell command's sandbox are refused, the reason, such as a bind that is not in the configuration, is in the host's log and the session log; the agent still gets a general message. `ShellExecutor` takes an optional `logger` for it.
- `ServiceExecutor` requires the session's `environment`, and `Platform.createServiceExecutor` receives it as a third argument.
- `ShellMask` of the kind `file` has a `source`: an empty file on the host that a custom `ShellRunner` can mount over the path.
- **Breaking, for every preset: post-inject commands start with the same explicit environment as services**, not with all variables of the host. A rule or hook that needs another host variable passes it in `env`. Git status polling inherits those basics too, and outside a sandbox also `XDG_CONFIG_HOME` and `GIT_*`.
- The agent logs a `SANDBOX IS OFF` warning at start for a preset whose shell plugin sets `sandbox: { enabled: true }` without `sandboxed: true` on the preset or the config. That option only tunes the sandbox of a sandboxed session.
- A turn the model does not answer now ends in a failure the client can show, and the user can send again. Before, an answer that stayed empty ended the turn as if the agent had nothing to say, and a refusal or a content filter stop counted as a normal answer. The agent becomes `errored`; the `agentStopped` notification and `stoppedAgents` in `sessions.get` carry the reason in `inferenceFailure.errorType`: `empty_response`, `refusal` or `content_filter`. A parent agent gets the error as a message.
  - An empty answer is requested three times in total, as before, now also when the model ran out of output tokens. The unanswered turn stays in the conversation, so the next message can refer to it.
  - A refusal or a filtered answer is not retried, and text it cut off is dropped. The message that was refused does not stay in the conversation, an attachment sent with it is left out, and tool results of that turn are replaced by a note.
  - An empty answer still ends the turn normally when all the agent did just before was to write to someone, ask the user, or start or resume a sub-agent or a worker.
  - A provider returns a refusal and a filtered answer as an `LLMError`, with the usage in the new optional `metrics`. Code that lists all values of `LLMErrorType` has to add the three new ones.
  - An OpenRouter answer that ends with `finish_reason: "error"` and no content is a retryable `server_error`.
- A provider outage that follows another kind of failure is reported. Before, `agentStopped` was not sent and `stoppedAgents` kept the older failure.
- An agent with `sendCompletionMessage` no longer tells its parent "Task completed." after a turn that failed, also when it was resumed or the session restarted in between; the parent gets the error instead.
- A sub-agent whose last turn ended in one of the three new failures cannot be resumed, as nothing is left to run: `agents.resume`, `resume_agent` and `Session.resumeAgent` return an error that says to send it a message. The error the parent gets says the same.
- The LLM call log keeps the token usage and cost of a refused or filtered answer.
- A failed write to the LLM call log no longer fails the model call. Before, the agent stayed in `inferring` and the answer was lost. Now the turn goes on, its cost is recorded, and the host logs one error per session until it restarts. The log misses the calls it could not write, or shows them as running.
- **Hosts of worker mode:** the agent sends its token in the `Authorization: Bearer` header of its WebSocket connection, no longer in the `token` query parameter, so the token stays out of URLs. A host has to read the header before it runs agents of this version, and the parameter as long as it runs older ones.
- In worker mode a host can check that a WebSocket connection comes from its agent. The agent sends a one-time id with each connection, in the `X-Roj-Connection-Id` header. Before the host accepts the connection, it asks `POST /connections/confirm` with `{ connectionId }` on the agent's HTTP server, with the agent's token.
  - `{ confirmed: true }` means the agent is opening that connection now. It comes at most once per id, so do not ask again when an answer was lost: refuse, and the agent connects again with a new id.
  - Set a time limit for the question. The agent gives up a connection that is not accepted in 30 seconds (`WS_HANDSHAKE_TIMEOUT_MS`, until now without effect and 10 seconds) and opens another.
  - An older agent answers 404 with `error.type` `not_found`. Check the body too: a proxy in front of the agent can answer 404 itself.
- The agent logs a warning each time its connection to the host fails or is refused and it tries again.
- A `wss:` `WORKER_URL` is connected over TLS. It used to be turned into plain `ws:`.
- `ClientConnection` takes `handshakeTimeoutMs`, and `createBunWebSocketFactory(getHeaders)` in `@roj-ai/transport/bun` creates a WebSocket client factory that sends HTTP headers with each connection.

## 0.4.26 and earlier

- On Linux the host's own reads and writes in session and workspace directories stay in those directories, also when an agent command changes a path to a link meanwhile. This covers the history offload, the LLM call log, `session.log`, the event log, the file store, injected resources, uploads, session forks, snapshots, directory listings and skills. This holds while neither directory contains the other, so keep the data path and the workspaces apart. In files only the host writes, a link is refused even when it stays in the session.
  - `FileSystem` has a new optional method `confine(roots, options)`, used through `confineFs(fs, roots, options)`; `createBunFileSystem()` provides it. A wrapper that overrides other methods of such a file system must override or drop `confine` too (`{ ...fs, confine: undefined, writeFile }`), or the SDK skips the overrides.
  - A resource whose `targetDir` leads through a link out of the session and workspace directories is refused, and the `fs` a `postInject` hook gets is limited to those directories and `targetDir`. A hook that touches other paths uses `node:fs`.
  - A skill in a session or workspace directory is not read through a link that leads out of both, and a skills source there that cannot be read is skipped. Name such a source by its own path or with `{{workspaceDir}}` / `{{sessionDir}}`, not by a link elsewhere that leads into it.
  - `FileSystem.writeFile` and `mkdir` take an optional `mode`, and `FileStore.write` too. A custom file system may ignore it.
  - ZIP, PDF and document tools work on a copy in the platform's `tmpDir`; only their results are written to the session. `ZipPreprocessor`, `PdfPreprocessor` and `MarkitdownPreprocessor` take a new required `tmpDir`, and `createPreprocessors` gets it in its argument. `tmpDir` needs room for an upload or resource and its unpacked content.
- Sandboxed shell commands run with less of the host in reach:
  - They start without capabilities, also when the host runs as root. Such a command can no longer change file owners or read files of other users.
  - `/run` is empty except for the files name resolution needs (and NixOS programs), so sockets there, such as Docker's, are gone. A preset that needs one binds it through `extraBinds`.
  - The session's `.events` directory and `session.log` look empty and cannot be changed. The file tools and `ctx.files` refuse both, and listings leave them out. The directory that holds the sessions looks empty under its host path. No bind, writable or read-only, may contain it.
  - `PATH`, `LD_*` and similar variables from the shell config's `env` apply to the command only; `bwrap` itself is found through the host's `PATH`.
  - A custom `ShellRunner` with `paths` confinement gets two new options: `hidden`, directories to present empty before the grants, and `masks`, to apply after them. `ConfineOptions` has a new `reserved` list.
- The jj snapshotter does not add the session's `.events` and `session.log` to its snapshots, and needs a `jj` with the `--config` option. It keeps its repository in `.jj` only, not in a `.git` beside it, and no longer writes a `.jjignore`, which jj does not read.
- Do not log credentials.
- A service starts with an explicit environment: a short list of basics from the host (`PATH`, `HOME`, `USER`, `SHELL`, `TERM`, `LANG`, `LC_ALL`, `TZ`, `TMPDIR`), what its config declares in `env`, and its `PORT`. A service that read any other host variable has to declare it: `env: { NAME: process.env.NAME! }`.
- `JsImageResizer` and `JsImageResizerOptions` are exported from the new subpath `@roj-ai/sdk/image-resizer`; the export from `@roj-ai/sdk/platform` stays, deprecated, and still carries the codecs. A bundle that imports only the root entry (e.g. `ModelId`, `sessionOverridesPatchSchema`) no longer carries the PNG and JPEG codecs (`pako`, `fast-png`, `jpeg-js`): about 70 KB minified, 25 KB gzip.
- `createBunPlatform()` now provides the image resizer: the vips binaries, with the JS resizer where they are missing. It is bound to the platform's `fs` and `process`: a host that replaces them rebuilds `imageResizer` too. `createNodePlatform()` from `@roj-ai/sdk/testing` gets the same chain.
- `bootstrap()` on a platform without `imageResizer` resizes with vips only; where vips cannot run, the model gets an "image unavailable" note in place of an oversized image. Such a host passes `new JsImageResizer(...)` from `@roj-ai/sdk/image-resizer` as `imageResizer`.
