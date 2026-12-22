# Changelog

## Unreleased

- **Behaviour change for sandboxed presets.** Services, post-inject commands (including those of a resource manifest) and git status polling now run in bwrap, like the shell tool.
  - They keep real host paths. The host's home directory, `/tmp`, `/run` and processes are out of reach. Writable are the session, the workspace, a resource's target directory, and a home and `/tmp` of their own; of the home only package caches last, until the session is closed.
  - They share the shell plugin's `extraBinds`, else the top-level ones; a preset can set its own list with the new `extraBinds`. A toolchain, config file or socket under `/home`, `/root`, `/tmp` or `/run` needs a bind, and so does the main repository of a git worktree.
  - An extra bind whose source lies inside the workspace or another writable directory refuses the command, unless it is writable and keeps its path.
  - A service ends with its main command: helpers left in the background are killed.
  - Presets without `sandboxed` run these commands unconfined, as before.
- The shell tool's sandbox no longer shows the host's `/run`, except for DNS configuration, and the command's own `PATH` no longer affects how bwrap itself is found.
- Sandboxed commands, the shell tool's included, find the host's record of the session (`.events` and `session.log` in the session directory) empty and read-only. File tools now refuse `.events` through a link too. `ShellRunOptions` carries this to a platform's shell as `masks`.
- `ServiceExecutor` requires the session's `environment`, and `Platform.createServiceExecutor` receives it as a third argument, so that a host cannot run a sandboxed session's services unconfined by omission.
- Git status polling outside a sandbox inherits only the basics listed for services, `XDG_CONFIG_HOME` and `GIT_*`.
- The agent logs a `SANDBOX IS OFF` warning at start for a preset whose shell plugin sets `sandbox: { enabled: true }` without `sandboxed: true` on the preset or the config. That option only tunes the sandbox of a sandboxed session; such a preset runs its commands unconfined, as before.
- Post-inject commands start with the same explicit environment as services, sandboxed or not. A rule or hook that needs another host variable passes it in `env`.
- A service starts with an explicit environment: a short list of basics from the host (`PATH`, `HOME`, `USER`, `SHELL`, `TERM`, `LANG`, `LC_ALL`, `TZ`, `TMPDIR`), what its config declares in `env`, and its `PORT`. A service that read any other host variable has to declare it: `env: { NAME: process.env.NAME! }`.
- `JsImageResizer` and `JsImageResizerOptions` are exported from the new subpath `@roj-ai/sdk/image-resizer`; the export from `@roj-ai/sdk/platform` stays, deprecated, and still carries the codecs. A bundle that imports only the root entry (e.g. `ModelId`, `sessionOverridesPatchSchema`) no longer carries the PNG and JPEG codecs (`pako`, `fast-png`, `jpeg-js`): about 70 KB minified, 25 KB gzip.
- `createBunPlatform()` now provides the image resizer: the vips binaries, with the JS resizer where they are missing. It is bound to the platform's `fs` and `process`: a host that replaces them rebuilds `imageResizer` too. `createNodePlatform()` from `@roj-ai/sdk/testing` gets the same chain.
- `bootstrap()` on a platform without `imageResizer` resizes with vips only; where vips cannot run, the model gets an "image unavailable" note in place of an oversized image. Such a host passes `new JsImageResizer(...)` from `@roj-ai/sdk/image-resizer` as `imageResizer`.
