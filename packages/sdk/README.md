# @roj-ai/sdk

Roj provides event-sourced agent sessions, plugins, and runtime adapters.
This guide describes the SDK boundary for a portable host that moves sessions
between processes. It does not provide a distributed ownership service.

## SDK and host responsibilities

| Capability | SDK | Host |
| --- | --- | --- |
| Resident lifecycle | Activation handles, graceful park, local revoke | Decide when ownership starts and ends |
| Single writer | Serializes writes within one event-store instance | Prevent overlapping writers across instances/processes |
| Ownership fencing | Rejects new work on an unavailable local runtime | Fence stale owners at every shared effect boundary |
| Scheduled work | Arms/cancels wakes and dispatches wake keys | Persist wakes, route to the owner, acknowledge/retry delivery |
| Message retries | Persists optional delivery receipts | Keep a stable delivery ID and original request |
| Recovery | Validates event history and rebuilds session state | Supply storage, backups, credentials, and compatible deployments |

An activation is not a distributed lease or fencing token. Acquire external
ownership **before** activating or accessing a session. The manager can implicitly
activate a session on first access; that convenience does not establish ownership.
Fence event writes, scheduler `wake`/`cancel`, shared file operations, and other
external effects. Local revoke cannot recall an operation already issued to an
external service. Plugins using resources outside SDK guards need host-level
protection too. There is no exactly-once guarantee for external effects.

## Activation and handoff

`SessionManager` exposes:

- `activateSession(sessionId): Result<SessionActivation, DomainError>` — synchronous;
  admits a local tenure, without loading or proving that the session exists.
- `parkSession(handle): Promise<void>` — stops new admission and drains admitted
  work, event writes, tracked resources, cleanup hooks, and scheduler operations.
- `revokeSession(handle): void` — immediately fences local admission and runtime
  scopes, detaches the runtime, and starts best-effort local cleanup.

Keep the exact `SessionActivation` object returned by this manager. It contains a
readonly `sessionId`, but identity is checked: a copied, reconstructed, or foreign
manager's object is invalid. Repeated activation during the same active tenure
returns the same handle. After release, explicit activation returns a new handle.
Calls with an authentic stale handle do not park or revoke its replacement.

Park does not close the persisted session. It first runs `onSessionPark` hooks
to quiesce background work, then drains admitted operations and runs `onSessionClose` hooks with
reason `parked`; later activation reloads persisted state. Keep external ownership
until park resolves successfully, then release it. A failed or hung park is not a
successful handoff. Revocation rejects a pending park without waiting for hung
work, and uses close reason `revoked`; it is not a drain acknowledgement.
Same-manager reactivation can remain refused while old loads or tracked resource
work are unsafe. External fencing is still required before another process takes over.

**Migration: closed runtime handles are no longer reusable.** After ordinary
domain `close()`, the old disposed `Session` cannot be reopened or reused; it does
not forward calls to a replacement. Call `await manager.getSession(sessionId)`,
check its `Result`, then call `reopen()` on the returned fresh closed runtime and
check that result too. The current still-active tenure can do this without a new
activation. After explicit park/revoke, acquire external ownership and explicitly
activate first. This is an intentional compatibility change for retained handles.

Operation-scoped context mutation helpers expire when their operation ends. Do
not retain a ready-hook `reserveSequence` callback beyond the hook; use a fresh
method context or an explicitly tracked background lifetime instead.

The following helper assumes the host already holds ownership and has a manager:

```typescript
import type { SessionManager, SessionId } from '@roj-ai/sdk'

// `deliveryId`: a random one per message, such as a UUID. A retry repeats it.
async function acceptAndPark(manager: SessionManager, sessionId: SessionId, deliveryId: string) {
  const activation = manager.activateSession(sessionId)
  if (!activation.ok) throw new Error(activation.error.message)

  const loaded = await manager.getSession(sessionId)
  if (!loaded.ok) throw new Error(loaded.error.message)

  const accepted = await loaded.value.callPluginMethod('user-chat.sendMessage', {
    deliveryId,
    content: 'Hello',
  })
  if (!accepted.ok) throw new Error(accepted.error.message)

  await manager.parkSession(activation.value)
  return accepted.value
}
```

Use a preset with `user-chat`. Release external ownership only after this helper
resolves; on failure, follow the host's fencing/recovery path instead. Parking may
wait for admitted inference. The SDK does not promise continued inference after
loss of the provider inference TCP connection or exactly-once inference. This does
not refer to a browser WebSocket disconnect, which does not itself imply an SDK inference abort.

## Durable wakes

`Scheduler` has `wake(key, delayMs): Promise<void>` (replaces that key's pending
wake) and `cancel(key): Promise<void>`. A durable adapter must resolve these only
after the corresponding durable operation is accepted. A plain `Scheduler` host
delivers due keys through `await manager.dispatchWake(key)` under current ownership.
`LiveScheduler` additionally registers `onWake(handler)`; the built-in timer
scheduler is process-local, not durable, and does not provide durable retries.

The durable host owns acknowledgement and retry. Do not acknowledge a wake when
dispatch throws, including `SessionRuntimeUnavailableError` on activation refusal;
retry against the correct owner after it can admit work. Never treat a refused
wake as completed merely because its process received it. Successful dispatch may
also mean an obsolete target or unrecognized key was ignored, not inference ran.
Graceful park waits for tracked scheduler operations and rejects on their failure.
Fence stale scheduler calls so an old owner cannot cancel or replace a new wake.

## Holding interrupted work

A session loads by default with its interrupted work resumed: a pending start, tool calls, an
unanswered inference, a retry after an error. A host that must not run such work unattended holds
it instead, with `createSystemFromServices(services, { holdInterruptedWork })`:

- `restored: true` holds every session at its first load by this manager, for logs copied from
  somewhere else. Set at construction, so a request that loads a session before
  `loadAllSessions({ resume: false })` reaches it is held too.
- `idleForMs` holds a session whose last event is at least that old when it loads, on whatever
  path loads it: a request, a wake, `loadAllSessions`.

A held load pauses each agent with work durably and parks running workers; services configured
with `autoStart` stay down, recorded as `stoppedBy: 'hold'`. All three hold across later loads,
an eviction included. A user message or answer releases the hold: the agents resume, the workers
relaunch and the services start. An explicit `agents.resume` resumes that agent alone; held
workers and services wait for the user's message, or for `services.start`. The idle clock skips the
recovery event a failed held load leaves behind, and a retry under the same activation holds the
work too.

## Retryable user-chat acceptance

`user-chat.sendMessage` accepts `{ content, agentId?, deliveryId?, keepHold?, schedule? }` and returns
`{ messageId }` in a successful `Result`. `deliveryId` is an optional nonempty
opaque string of at most 256 characters, scoped to the session. Without it, calls do not deduplicate.

`user-chat.getMessages` lists the `deliveryId` with the user's message, so everybody who reads the chat
sees it. It gives no access: with the same input it returns the message it already has, with another input
it conflicts. Use a random value, such as a UUID, and put nothing private in it. Whoever may send to the
session could use a guessable ID first, and your message would conflict. A fork of the session keeps the
IDs of the messages it copies, so its readers see them too.

`keepHold: true` is for notices the host sends on its own. In a session loaded by
`loadAllSessions({ resume: false })` or under the manager's `holdInterruptedWork` option,
such a message does not release the hold: a held
agent reads it once the hold is released, and an agent that is not held answers it as
usual. That agent's `resume_agent` and `worker_resume` refuse what the hold paused.
Nor does it resume an entry agent that a loop limit, repeatedly rejected turns or a failing plugin
function paused, as a message without it does, whichever agent it is for.
`keepHold: true` is part of the delivery fingerprint, so a retry that changes it conflicts.

`schedule: false` is for a note the agent should read but not act on now. The
message waits in the agent's inbox, and neither the call nor a later load of the
session starts a turn for it. The agent reads it with the input of its next
turn; an agent already in a turn reads it at its next inference. Without
`keepHold: true` the call still releases a held session or resumes an entry agent
paused as above, and the resumed agent reads the note in that turn. `schedule: false` is part of the delivery
fingerprint too.

- A matching retry returns the original `messageId`, including after replay. Without `keepHold: true` it
  also releases and resumes as the first call does, even when the agent has read the message.
- Concurrent matching calls in one runtime share the in-flight acceptance.
- Reusing an ID with different **original** content or a different explicit
  `agentId` returns `user_chat_delivery_conflict`.
- Omitting `agentId` and explicitly supplying the resolved entry agent are
  different requests. Preserve that distinction on retries.
- The fingerprint is computed before truncation; receipts persist with the
  accepted message event, not only in process memory.
- A closed session refuses a new message with `session_closed`, whatever its
  `keepHold` or `schedule`; a matching retry of one accepted before the close
  still returns its `messageId`. `user-chat.answerQuestion` does the same for
  answers. After `sessions.reopen` both work again.
- `user-chat.answerQuestion` needs no ID: the question identifies it. Repeating
  the accepted answer succeeds; a different one returns `user_chat_answer_conflict`
  and the agent keeps the first.
- Receipts are retained for the session lifetime, including in the replayed
  projection. Memory usage grows with the number of distinct delivery IDs.

For HTTP, send `POST /rpc` with
`{ "method": "user-chat.sendMessage", "input": { "sessionId": "…", "deliveryId": "8f14e45f-ceea-467f-a0e6-2b1f6d3c9a57", "content": "Hello" } }`.
Dispatched method results keep the existing HTTP 200 envelope:
`{ "ok": true, "value": { "messageId": "…" } }` or
`{ "ok": false, "error": { "type": "user_chat_delivery_conflict", "message": "…" } }`.
The internal conflict domain error has `httpStatus: 409`; RPC still returns HTTP
200 and includes only `type` and `message` in `error`, not `httpStatus`.
Inspect `ok`, not just HTTP status; transport errors can use other status codes.
Acceptance means the message event was committed by the configured event store.
With durable storage this is durable acceptance, not exactly-once inference or
proof of a completed reply. After an ambiguous response, retry the unchanged
request with the same ID once recovery and ownership are safe.

## File persistence contract

`FileEventStore(basePath, fs, logger?)` requires `FileSystem.rename`. This method
is optional on the general filesystem interface but mandatory for this store;
construction without it throws `FileEventStoreCapabilityError`. The adapter must
provide atomic same-directory rename.

Events live in `sessions/<sessionId>/.events/events.jsonl`, one JSON event per
line. A line is committed once its newline is written. A trailing line without
one is an append that never completed: reads ignore it, and the next append
drops it by replacing the log through a rename.

An append that fails is rolled back to the last committed line, so a retry
cannot duplicate it (`EventAppendError`). When the rollback fails too, or the
log holds bytes this append did not write, the outcome is unknown
(`EventAppendOutcomeUnknownError`) and the next load of the log decides it.

**Known gap.** `appendBatch` is all-or-none only while the rollback works. A
batch cut short by a crash, or by a failure the rollback cannot repair (the
rollback rewrites the log, so a full disk defeats it), leaves its complete lines
in the log, and the next load replays that prefix of the batch. Closing this
needs a batch commit marker in the log format, which older SDKs could not read. A complete line that does not parse is `EventLogCorruptionError`.

`meta.json` is derived from the log and may lag it: a failed metadata write does
not undo a committed append, and the counters are rebuilt from the log on the
next append or load. Listing sessions reads only `meta.json`, never an event log.

This protocol does **not** call fsync or guarantee survival of power loss. It
requires a single writer instance per session: the store caches where the next
append starts, and loading a session refreshes that cache. Nothing enforces
this. Two stores appending to one session can do more than interleave lines: a
torn-tail repair rewrites the log and can delete events the other store
committed. A host that takes a session back from another host must load it
before appending. A host that runs more than one instance must fence externally
and surface the loss through `SessionOwnershipLostError` — see **Ownership**
below.

## Ownership

The SDK does not decide who owns a session; a host does, and tells the SDK by
supplying an `EventStore` bound to whatever lease it holds. That store throws
`SessionOwnershipLostError` from an append once the lease has moved on.

Nobody can revoke a host that is merely unreachable, so this is the only signal
such a host can still get. It is a definite noncommit that also stops the
runtime: the store fences, the session revokes itself rather than parking, and
the manager drops the residency and marks the tenure lost. Close hooks run with
reason `revoked`. Later access on this host is refused with
`session_ownership_lost`, and `parkSession` rejects with
`SessionOwnershipLostError`, until the host calls `activateSession` again. Do
that only once the host holds the lease again.

A host that wants a graceful handoff instead uses `parkSession`, which drains
and releases residency without ending the session. `parkSession(handle,
{ timeoutMs })` bounds the caller's wait, not the drain;
`writeQueueTimeoutMs` (on `SessionManagerOptions` and `createSystem`, or
`SESSION_WRITE_QUEUE_TIMEOUT_MS`) bounds each append once it reaches the head of
the write queue; an append that does not settle in time has an unknown outcome. Neither caps the drain as a whole, and five of its waits are unbounded
— so size `timeoutMs` to the host's shutdown budget and treat revoke as the
fallback when it fires. `SESSION-LIFECYCLE.md` lists every wait a drain spends,
with its bound and default.

**Known gap.** A service that exits while the runtime is already parking cannot
publish its terminal `service_status_changed`: the runtime stopped accepting
writes, which is the point. A replaying host therefore sees it as `running`, and
reconciling that on load is not implemented.

## Writing an event store

An append reports its outcome through what it throws:

- `EventAppendError`: definitely not committed. Later appends proceed. Throw it
  only when nothing can land later.
- `SessionOwnershipLostError`: not committed, and this host no longer owns the
  log. The runtime stops.
- Anything else, or no answer within `writeQueueTimeoutMs`: unknown outcome. The
  store fences, the runtime revokes itself and the manager drops it, so the next
  access reloads from the log.

## Recovery checklist

1. Stop routing new work to the affected tenure. Retain ownership for graceful
   park, or revoke locally and enforce external fencing before replacement.
2. Preserve storage and error details. `EventAppendError` means the append was
   confirmed not committed; `EventAppendOutcomeUnknownError` means it could not
   be determined. `SessionOwnershipLostError` is an `EventAppendError`, but it
   must not be retried on this host. Do not blindly retry writes on an uncertain store instance.
3. After an uncertain outcome, use a **fresh event store and runtime** under safe
   single-writer ownership. Replay establishes which receipts and events exist.
4. On `EventLogCorruptionError`, stop and investigate or restore a verified backup.
   A malformed committed line is not automatically repairable. Do not truncate
   history or remove committed lines to make validation pass.
5. Retry unacknowledged deliveries with the same IDs and requests; retry pending
   durable wakes against the admitted owner. Confirm receipt/history recovery
   separately from inference or external-effect completion.
