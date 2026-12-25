# @roj-ai/standalone-server

Single-machine, single-instance runtime for the roj SDK. Speaks the same
REST + WebSocket shape as the Cloudflare-hosted platform, so
`@roj-ai/client` and `@roj-ai/client-react` work unchanged against it.

## Not a replacement for the platform

What this does:
- Runs one SDK agent host in-process
- Exposes a platform-compatible URL shape under `/api/v1/...`
- Path-based preview proxy for dev services

What this does NOT do:
- Multi-tenancy (one `instanceId` per process, generated on startup)
- Sandbox isolation (agent runs directly on the host)
- Authentication (no tokens, no cookies — binds to `127.0.0.1` by default)
- Bundle management (`bundles.*` RPC returns `method_not_found`)
- Publishing (`sessions.publish` returns `method_not_found`)

## URL shape

```
POST /api/v1/rpc                              — platform RPC (singleton)
POST /api/v1/instances/{id}/rpc               — agent RPC (sessions.get, user-chat.*)
POST /api/v1/instances/{id}/sessions/{sid}/upload — session file upload
WS   /api/v1/instances/{id}/ws                — live events (?sessionId=)
ANY  /api/v1/instances/{id}/preview/{code}/*  — dev service proxy
POST /api/v1/instances/{id}/exchange          — noop
GET  /health                                  — health check
```

`{code}` in the preview proxy maps to service type (e.g. `dev`). The first
running session with a matching service wins.

The standalone routes preview by **path only**, not by Host header — it has
no wildcard subdomain awareness. Browser code that builds preview URLs
(e.g. `usePreviewUrl` from `@roj-ai/client-react`) must pass
`pathBased: true` so `buildPreviewUrl` produces
`{platformUrl}/api/v1/instances/{id}/preview/{code}/` rather than the
default `dev-{hex}-{code}.{baseDomain}` form. The flag has no effect
against roj-platform local dev (which routes wildcards via wrangler).

## Embedding / testing

`startStandaloneServer(options)` returns a `StandaloneHandle` with:

- `port` — resolved listen port (useful when `config.port === 0`)
- `sessionManager` — underlying `SessionManager`; exposed so tests can call
  `getSession()` + `waitForAllAgentsIdle()` without reaching into internals
- `instance`, `config`, `logger`, `shutdown()`

For deterministic e2e tests, inject `llmMiddleware: [createSnapshotLLMMiddleware({ snapshotsDir })]`
from `@roj-ai/sdk/llm/snapshot-middleware` — see `packages/demo/tests/` for a
worked example.

## Session runtime eviction

Standalone evicts a session runtime after **10 minutes idle**
(`DEFAULT_SESSION_IDLE_TIMEOUT_MS` in `server.ts`). Override with
`SESSION_IDLE_TIMEOUT_MS`, or set it to `0` to keep every runtime resident.
The SDK itself defaults to no eviction — this default belongs to standalone, not
to `loadConfig()`, so embedding the SDK directly does not inherit it.

An evicted session is rebuilt from its event log on next access, which re-runs
every `onSessionReady` hook: orphan-PID reconciliation, `autoStart` service spawn,
worker relaunch. Sessions holding a runtime lease — a live service, a running
upload or worker, an in-flight request — stay resident regardless of idle time.
`sessionManager.getRuntimeCacheStats()` shows which leases are held and why.

## Platform RPC surface

Implemented:
- `instances.create/list/get/status/archive` — singleton; `metadata` and
  `autoCreateSession` honored (last-write-wins on metadata since instance is
  process-singleton)
- `sessions.create/list` — delegates to SDK `callManagerMethod`. `initialPrompt`
  is delivered as a `user-chat.sendMessage` after creation, mirroring
  roj-platform `activatePendingSession`. This method does not accept resource or
  file IDs; those belong only to `instances.create.autoCreateSession`.
- `tokens.create` — returns `{ token: '' }`
- `sessionFiles.createDownloadUrl` — HMAC-signed URL pointing at
  `GET /api/v1/instances/:id/sessions/:sid/files/{workspace|session}/{path}?token=...`,
  internally proxied to the SDK's existing `/sessions/:sid/workspace/*` and
  `/sessions/:sid/files/*` routes. Token binds (instanceId, sessionId, scope,
  path, expiresAt) and is signed with a per-process random secret, so a leaked
  URL can only fetch the file it was minted for.
- `resources.create/addRevision/get/list/delete` — backed by the on-disk local
  registry (see below).

Plus the multipart endpoint:
- `POST /api/v1/files/upload` — two-phase contract matching
  `@roj-ai/client/platform.files.upload`. Preflight by `contentHash` returns the
  existing `fileId` if known (deduped); otherwise 409 `file-required`, then
  retry with the `file` blob.

Not implemented (return `method_not_found`):
- `bundles.*`, `sessions.publish`

Files/resources will be added when a concrete consumer needs them.

## Local file + resource registry

State lives at `{dataPath}/.roj-platform-state.json` (JSON manifest) plus
`{dataPath}/.roj-platform-state/files/{fileId}` (raw bytes). Files are
content-addressable by SHA-256 — re-uploading the same bytes returns the
existing `fileId` with `deduped: true`. Resources are append-only at the
revision level, so `resources.list` from a fresh process shows uploads
and revisions added in previous runs.

The user's config can declare `localResources` to seed the registry at
startup:

```ts
export default defineConfig({
  presets: [...],
  localResources: [
    { slug: 'kurikulum-template', path: './fixtures/kurikulum-template.zip' },
  ],
})
```

`path` resolves relative to the config file. Bootstrap is idempotent: if
a resource with the same `slug` already exists in the manifest, it is
left alone (so previously uploaded revisions survive restarts).

At session start, resources to inject are resolved in this order
(mirroring roj-platform's project-init):

1. `instances.create.autoCreateSession.resourceIds` — each value is matched
   against the registry first by `id`, then by `slug`.
2. `instances.create.autoCreateSession.fileIds` — each value is matched directly
   against a registry file.
3. If neither explicit list contains an ID, fall back to
   `preset.defaultResourceSlugs` (looked up by slug).

Unmatched IDs are warned-and-skipped. Files are injected in the listed order,
with resources before direct files. A registry file selected more than once is
injected once.

For each selected file, the server reads its bytes from the registry and calls
`resources.inject` directly on the
session — same plugin method the SDK's `POST /sessions/:sid/inject-resource`
HTTP route uses, just bypassing the URL fetch.

Order at session start: SDK creates session → resources injected (sync,
in order) → `initialPrompt` sent. The agent's first inference always sees
the full workspace.

To wipe local registry state, delete
`{dataPath}/.roj-platform-state.json` and `{dataPath}/.roj-platform-state/`
(or call `clearLocalRegistry(dataPath)` from `./local-registry.js`).

## Per-instance git layout

Mirrors what roj-platform does inside an E2B sandbox: each instance owns a
bare repo, each session owns a worktree branched from `main`. The agent
sees its worktree path as `workspaceDir`; the SDK is git-agnostic and just
uses it as an opaque directory.

```
{dataPath}/instances/{instanceId}/repo.git/        ← bare, branch `main`
{dataPath}/instances/{instanceId}/sessions/{sid}/  ← worktree, branch `session/{sid}`
```

For a sandboxed preset the server passes that directory as `workspacesDir`,
whatever the config says. The bare repo is not mounted, so git inside the sandbox
needs it in `extraBinds`: `ro` is enough to read, a commit needs `rw`. The server's
own git skips the hooks of the repo, but reads the rest of its configuration.

Why bare + worktrees instead of a plain dir per session:
- Parallel sessions on one instance get independent commit history.
- Worktrees share object storage with the bare; only metadata duplicates.
- `git status` / `git log` behave identically against standalone and against
  roj-platform's E2B sandbox.

Lifecycle:
- `startStandaloneServer` initializes the bare on boot (idempotent — skips
  if `repo.git` already exists). The bare gets an empty `Initial commit` on
  `main` via plumbing (`mktree`, `commit-tree`, `update-ref`) so subsequent
  `worktree add -b session/{sid}` calls have something to branch from.
- Session creation mints the session id locally, `git worktree add`s its
  worktree, and passes the worktree path to the SDK as `workspaceDir`. If
  `sessionManager.callManagerMethod('sessions.create', ...)` fails, the
  worktree is rolled back so retries aren't blocked by an orphaned dir.
- If resource injection fails after SDK creation, standalone closes the domain
  session (which awaits runtime disposal) and removes the worktree before
  returning the original injection error. The closed session events remain in
  the event store and can appear in history; standalone does not delete domain
  history as part of rollback.
- Worktrees persist across `roj-standalone` restarts. There is currently no
  automatic cleanup — to nuke instance state, stop the server and
  `rm -rf {dataPath}/instances/`.

No auto-commit. Resources extracted via `resources.inject` land in the
worktree as untracked files; whether to commit them is the agent's call,
matching platform behavior.

## Network binding

Without an explicit host, standalone binds to `127.0.0.1`. `config.host` takes
precedence over the `HOST` environment variable. Explicit non-loopback hosts
are allowed for intentional network access, but startup logs a warning because
standalone does not authenticate requests. Protect such a listener externally.

## Allowed origins

A request or WebSocket with an `Origin` header is refused with 403 before any
route runs, unless the origin is local (`localhost`, `127.0.0.1`, `[::1]`, any
port) or configured. Bound to another host, the server has to list the origins
its pages are opened from. `roj-standalone` reads them from the comma-separated
`ALLOWED_ORIGINS` environment variable; `allowedOrigins` of
`startStandaloneServer` takes precedence over it. Entries match exactly; there
are no wildcards. `null` counts as foreign and cannot be configured, because any page
can send it from a sandboxed frame. Clients that send no `Origin` (CLI, curl,
tests) are not affected.
