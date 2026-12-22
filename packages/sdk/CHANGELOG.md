# Changelog

## Unreleased

- On Linux the host's own reads and writes in session and workspace directories stay in those directories, also when an agent command changes a path to a link meanwhile. This covers the history offload, the LLM call log, `session.log`, the event log, the file store, injected resources, uploads, session forks, snapshots, directory listings and skills. This holds while neither directory contains the other, so keep the data path and the workspaces apart. In files only the host writes, a link is refused even when it stays in the session.
  - `FileSystem` has a new optional method `confine(roots, options)`, used through `confineFs(fs, roots, options)`; `createBunFileSystem()` provides it. A wrapper that overrides other methods of such a file system must override or drop `confine` too (`{ ...fs, confine: undefined, writeFile }`), or the SDK skips the overrides.
  - A resource whose `targetDir` leads through a link out of the session and workspace directories is refused, and the `fs` a `postInject` hook gets is limited to those directories and `targetDir`. A hook that touches other paths uses `node:fs`.
  - A skill in a session or workspace directory is not read through a link that leads out of both, and a skills source there that cannot be read is skipped. Name such a source by its own path or with `{{workspaceDir}}` / `{{sessionDir}}`, not by a link elsewhere that leads into it.
  - `FileSystem.writeFile` and `mkdir` take an optional `mode`, and `FileStore.write` too. A custom file system may ignore it.
  - ZIP, PDF and document tools work on a copy in the platform's `tmpDir`; only their results are written to the session. `ZipPreprocessor`, `PdfPreprocessor` and `MarkitdownPreprocessor` take a new required `tmpDir`, and `createPreprocessors` gets it in its argument. `tmpDir` needs room for an upload or resource and its unpacked content.
- Sandboxed shell commands run with less of the host in reach:
  - They start without capabilities, also when the host runs as root. Such a command can no longer change file owners or read files of other users.
  - `/run` is empty except for the files name resolution needs (and NixOS programs), so sockets there, such as Docker's, are gone. A preset that needs one binds it through `extraBinds`.
  - The session's `.events` directory and `session.log` look empty and cannot be changed. The file tools and `ctx.files` refuse both, and listings leave them out. The directory that holds the sessions looks empty under its host path. A writable bind must not contain it.
  - `PATH`, `LD_*` and similar variables from the shell config's `env` apply to the command only; `bwrap` itself is found through the host's `PATH`.
  - A custom `ShellRunner` with `paths` confinement gets two new options: `hidden`, directories to present empty before the grants, and `masks`, to apply after them. `ConfineOptions` has a new `reserved` list.
- The jj snapshotter leaves the session's `.events` and `session.log` out of its snapshots.
- Do not log credentials.
- A service starts with an explicit environment: a short list of basics from the host (`PATH`, `HOME`, `USER`, `SHELL`, `TERM`, `LANG`, `LC_ALL`, `TZ`, `TMPDIR`), what its config declares in `env`, and its `PORT`. A service that read any other host variable has to declare it: `env: { NAME: process.env.NAME! }`.
- `JsImageResizer` and `JsImageResizerOptions` are exported from the new subpath `@roj-ai/sdk/image-resizer`; the export from `@roj-ai/sdk/platform` stays, deprecated, and still carries the codecs. A bundle that imports only the root entry (e.g. `ModelId`, `sessionOverridesPatchSchema`) no longer carries the PNG and JPEG codecs (`pako`, `fast-png`, `jpeg-js`): about 70 KB minified, 25 KB gzip.
- `createBunPlatform()` now provides the image resizer: the vips binaries, with the JS resizer where they are missing. It is bound to the platform's `fs` and `process`: a host that replaces them rebuilds `imageResizer` too. `createNodePlatform()` from `@roj-ai/sdk/testing` gets the same chain.
- `bootstrap()` on a platform without `imageResizer` resizes with vips only; where vips cannot run, the model gets an "image unavailable" note in place of an oversized image. Such a host passes `new JsImageResizer(...)` from `@roj-ai/sdk/image-resizer` as `imageResizer`.
