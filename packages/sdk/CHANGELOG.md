# Changelog

## Unreleased

- **Breaking:** `JsImageResizer` and `JsImageResizerOptions` moved from `@roj-ai/sdk/platform` to the new subpath `@roj-ai/sdk/image-resizer`. A bundle that imports only the root entry (e.g. `ModelId`, `sessionOverridesPatchSchema`) no longer carries the PNG and JPEG codecs (`pako`, `fast-png`, `jpeg-js`): about 70 KB minified, 25 KB gzip.
- `createBunPlatform()` now provides the image resizer: the vips binaries, with the JS resizer where they are missing. `bootstrap()` on a platform without `imageResizer` resizes with vips only and keeps the original image where vips cannot run; such a host passes `new JsImageResizer(...)` from `@roj-ai/sdk/image-resizer` as `imageResizer`.
