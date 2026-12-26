// Bundles src/mcp-viewer/viewer.js + page runtimes into one self-contained HTML string for the MCP App resource.
import { build } from 'esbuild';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { composeRuntime, composeExplorer } from '../runtime/compose.js';

const readRuntime = (file) => readFileSync(new URL(`../runtime/${file}`, import.meta.url), 'utf8').replace(/\r\n?/g, '\n');

function runtimeModuleSource() {
  const runtimeJs = composeRuntime(readRuntime);
  const explorerJs = composeExplorer(readRuntime);
  const widthJs = readRuntime('reader-width.js');
  const tableJs = readRuntime('table.js');
  const deltaJs = readRuntime('delta.js');
  const stepsJs = readRuntime('steps.js');
  const diagramDesignJs = readRuntime('diagram-design.js');
  const imageJs = readRuntime('image-lightbox.js');
  const updateJs = readRuntime('update.js');
  return `export function runPageRuntime(scope, features) {
  const window = scope.win;
  const document = scope.doc;
  const addEventListener = scope.addEventListener;
  const removeEventListener = scope.removeEventListener;
  const dispatchEvent = scope.dispatchEvent;
  const setTimeout = scope.setTimeout;
  const clearTimeout = scope.clearTimeout;
  const setInterval = scope.setInterval;
  const clearInterval = scope.clearInterval;
  const requestAnimationFrame = scope.requestAnimationFrame;
  const cancelAnimationFrame = scope.cancelAnimationFrame;
  const ResizeObserver = scope.ResizeObserver;
  const MutationObserver = scope.MutationObserver;
  const IntersectionObserver = scope.IntersectionObserver;
${runtimeJs}
  if (features.resize) {
${widthJs}
  }
  if (features.table) {
${tableJs}
  }
  if (features.delta) {
${deltaJs}
  }
  if (features.steps) {
${stepsJs}
  }
  if (features.diagramDesign) {
${diagramDesignJs}
  }
  if (features.explorer) {
${explorerJs}
  }
  if (features.image) {
${imageJs}
  }
  if (features.update) {
${updateJs}
  }
}
`;
}

const virtualRuntimePlugin = {
  name: 'virtual-am-page-runtime',
  setup(b) {
    b.onResolve({ filter: /^virtual:am-page-runtime$/ }, () => ({
      path: 'virtual:am-page-runtime',
      namespace: 'am-page-runtime',
    }));
    b.onLoad({ filter: /.*/, namespace: 'am-page-runtime' }, () => ({
      loader: 'js',
      contents: runtimeModuleSource(),
    }));
  },
};

export async function buildViewerHtml({ minify = true } = {}) {
  const res = await build({
    entryPoints: [fileURLToPath(new URL('./viewer.js', import.meta.url))],
    bundle: true,
    write: false,
    format: 'iife',
    platform: 'browser',
    target: 'es2022',
    minify,
    plugins: [virtualRuntimePlugin],
  });
  const js = res.outputFiles[0].text.replace(/<\/script/gi, '<\\/script');
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Answer me with HTML</title>
<style id="am-viewer-base">
  body { margin: 0; font-family: var(--font-sans, system-ui, sans-serif); background: var(--color-background-primary, #fff); color: var(--color-text-primary, #1f1f1f); }
  #am-viewer-status { position: sticky; top: 0; z-index: 200; padding: 6px 12px; font-size: 12px; background: var(--color-background-secondary, #f4f4f5); color: var(--color-text-secondary, #52525b); border-bottom: 1px solid var(--color-border-primary, #e4e4e7); }
  #am-viewer-status[hidden], #am-viewer-empty[hidden] { display: none; }
  #am-viewer-empty { max-width: 680px; margin: 32px auto; padding: 0 20px; }
  #am-viewer-empty h2 { margin: 0 0 8px; font-size: 18px; }
  #am-viewer-empty p { margin: 0 0 16px; color: var(--color-text-secondary, #52525b); line-height: 1.5; }
  .am-viewer-pages { list-style: none; padding: 0; margin: 0; display: grid; gap: 8px; }
  .am-viewer-page-btn { width: 100%; text-align: start; display: flex; flex-direction: column; gap: 2px; padding: 10px 12px; border: 1px solid var(--color-border-primary, #d4d4d8); border-radius: 6px; background: var(--color-background-secondary, #fafafa); color: var(--color-text-primary, #18181b); cursor: pointer; font: inherit; }
  .am-viewer-page-btn:hover { border-color: var(--color-text-secondary, #71717a); }
  .am-viewer-page-btn span { font-size: 12px; color: var(--color-text-secondary, #71717a); }
</style>
<style id="am-page-style"></style>
</head>
<body>
<div id="am-viewer-status" role="status" hidden></div>
<div id="am-viewer-empty" hidden></div>
<div id="am-mount"></div>
<script>${js}</script>
</body>
</html>
`;
}
