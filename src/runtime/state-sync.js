// Shared state persistence helper for reply.js and remark.js: supports MCP App server tools (window.__amMcp),
// `am serve` / broker HTTP state (body[data-am-save], body[data-am-broker]), and browser localStorage.
// Not a module: compose.js places it inside the runtime closure.
function createStateSync({ storeKey, section }) {
  const mcp = window.__amMcp;
  const serve = (() => {
    const { amSave: save, amState: state } = document.body?.dataset ?? {};
    if (!save) return null;
    try {
      return { save, restored: state ? JSON.parse(state) : null };
    } catch {
      return { save, restored: null };
    }
  })();
  const broker = (() => {
    const raw = document.body?.dataset?.amBroker;
    if (!raw) return null;
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' && typeof parsed.submit === 'string' && parsed.submit.trim() ? parsed : null;
    } catch {
      return null;
    }
  })();
  let saveTimer = null;
  let pendingPatch = null;
  const sendSave = (patch) => {
    if (mcp?.saveState) {
      if (mcp.restored && typeof mcp.restored === 'object') Object.assign(mcp.restored, patch);
      Promise.resolve(mcp.saveState(patch)).catch(() => {});
      return;
    }
    if (serve?.save) {
      fetch(serve.save, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(patch), keepalive: true })
        .catch(() => {});
    }
  };
  const saveSoon = (patch, immediate = false) => {
    if (!mcp?.saveState && !serve?.save) return;
    if (immediate) {
      clearTimeout(saveTimer);
      pendingPatch = null;
      sendSave(patch);
      return;
    }
    clearTimeout(saveTimer);
    pendingPatch = { ...(pendingPatch ?? {}), ...patch };
    saveTimer = setTimeout(() => {
      const next = pendingPatch;
      pendingPatch = null;
      if (next) sendSave(next);
    }, 400);
  };
  const flushSave = () => {
    if (!pendingPatch) return;
    clearTimeout(saveTimer);
    const next = pendingPatch;
    pendingPatch = null;
    sendSave(next);
  };
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') flushSave();
  });
  window.addEventListener('pagehide', flushSave);

  return {
    mcp,
    serve,
    broker,
    load() {
      if (mcp?.restored?.[section] !== undefined) return mcp.restored[section];
      if (serve?.restored?.[section] !== undefined) return serve.restored[section];
      try {
        return JSON.parse(localStorage.getItem(storeKey));
      } catch {
        return null;
      }
    },
    saveLocal(value, removeWhenEmpty = false) {
      try {
        if (removeWhenEmpty) localStorage.removeItem(storeKey);
        else localStorage.setItem(storeKey, JSON.stringify(value));
      } catch {
        // Storage may be off (private window, file:// policy, MCP App sandbox).
      }
    },
    saveRemote(patch, { immediate = false } = {}) {
      saveSoon(patch, immediate);
    },
    flush: flushSave,
  };
}
