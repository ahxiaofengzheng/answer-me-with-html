// Viewer HTML asset loader: builds on demand in development and is replaced with a pre-built string by scripts/build.mjs.
import { buildViewerHtml } from './build.js';

let cached;

export function getMcpViewerHtml() {
  return (cached ??= buildViewerHtml());
}
