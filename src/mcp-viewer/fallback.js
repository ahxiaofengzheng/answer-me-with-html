// Pure DOM helper for rendering the browser-launcher fallback card when an MCP App host lacks ui/message support.
const MAX_AUTO_OPENED_RENDER_IDS = 200;
const defaultOpenedRenderIds = new Set();

function rememberRenderId(seen, renderId) {
  if (!renderId) return false;
  if (seen.has(renderId)) return true;
  seen.add(renderId);
  while (seen.size > MAX_AUTO_OPENED_RENDER_IDS) {
    seen.delete(seen.values().next().value);
  }
  return false;
}

export function renderBrowserFallback({
  doc = document,
  mount,
  payload = {},
  openBrowser,
  openedRenderIds = defaultOpenedRenderIds,
} = {}) {
  if (!mount) return null;
  mount.replaceChildren();

  const card = doc.createElement('div');
  card.className = 'am-browser-fallback';
  if (card.style) {
    card.style.cssText = 'max-width:680px;margin:32px auto;padding:24px;border:1px solid var(--color-border-primary,#d4d4d8);border-radius:10px;background:var(--color-background-secondary,#fafafa);color:var(--color-text-primary,#18181b);';
  }

  const autoOpenAllowed = payload.autoOpen !== false;

  const heading = doc.createElement('h2');
  heading.textContent = autoOpenAllowed ? 'Opened in browser' : 'Open in browser';
  if (heading.style) heading.style.cssText = 'margin:0 0 8px;font-size:18px;';

  const desc = doc.createElement('p');
  const label = payload.title ? `"${payload.title}"` : 'This page';
  desc.textContent = autoOpenAllowed
    ? `${label} opened in your default browser for interactive review and feedback.`
    : `${label} is ready in your browser for interactive review and feedback.`;
  if (desc.style) desc.style.cssText = 'margin:0 0 16px;color:var(--color-text-secondary,#52525b);line-height:1.5;';

  const status = doc.createElement('p');
  status.className = 'am-browser-fallback-status';
  if (status.style) status.style.cssText = 'margin:12px 0 0;font-size:12px;color:var(--color-text-secondary,#52525b);word-break:break-all;';
  if (payload.brokerUrl) status.textContent = payload.brokerUrl;

  const btn = doc.createElement('button');
  btn.type = 'button';
  btn.className = 'am-browser-fallback-btn';
  btn.textContent = 'Open in Browser';
  if (btn.style) {
    btn.style.cssText = 'padding:8px 14px;border:1px solid var(--color-border-primary,#d4d4d8);border-radius:6px;background:var(--color-background-primary,#fff);color:var(--color-text-primary,#18181b);cursor:pointer;font:inherit;font-weight:500;';
  }

  const runOpen = (args) => Promise.resolve(openBrowser?.(args))
    .then((res) => {
      if (res?.brokerUrl) status.textContent = res.brokerUrl;
      return res;
    })
    .catch(() => {
      status.textContent = 'Could not open browser automatically. Use the button above or check your server logs.';
      return null;
    });

  btn.addEventListener('click', () => {
    void runOpen({ pageId: payload.pageId });
  });

  card.append(heading, desc, btn, status);
  mount.append(card);

  if (autoOpenAllowed && payload.renderId && typeof openBrowser === 'function' && !rememberRenderId(openedRenderIds, payload.renderId)) {
    return runOpen({ pageId: payload.pageId, renderId: payload.renderId });
  }
  return null;
}
