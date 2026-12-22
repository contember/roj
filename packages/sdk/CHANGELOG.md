# Changelog

## Unreleased

- A service starts with an explicit environment: a short list of basics from the host (`PATH`, `HOME`, `USER`, `SHELL`, `TERM`, `LANG`, `LC_ALL`, `TZ`, `TMPDIR`), what its config declares in `env`, and its `PORT`. A service that read any other host variable has to declare it: `env: { NAME: process.env.NAME! }`.
- `JsImageResizer` and `JsImageResizerOptions` are exported from the new subpath `@roj-ai/sdk/image-resizer`; the export from `@roj-ai/sdk/platform` stays, deprecated, and still carries the codecs. A bundle that imports only the root entry (e.g. `ModelId`, `sessionOverridesPatchSchema`) no longer carries the PNG and JPEG codecs (`pako`, `fast-png`, `jpeg-js`): about 70 KB minified, 25 KB gzip.
- `createBunPlatform()` now provides the image resizer: the vips binaries, with the JS resizer where they are missing. It is bound to the platform's `fs` and `process`: a host that replaces them rebuilds `imageResizer` too. `createNodePlatform()` from `@roj-ai/sdk/testing` gets the same chain.
- `bootstrap()` on a platform without `imageResizer` resizes with vips only; where vips cannot run, the model gets an "image unavailable" note in place of an oversized image. Such a host passes `new JsImageResizer(...)` from `@roj-ai/sdk/image-resizer` as `imageResizer`.
