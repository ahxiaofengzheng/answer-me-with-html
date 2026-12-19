// Pending vs already-sent feedback tracking for direct MCP sending (src/runtime/reply.js).
// A plain ES module for tests; the page gets it with its `export` keyword dropped (src/runtime/compose.js).

export function normalizeSent(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const comments = {};
  if (src.comments && typeof src.comments === 'object') {
    for (const [k, v] of Object.entries(src.comments)) {
      if (typeof v === 'string' && v.trim()) comments[k] = v;
    }
  }
  const asks = {};
  if (src.asks && typeof src.asks === 'object') {
    for (const [k, v] of Object.entries(src.asks)) {
      if (v && typeof v === 'object' && Array.isArray(v.picked)) {
        asks[k] = { touched: Boolean(v.touched), picked: v.picked.map(String) };
      }
    }
  }
  const remarks = {};
  if (src.remarks && typeof src.remarks === 'object') {
    for (const [k, v] of Object.entries(src.remarks)) {
      if (typeof v === 'string') remarks[k] = v;
    }
  }
  return { comments, asks, remarks };
}

export function remarkSignature(mark) {
  return `${mark?.kind ?? ''}\0${mark?.note ?? ''}`;
}

export function remarkKey(mark) {
  return mark?.id ?? `${mark?.panel ?? ''}\0${mark?.quote ?? ''}`;
}

const samePicked = (a = [], b = []) => a.length === b.length && a.every((v, i) => v === b[i]);

export function computePending({ decisions = [], comments = [], remarks = [], sent = normalizeSent() }) {
  const norm = normalizeSent(sent);
  const written = comments.filter((c) => c.text.trim());
  const pendingComments = written.filter((c) => c.text !== (norm.comments[c.panel] ?? ''));
  const pendingRemarks = remarks.filter((r) => remarkSignature(r) !== (norm.remarks[remarkKey(r)] ?? ''));
  const touchedChanged = decisions.some((d) => {
    if (!d.touched) return false;
    const prev = norm.asks[d.question];
    return !prev || !prev.touched || !samePicked(d.picked, prev.picked);
  });
  const hasBatchTrigger = touchedChanged || pendingComments.length > 0 || pendingRemarks.length > 0;
  const pendingDecisions = hasBatchTrigger
    ? decisions.filter((d) => {
      const prev = norm.asks[d.question];
      if (!prev) return true;
      if (!d.touched) return false;
      return !prev.touched || !samePicked(d.picked, prev.picked);
    })
    : [];
  const hasPending = pendingDecisions.length > 0 || pendingComments.length > 0 || pendingRemarks.length > 0;
  const hasAny = decisions.some((d) => d.touched) || written.length > 0 || remarks.length > 0;
  return { decisions: pendingDecisions, comments: pendingComments, remarks: pendingRemarks, hasPending, hasAny };
}

export function markSentState(sent, { decisions = [], comments = [], remarks = [] } = {}) {
  const next = normalizeSent(sent);
  for (const c of comments) {
    if (c?.panel && c.text?.trim()) next.comments[c.panel] = c.text;
  }
  for (const d of decisions) {
    if (d?.question) next.asks[d.question] = { touched: Boolean(d.touched), picked: [...(d.picked ?? [])] };
  }
  for (const r of remarks) {
    next.remarks[remarkKey(r)] = remarkSignature(r);
  }
  return next;
}
