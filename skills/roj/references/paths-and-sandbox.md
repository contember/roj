---
name: Paths, sandbox & shell
description: How sessionDir/workspaceDir, virtual paths, FileStore, bwrap, network and binds fit together. Read when configuring shellPlugin or debugging path/permission errors.
---

# Paths, sandbox & shell

Two roots per session: `sessionDir` (ephemeral, always present) and `workspaceDir` (artifact surface, optional). In sandboxed mode the agent sees them at virtual paths; FileStore-backed tools translate transparently, raw shell does not. Get the map wrong and reads/writes/`git` fail subtly.

## The two roots

| Root | Purpose | Default |
|---|---|---|
| **`sessionDir`** | plans, notes, plugin state, uploads, intermediate artifacts | `${basePath}/sessions/${sessionId}` |
| **`workspaceDir`** | the code/project the agent edits | `preset.workspaceDir` with `{sessionId}` interpolated, or host override |

Workspace-scoped FileStore ops fail with `No workspace directory configured` when `workspaceDir` is absent. Resolution order: `sessions.create` option → `preset.workspaceDir` (with `{sessionId}`) → undefined. Forking requires `{sessionId}` in `preset.workspaceDir`.

## Template variables

`{{sessionDir}}` and `{{workspaceDir}}` in agent system prompts substitute to `FileStore.getRoots()`:

| `sandboxed` | session | workspace |
|---|---|---|
| `false` | real `sessionDir` | real `workspaceDir` |
| `true` | `/home/user/session` | `/home/user/workspace` |

`{{workspaceDir}}` is left as-is when no workspace is configured, so prompts work in either mode.

---

## FileStore scopes

| Scope | Relative paths resolve against | Accessor |
|---|---|---|
| `'full'` (default) | virtual or real | `ctx.files` |
| `'session'` | `sessionDir` | `ctx.files.session` |
| `'workspace'` | `workspaceDir` (undefined if absent) | `ctx.files.workspace` |

```ts
await ctx.files.session.write('notes/plan.md', '...')
await ctx.files.workspace?.list('src')
```

Scoped stores prevent writing into the wrong tree. `getRoots()` returns *display* roots — virtual when sandboxed, real otherwise — for formatting paths shown to the LLM or user.

---

## Sandboxed virtual paths

Bwrap binds:

```
/                  ← / (--ro-bind)
/dev, /proc        ← from host
/tmp, /home, /root, /run ← tmpfs (host home is masked)
the host's data path and home, wherever they are ← tmpfs
real sessionDir    → /home/user/session   (rw)
real workspaceDir  → /home/user/workspace (rw)
extraBinds[]       → as configured
```

`/home` being tmpfs is why `extraBinds` exists: `~/.gitconfig`, credential helpers, extra project dirs all need explicit binds. **Network is off by default** (`--unshare-all`); enable with `sandbox: { network: true }`.

### Layout rules

A sandbox is assembled from host paths each time a command starts, so none of those paths may lead through a place that commands can change. The host decides this from its configuration alone, before any session exists:

| Directory | Where it may be |
|---|---|
| Session directory | `<dataPath>/sessions/<sessionId>`; nothing to configure |
| Workspace set by the preset | One fixed `workspaceDir` that all its sessions share, or `/some/dir/{sessionId}`: the placeholder may only be the last part |
| Workspace the host names when it creates a session | Directly in `workspacesDir`, a top-level setting next to `presets`. The standalone server makes the workspaces itself and does not use the setting |
| Bind (`extraBinds`, `sandbox.writablePaths`) | Anywhere outside the directories that commands write to |

- **No nesting.** The directory of the sessions, the directories of the workspaces, shared workspaces and writable binds must not contain one another, and no bind may lie inside one of them. The same goes for the places binds are mounted at (`destPath`). A read-only bind around workspaces or other binds is fine (under another name only if no command can write to what it shows there), and so is naming the very same directory twice; no bind may contain the sessions, not even a read-only one.
- **No links.** Configure real paths, and no `destPath` that leads through a link of the host. To keep another name inside the sandbox, use `destPath`.
- **Only configured binds.** A plugin that runs its own `ShellExecutor` can pass on binds of its preset's configuration, not others.

A configuration that breaks the first rule keeps the host from starting. A session whose workspace is not where the configuration places workspaces, or whose directories are reached through a link, is neither created nor opened. Each error names the paths and says what to change; nothing falls back to running without a sandbox. Closed sessions stay readable, and presets without `sandboxed` are not checked.

A layout that works: `/data` as the data path, `workspacesDir: '/workspaces'`, `/project/.git` as a writable bind.

### Services, post-inject commands and git polling

In a sandboxed session these run in bwrap too, whatever `sandbox.enabled` of the shell plugin says. Differences from the shell tool:

- Paths keep their **real host names** (service `cwd`, `targetDir`, worktree pointers); there is no `/home/user/workspace` alias.
- Writable: `sessionDir`, `workspaceDir`, writable binds, `/tmp` and the home directory. A resource's `targetDir` has to be in one of the first three, or the injection is refused.
- `/tmp` and home start empty for every command and end with it. To keep a package cache, bind a directory for it: `{ path: '/srv/cache/bun', destPath: '/home/user/.bun', mode: 'rw' }`. All sessions of the preset share it.
- The host's own git reads the configuration of a repository it works on. When that repository is a writable bind, commands can change it, so bind it read-only unless they have to commit.
- A toolchain, config file or socket under `/home`, `/root`, `/tmp`, `/run`, the host's home or the data path needs a bind. So does the main repository of a git worktree, or git status reports nothing.
- They get the shell plugin's `extraBinds` and `writablePaths`, else the top-level `extraBinds`: one list for the whole session. A bind whose source is missing keeps the command from starting; a service then reports `the sandbox cannot start`.
- Services and post-inject commands have network, git polling has none. With network a command reaches everything that listens on the host's loopback or on an abstract socket, so a program there that acts on files or processes for its callers needs a sandbox of its own.
- A service ends with its main command: helpers it left in the background are killed.
- From the host's environment they inherit only the basics listed for services in `presets.md`, without `TMPDIR`.

## Uploads layout

`uploadsPlugin` writes each upload to `{sessionDir}/uploads/<uploadId>/<filename>` + sibling `meta.json`. The agent sees an auto-injected synthetic user message with `<attachment uploadId="…" filename="…" basePath="/home/user/session/uploads/<uploadId>">extracted text</attachment>` blocks.

Read raw bytes with `<basePath>/<filename>`. **Don't list `{{sessionDir}}/uploads/`** — it returns UUID directories.

A stored upload (`registerStored`) writes no original there: it is kept by the host and is not a file in the session. Its upload dir holds `meta.json` and the files its preprocessor derived (artifacts and other derived files such as an image description); the attachment block lists them all (paths relative to `basePath`). Read those, and pass `<basePath>/<filename>` only to a host tool that places or publishes the original.

---

## Shell plugin & bwrap

```ts
import { shellPlugin, type ShellPresetConfig } from '@roj-ai/sdk/tools/shell'

const shell: ShellPresetConfig = {
  cwd: '/tmp',                                    // see note below
  sandbox: { enabled: true, network: true },      // effective only with `sandboxed: true` on the preset
  extraBinds: [
    { path: '/home/user/project', mode: 'rw' },   // bare git for worktrees
    { path: '/home/user/.gitconfig', destPath: '/home/user/.gitconfig', mode: 'ro' },
  ],
  defaultEnabled: true,                           // gives every agent run_command
}

shellPlugin.configure(shell)
```

| Field | Notes |
|---|---|
| `cwd` | **Mostly inert in sandboxed mode.** When bwrap is enabled, the default cwd inside the sandbox is `/home/user/session`; per-call `input.cwd` (or virtual `/home/user/workspace`) overrides. `config.cwd` is only consulted as the *outer* spawn cwd for the bwrap process itself, with `sessionDir` taking precedence (`executor.ts:355`). |
| `sandbox.enabled` | Default `true`, and **effective only in a sandboxed session**: it does not turn the sandbox on. Without `sandboxed: true` on the preset or the config, commands run without bwrap even with `enabled: true`; the agent logs a `SANDBOX IS OFF` warning at start. `false` turns bwrap off for the shell tool. |
| `sandbox.network` | Default `false`. **Turn on for any preset that runs `bun install`, `npm`, fetches, etc.** |
| `sandbox.limits` | Caps for the confined command: `fileSizeBytes` (default 200 MB) and `processes` (default 64). Omit a field for the default, `null` to set no cap. `processes` is `RLIMIT_NPROC`, which is per-uid and namespace-local only on Linux 5.14+ — on an older kernel a busy host account can fail every `fork` inside the sandbox. |
| `extraBinds` | bind extra paths into the bwrap namespace. `mode: 'rw'` for project trees, `'ro'` for credentials and configs. `destPath` defaults to `path`. |
| `timeout` | Default 30000ms. Override per-call via `input.timeout`. |
| `env` | Extra env vars merged into the command's environment. |
| `defaultEnabled` | Default `true`. **Every agent in the preset gets `run_command` unless explicitly disabled** with `shellPlugin.configureAgent({ enabled: false })`. `tools: []` on the agent definition does not opt the agent out. |

`extraBinds` can also be declared top-level in `roj.config.ts`, where it reaches every preset's shell plugin, services, post-inject commands and git polling. A preset that declares its own keeps them — the two lists replace, they do not merge.

### When you need extraBinds

| Use case | Bind |
|---|---|
| Worktree-based git (roj-platform) | `/home/user/project` rw |
| `git commit` from inside bwrap (author identity) | `/home/user/.gitconfig` ro |
| Credential helper for `git push` | `/home/user/.git-credential-helper` ro (if it exists at session start) |
| Custom toolchain installed outside session | the binary's directory rw or ro |

### What a sandboxed command does not get

- `/home`, `/root`, `/tmp`, `/run`, the host's home and its data path start empty; the session, the workspace and `extraBinds` are mounted there. `/run` also keeps the files name resolution needs and, on NixOS, the system's programs. A socket such as `/run/docker.sock` needs its own bind.
- Commands start without capabilities, even when the host runs as root: `chown` to another user and mounting fail.
- `.events/` and `session.log` in the session directory look empty and cannot be changed. The file tools refuse them.

### Links in session and workspace directories

The file tools follow a link only while its target stays in the session or workspace directory; a path that leads into an extra bind is refused, so commands can use it and file tools cannot. The files the host keeps for itself (`calls/`, `.history/`, `.events/`, `session.log`) must not be links at all. A plugin that writes to these directories by path does it through `ctx.files`, or through `confineFs(ctx.platform.fs, [ctx.environment.sessionDir])` from `@roj-ai/sdk/platform`.

### Per-call cwd

When the agent calls `run_command`, it passes a virtual `cwd` (in sandboxed mode):

```jsonc
// agent's tool call (sandboxed preset)
{
  "tool": "run_command",
  "input": {
    "command": "bun run build",
    "cwd": "/home/user/workspace"
  }
}
```

In non-sandboxed mode, the agent passes the real path, or omits `cwd` to fall back to `workspaceDir` (`executor.ts:317`). Either way, the agent operates in path namespace returned by `FileStore.getRoots()` — never hand-translate inside a prompt.

---

## Roj-platform integration (git worktrees)

`roj-platform` always overrides `workspaceDir` with a fresh git worktree:

```
/home/user/project           ← bare main (shared)
/home/user/sessions/<sid>/   ← worktree, branch session/<sid>
```

Implications:

1. `preset.workspaceDir` is a no-op default; set it to a sensible local-dev path (e.g. `/tmp/myapp/sessions/{sessionId}`) so the preset still works with standalone-server.
2. A sandboxed preset needs `workspacesDir: '/home/user/sessions'` in `roj.config.ts`, because the workspace comes from the host.
3. `git` from inside bwrap needs `/home/user/project` bound rw (worktree references the bare repo).
4. `git config --global` is set outside bwrap; bind `/home/user/.gitconfig` ro to make it visible inside.
5. `network: true` for `bun install` and any registry fetches.

On a preset with `sandboxed: true`:

```ts
shellPlugin.configure({
  cwd: '/tmp',
  sandbox: { enabled: true, network: true },
  extraBinds: [
    { path: '/home/user/project', mode: 'rw' },
    { path: '/home/user/.gitconfig', mode: 'ro' },
  ],
})
```

If agents don't need shell, omit the plugin entirely — partial config silently misbehaves.
