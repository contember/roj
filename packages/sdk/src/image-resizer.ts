/**
 * JS image resizer, a subpath of its own: its PNG and JPEG codecs stay out of every bundle that imports only the root.
 */
export { JsImageResizer } from './core/image/js-resizer.js'
export type { JsImageResizerOptions } from './core/image/js-resizer.js'
