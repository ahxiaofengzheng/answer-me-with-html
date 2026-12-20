// Target harness session helpers for broker-backed browser delivery (src/runtime/reply.js).
// A plain ES module for tests; the page gets it with its `export` keyword dropped (src/runtime/compose.js).

export function createMessageId(cryptoObj = globalThis.crypto) {
  if (typeof cryptoObj?.randomUUID === 'function') {
    const id = cryptoObj.randomUUID();
    if (id) return id;
  }
  return `msg-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

export function parseTargetsEvent(raw) {
  let data = raw;
  if (typeof raw === 'string') {
    try {
      data = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
  const originSessionId = typeof data.originSessionId === 'string' && data.originSessionId.trim()
    ? data.originSessionId
    : null;
  const sessions = Array.isArray(data.sessions)
    ? data.sessions.filter((s) => s && typeof s === 'object' && typeof s.sessionId === 'string' && s.sessionId.trim())
    : [];
  return { originSessionId, sessions };
}

export function reconcileTargets({
  sessions = [],
  originSessionId = null,
  originLabel = null,
  selectedId = null,
  knownLabels = {},
} = {}) {
  const nextLabels = { ...(knownLabels && typeof knownLabels === 'object' ? knownLabels : {}) };
  const originId = typeof originSessionId === 'string' && originSessionId.trim() ? originSessionId : null;
  if (originId) {
    nextLabels[originId] = (typeof originLabel === 'string' && originLabel.trim())
      ? originLabel
      : (nextLabels[originId] || originId);
  }

  const options = [];
  const seen = new Set();
  for (const s of Array.isArray(sessions) ? sessions : []) {
    if (!s || typeof s !== 'object' || typeof s.sessionId !== 'string' || !s.sessionId.trim()) continue;
    if (seen.has(s.sessionId)) continue;
    seen.add(s.sessionId);
    const label = (typeof s.label === 'string' && s.label.trim()) ? s.label : (nextLabels[s.sessionId] || s.sessionId);
    nextLabels[s.sessionId] = label;
    options.push({
      sessionId: s.sessionId,
      label,
      online: true,
      isOrigin: s.sessionId === originId,
    });
  }

  const preferredId = typeof selectedId === 'string' && selectedId.trim()
    ? selectedId
    : originId;

  const ensureOfflineOption = (id, isOrigin) => {
    if (!id || seen.has(id)) return;
    seen.add(id);
    const label = nextLabels[id] || (isOrigin && originLabel ? originLabel : id);
    nextLabels[id] = label;
    options.unshift({
      sessionId: id,
      label,
      online: false,
      isOrigin,
    });
  };

  if (preferredId && !seen.has(preferredId)) {
    ensureOfflineOption(preferredId, preferredId === originId);
  }
  if (originId && originId !== preferredId && !seen.has(originId)) {
    ensureOfflineOption(originId, true);
  }

  const resolvedId = preferredId || options[0]?.sessionId || '';
  const selectedOption = options.find((o) => o.sessionId === resolvedId) ?? null;
  return {
    selectedId: resolvedId,
    selectedOnline: Boolean(selectedOption?.online),
    options,
    knownLabels: nextLabels,
  };
}

export function formatTargetOptionLabel(option, offlineTag = 'offline') {
  if (!option) return '';
  return option.online ? option.label : `${option.label} (${offlineTag})`;
}

export function buildDeliverRequest({
  targetSessionId,
  messageId,
  kind,
  markdown,
  panelId,
  pageId,
} = {}) {
  const payload = {
    targetSessionId,
    messageId,
    kind,
  };
  if (pageId !== undefined && pageId !== null) payload.pageId = pageId;
  if (panelId !== undefined && panelId !== null) payload.panelId = panelId;
  if (kind !== 'done') payload.markdown = typeof markdown === 'string' ? markdown : String(markdown ?? '');
  return payload;
}

export function createDeliveryError(status, data) {
  const code = (data && typeof data.error === 'string' && data.error.trim())
    ? data.error
    : (status === 409 ? 'session_offline' : 'send_failed');
  const err = new Error(code);
  err.status = status;
  err.code = code;
  err.sessions = Array.isArray(data?.sessions) ? data.sessions : null;
  return err;
}

export function isOfflineError(err) {
  return err?.code === 'session_offline' || err?.status === 409;
}
