// Answer on the page: every panel gets a Comment box, and the Reply button collects the ask answers, the comments and the remarks
// into one Markdown reply (replyText) to copy back to the agent, or send directly via window.__amMcp (MCP App) or the local broker (body[data-am-broker]).
// Answers, comments and sent snapshots stay in localStorage, serve-state, or MCP server state across reloads.
// The remark script (remark.js) adds the blocks the reader marked, through window.__amRemarkData, and tells this script about a change
// with an "am-remark-change" event on the document.
// The Reply sheet shows the reply drawn (replyViewHtml) with the Markdown that Copy copies under a fold. Once the reader has given any
// input, a bar at the bottom of the page shows the counts and sends/copies the reply in one click, so there is no trip to the top-right button.
const replyBtn = document.querySelector('[data-am="reply"]');
const COMMENT_ICON = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"></path></svg>';
if (replyBtn) {
  const ui = JSON.parse(replyBtn.dataset.ui);
  const sync = createStateSync({ storeKey: `am-reply:${location.pathname}`, section: 'reply' });
  const mcp = sync.mcp;
  const broker = sync.broker;
  const useMcpSend = Boolean(mcp?.canSend);
  const brokerDelivery = Boolean(broker?.submit) && !useMcpSend;
  const canSend = useMcpSend || brokerDelivery;
  const persistSent = Boolean(mcp || broker?.submit);
  // A preview may draw a mock panel; it gets no comment box and cannot shadow the real panel's id.
  const panels = [...document.querySelectorAll('.am-panel')].filter((panel) => !panel.closest('.am-ask-preview'));
  // An ask inside a preview is part of the drawing, not a decision of the page.
  const asks = [...document.querySelectorAll('.am-ask')].filter((a) => !a.closest('.am-ask-preview'));
  // Answers are saved by question text, so they still match after am patch has renumbered the asks.
  // Page text without the word joiners a right-to-left page puts after a Hebrew prefix hyphen (src/bidi.js): the reply and the saved
  // answers hold the text as the draft wrote it, a formula too (src/runtime/math-text.js).
  const WJ = new RegExp(String.fromCharCode(0x2060), 'g');
  const textOf = (el) => el && textWithMath(el).replace(WJ, '').trim();
  const keyOf = (ask) => textOf(ask.querySelector('legend')) ?? ask.dataset.ask;
  const touched = new Set();
  const boxes = new Map();
  const panelControllers = new Map();
  const panelSyncs = [];
  const panelErrorClearers = [];
  const panelResetters = [];
  // The bar is built below with the sheet; the handlers that change the counts only call this.
  let refreshBar = () => {};
  let resetDone = () => {};
  let resetBatchError = () => {};
  let resetClear = () => {};
  // The textarea a failed copy keeps selected, so the reader can still use the keyboard shortcut.
  let stuck = null;

  const saved = sync.load() || {};
  let sent = normalizeSent(mcp?.restored?.sent ?? sync.serve?.restored?.sent ?? saved.sent);
  let sendingAll = false;
  let batchQueued = false;
  let batchError = '';
  let batchFailTimer = null;
  let sendingDone = false;
  let doneMarked = false;
  let doneError = '';
  let doneFailTimer = null;
  let doneBtn = null;

  let lastSessions = [];
  let targetsLoaded = false;
  const targetSelects = [];
  let targetState = brokerDelivery
    ? reconcileTargets({
      sessions: [],
      originSessionId: broker.originSessionId ?? null,
      originLabel: broker.originLabel ?? null,
      selectedId: broker.originSessionId ?? null,
      knownLabels: {},
    })
    : { selectedId: '', selectedOnline: false, options: [], knownLabels: {} };

  const renderTargetSelects = () => {
    if (!brokerDelivery) return;
    for (const sel of targetSelects) {
      sel.replaceChildren();
      if (!targetState.options.length) {
        const emptyOpt = Object.assign(document.createElement('option'), { value: '', textContent: ui.noTargets });
        sel.append(emptyOpt);
        sel.disabled = true;
        sel.value = '';
        sel.classList.remove('is-offline');
        continue;
      }
      sel.disabled = false;
      for (const opt of targetState.options) {
        const optEl = Object.assign(document.createElement('option'), {
          value: opt.sessionId,
          textContent: targetsLoaded ? formatTargetOptionLabel(opt) : opt.label,
        });
        optEl.dataset.online = String(Boolean(opt.online));
        sel.append(optEl);
      }
      sel.value = targetState.selectedId;
      sel.classList.toggle('is-offline', targetsLoaded && !targetState.selectedOnline);
    }
  };

  const applyTargets = (sessions) => {
    if (!brokerDelivery || !Array.isArray(sessions)) return;
    lastSessions = sessions;
    targetsLoaded = true;
    targetState = reconcileTargets({
      sessions,
      originSessionId: broker.originSessionId ?? null,
      originLabel: broker.originLabel ?? null,
      selectedId: targetState.selectedId,
      knownLabels: targetState.knownLabels,
    });
    renderTargetSelects();
  };

  const onTargetChange = (nextId) => {
    if (!brokerDelivery) return;
    targetState = reconcileTargets({
      sessions: lastSessions,
      originSessionId: broker.originSessionId ?? null,
      originLabel: broker.originLabel ?? null,
      selectedId: nextId,
      knownLabels: targetState.knownLabels,
    });
    resetBatchError();
    for (const clear of panelErrorClearers) clear();
    resetDone();
    resetClear();
    renderTargetSelects();
    refreshBar();
  };

  const makeTargetControl = (idSuffix) => {
    const wrap = Object.assign(document.createElement('span'), { className: 'am-target-wrap' });
    const label = Object.assign(document.createElement('label'), { className: 'am-target-label', textContent: ui.sendTo });
    const select = Object.assign(document.createElement('select'), { className: 'am-target-select', id: `am-target-${idSuffix}` });
    label.htmlFor = select.id;
    select.setAttribute('aria-label', ui.sendTo);
    select.addEventListener('change', () => onTargetChange(select.value));
    wrap.append(label, select);
    targetSelects.push(select);
    return wrap;
  };

  const deliverReply = async ({ kind, markdown, panelId }) => {
    if (useMcpSend) {
      await mcp.sendMessage(markdown);
      return { ok: true };
    }
    if (!brokerDelivery) throw createDeliveryError(0, { error: 'send_failed' });
    if (!targetState.selectedId) {
      throw createDeliveryError(409, { error: 'session_offline', sessions: lastSessions });
    }
    const payload = buildDeliverRequest({
      targetSessionId: targetState.selectedId,
      messageId: createMessageId(),
      kind,
      markdown,
      panelId,
      pageId: broker.pageId,
    });
    const res = await fetch(broker.submit, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    });
    let data = null;
    try {
      data = await res.json();
    } catch {
      data = null;
    }
    if (Array.isArray(data?.sessions)) applyTargets(data.sessions);
    if (!res.ok || !data?.ok) throw createDeliveryError(res.status, data);
    return data;
  };

  // A preview can hold a mock form; those controls are a picture, not the reader's answer.
  const inputsOf = (ask) => [...ask.querySelectorAll('input')].filter((i) => !i.closest('.am-ask-preview'));
  const picked = (ask) => inputsOf(ask).filter((i) => i.checked).map((i) => i.value);
  const panelOf = (el) => {
    const panel = el.closest('.am-panel');
    return { id: panel?.id.replace(/^panel-/, '') ?? '', title: textOf(panel?.querySelector('.am-panel-head h2')) ?? '' };
  };

  const save = ({ immediate = false } = {}) => {
    const state = {
      asks: Object.fromEntries(asks.map((a) => [keyOf(a), { picked: picked(a), touched: touched.has(a) }])),
      comments: Object.fromEntries([...boxes].map(([id, box]) => [id, box.value]).filter(([, text]) => text.trim())),
    };
    sync.saveLocal(persistSent ? { ...state, sent } : state);
    sync.saveRemote(persistSent ? { reply: state, sent } : { reply: state }, { immediate });
  };

  for (const ask of asks) {
    const inputs = inputsOf(ask);
    const state = saved.asks?.[keyOf(ask)];
    // A saved answer applies only while every picked option still exists on the page, and only if the reader clicked: older versions started
    // with the suggestion selected and saved it untouched, and that state must come back unselected.
    if (state?.touched && Array.isArray(state.picked) && state.picked.every((v) => inputs.some((i) => i.value === v))) {
      for (const input of inputs) input.checked = state.picked.includes(input.value);
      touched.add(ask);
    }
    // A click counts even on the option that is already picked: the reader confirms the suggestion.
    const answer = (e) => {
      if (e?.target?.closest?.('.am-ask-preview')) return;
      touched.add(ask);
      batchQueued = false;
      resetClear();
      if (doneMarked) resetDone();
      save();
      refreshBar();
    };
    ask.addEventListener('change', answer);
    ask.addEventListener('click', (e) => { if (e.target.matches('input')) answer(e); });
    // In cards the whole card looks clickable, so a click on its preview picks the option too. A control in the drawing is not the answer; an image with the viewer opens the viewer instead.
    ask.addEventListener('click', (e) => {
      if (!ask.classList.contains('am-ask--cards')) return;
      if (!e.target.closest?.('.am-ask-preview') || e.target.closest('input, button, a, select, textarea, summary, label')) return;
      const input = e.target.closest('.am-ask-card')?.querySelector('input');
      if (!input) return;
      const wasPicked = input.checked;
      input.click();
      // A radio that is already on sends no change event, and the click still confirms the suggestion.
      if (wasPicked && input.type === 'radio') answer();
    });
  }

  const collectData = () => {
    const decisions = asks.map((ask) => ({
      panel: panelOf(ask).id,
      question: textOf(ask.querySelector('legend')) ?? '',
      picked: picked(ask),
      suggested: inputsOf(ask).filter((i) => i.hasAttribute('data-suggested')).map((i) => i.value),
      touched: touched.has(ask),
    }));
    const comments = [...boxes].map(([id, box]) => ({ panel: id, title: panelOf(box).title, text: box.value }));
    const remarks = window.__amRemarkData?.() ?? [];
    return { decisions, comments, remarks };
  };

  const formatReply = ({ decisions, comments, remarks }) => {
    const title = textOf(document.querySelector('.am-head h1')) ?? document.title;
    return replyText({ title, decisions, comments, remarks, ui, rtl: document.documentElement.dir === 'rtl' });
  };

  const compose = () => {
    const { decisions, comments, remarks } = collectData();
    const empty = !decisions.length && !comments.some((c) => c.text.trim()) && !remarks.length;
    return empty ? '' : formatReply({ decisions, comments, remarks });
  };

  const composePending = () => {
    const pending = computePending({ ...collectData(), sent });
    return { pending, text: pending.hasPending ? formatReply(pending) : '' };
  };

  for (const panel of panels) {
    const id = panel.id.replace(/^panel-/, '');
    // An icon only: narrow panels have no room for a word next to the title.
    const btn = Object.assign(document.createElement('button'), { type: 'button', className: 'am-comment-btn', title: ui.comment, innerHTML: COMMENT_ICON });
    btn.setAttribute('aria-label', `${ui.comment} ${id}`);
    btn.setAttribute('aria-expanded', 'false');
    const wrap = Object.assign(document.createElement('div'), { className: 'am-comment', hidden: true });
    let sendingOne = false;
    let panelQueued = false;
    let panelError = '';
    let failTimer = null;
    const actions = Object.assign(document.createElement('div'), { className: 'am-comment-actions', hidden: !canSend });
    const status = Object.assign(document.createElement('span'), { className: 'am-comment-status' });
    status.setAttribute('aria-live', 'polite');
    const sendOne = Object.assign(document.createElement('button'), { type: 'button', className: 'am-btn am-btn--send-one', textContent: ui.send });
    actions.append(status, sendOne);
    const editor = createCommentEditor({
      placeholder: ui.commentHint,
      ariaLabel: `${ui.comment} ${id}`,
      removeLabel: ui.removeQuote,
      initialValue: saved.comments?.[id] ?? '',
      onCtrlEnter: () => {
        if (canSend && !sendOne.disabled) sendOne.click();
      },
    });
    const box = editor.element;
    wrap.append(box, actions);

    const syncPanel = (queuedPanelIds) => {
      if (queuedPanelIds?.has?.(id)) panelQueued = true;
      const hasText = Boolean(box.value.trim());
      const isSent = hasText && box.value === (sent.comments[id] ?? '');
      sendOne.disabled = sendingOne || !hasText || isSent;
      status.textContent = panelError || (isSent ? (panelQueued ? ui.sentQueued : ui.sent) : '');
      status.classList.toggle('is-sent', !panelError && isSent && !panelQueued);
      status.classList.toggle('is-queued', !panelError && isSent && panelQueued);
      status.classList.toggle('is-error', Boolean(panelError));
    };
    const clearPanelError = () => {
      clearTimeout(failTimer);
      panelError = '';
      panelQueued = false;
      if (!sendingOne) sendOne.textContent = ui.send;
      syncPanel();
    };
    const show = (open) => {
      wrap.hidden = !open;
      btn.setAttribute('aria-expanded', String(open));
    };
    const resetPanel = () => {
      clearTimeout(failTimer);
      panelError = '';
      panelQueued = false;
      box.value = '';
      btn.classList.remove('am-comment-btn--on');
      show(Boolean(ui.commentsOpen));
      if (!sendingOne) sendOne.textContent = ui.send;
      syncPanel();
    };
    panelSyncs.push(syncPanel);
    panelErrorClearers.push(clearPanelError);
    panelResetters.push(resetPanel);

    btn.addEventListener('click', () => {
      show(wrap.hidden);
      if (!wrap.hidden) editor.focus();
    });
    box.addEventListener('input', () => {
      if (!box.value.trim() && sent.comments[id]) delete sent.comments[id];
      if (box.value !== (sent.comments[id] ?? '')) panelQueued = false;
      batchQueued = false;
      resetClear();
      if (panelError) {
        clearTimeout(failTimer);
        panelError = '';
        sendOne.textContent = ui.send;
      }
      if (doneMarked) resetDone();
      btn.classList.toggle('am-comment-btn--on', Boolean(box.value.trim()));
      syncPanel();
      save();
      refreshBar();
    });
    sendOne.addEventListener('click', async () => {
      if (!canSend || sendingOne || !box.value.trim()) return;
      clearTimeout(failTimer);
      panelError = '';
      sendingOne = true;
      sendOne.textContent = ui.sending;
      syncPanel();
      try {
        const msg = formatReply({ decisions: [], comments: [{ panel: id, title: panelOf(box).title, text: box.value }], remarks: [] });
        const delivery = await deliverReply({ kind: 'panel', markdown: msg, panelId: id });
        panelQueued = delivery?.status === 'queued';
        sent = markSentState(sent, { comments: [{ panel: id, text: box.value }] });
        save({ immediate: true });
        sendOne.textContent = ui.send;
      } catch (err) {
        panelQueued = false;
        const errText = isOfflineError(err) ? ui.targetOffline : ui.sendFailed;
        panelError = errText;
        sendOne.textContent = errText;
        failTimer = setTimeout(() => {
          panelError = '';
          sendOne.textContent = ui.send;
          syncPanel();
        }, 3000);
      } finally {
        sendingOne = false;
        syncPanel();
        refreshBar();
      }
    });

    btn.classList.toggle('am-comment-btn--on', Boolean(box.value.trim()));
    syncPanel();
    if (ui.commentsOpen || box.value.trim()) show(true);
    (panel.querySelector('.am-panel-head') ?? panel).append(btn);
    panel.append(wrap);
    boxes.set(id, box);
    panelControllers.set(id, { show, editor, box });
  }

  // Floating selection-quote popover: click-only (no global shortcut) so it never competes with host or browser keybindings.
  const POP_QUOTE_SVG = '<svg width="12" height="12" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M6.7 3.2L5.9 2.2C3.3 3.8 2 6.2 2 9.1c0 2.3 1.2 3.9 3 3.9 1.3 0 2.3-1 2.3-2.3S6.3 8.4 5 8.4c-.3 0-.6.05-.9.15.3-1.9 1.2-3.6 2.6-5.35zm7.2 0l-.8-1c-2.6 1.6-3.9 4-3.9 6.9 0 2.3 1.2 3.9 3 3.9 1.3 0 2.3-1 2.3-2.3s-1-2.3-2.3-2.3c-.3 0-.6.05-.9.15.3-1.9 1.2-3.6 2.6-5.35z"/></svg>';
  const quotePop = Object.assign(document.createElement('div'), { className: 'am-quote-pop', hidden: true });
  quotePop.setAttribute('role', 'toolbar');
  quotePop.setAttribute('aria-label', ui.quote);
  quotePop.dataset.exportSkip = '';
  const quoteBtn = Object.assign(document.createElement('button'), { type: 'button', className: 'am-quote-pop-btn' });
  quoteBtn.innerHTML = `${POP_QUOTE_SVG}<span></span>`;
  quoteBtn.querySelector('span').textContent = ui.quote;
  quoteBtn.setAttribute('aria-label', ui.quote);
  quotePop.append(quoteBtn);
  document.body.append(quotePop);

  const realPanelOf = (node) => {
    let cur = node?.nodeType === 3 ? node.parentElement : node;
    while (cur) {
      const panel = cur.closest?.('.am-panel');
      if (!panel) return null;
      if (panels.includes(panel)) return panel;
      cur = panel.parentElement;
    }
    return null;
  };

  const EXCLUDED_SEL = '.am-comment, .am-comment-btn, .am-quote-pop, .am-remark-pop, input, textarea, select, [contenteditable="true"], [contenteditable=""]';
  const SKIP_NODE_SEL = '.am-comment, .am-comment-btn, .am-mark-note, .am-code-copy, .am-diagram-expand, .am-dd-toolbar, button, script, style';
  const BLOCK_TEXT_SEL = 'p, li, h1, h2, h3, h4, h5, h6, blockquote, pre, tr, dt, dd, figure, div.am-math-block, .am-callout, .am-tl-item, .am-annot, .am-lim, .am-codeblock, .am-ln, .am-dd-node, .am-dd-card, .am-dd-detail, .am-dd-stage, .am-dd-lane, .am-dd-row, .am-dd-zone, .am-dd-legend-item';
  const CELL_TEXT_SEL = 'td, th, .am-kv-cell, .am-timeline--h .am-tl-when, .am-timeline--h .am-tl-title, .am-dd-edge-label, .am-dd-node-tag, .am-dd-node-title, .am-dd-node-sub, .am-dd-tag, .am-dd-cell';

  const extractRangeText = (range, panel) => {
    const out = [];
    const textSoFar = () => out.join('');
    const endsWith = (ch) => {
      const s = textSoFar();
      return s.endsWith(ch);
    };
    const trimEndSpace = () => {
      while (out.length && /^[ \t]+$/.test(out[out.length - 1])) out.pop();
      if (out.length) out[out.length - 1] = out[out.length - 1].replace(/[ \t]+$/, '');
    };
    const walk = (node) => {
      if (!node) return;
      if (node.nodeType === 3) {
        let intersects = false;
        try { intersects = range.intersectsNode(node); } catch { intersects = false; }
        if (!intersects) return;
        const start = node === range.startContainer ? range.startOffset : 0;
        const end = node === range.endContainer ? range.endOffset : node.data.length;
        let piece = node.data.slice(start, end).replace(WJ, '');
        if (!piece) return;
        if (/^[ \t]*\n[\s]*$/.test(piece) && !node.parentElement?.closest('pre, .am-code')) {
          if (!out.length || endsWith('\n') || endsWith(' ')) return;
          piece = ' ';
        }
        out.push(piece);
        return;
      }
      if (node.nodeType !== 1) return;
      if (node.matches?.(SKIP_NODE_SEL)) return;
      let intersects = false;
      try { intersects = range.intersectsNode(node); } catch { intersects = false; }
      if (!intersects) return;
      if (node.hasAttribute?.('data-am-tex')) {
        const tex = node.getAttribute('data-am-tex');
        if (tex) out.push(tex);
        return;
      }
      if (node.tagName === 'BR') {
        out.push('\n');
        return;
      }
      const isBlock = node !== panel && node.matches?.(BLOCK_TEXT_SEL);
      const isCell = !isBlock && node !== panel && node.matches?.(CELL_TEXT_SEL);
      if (isBlock && out.length && !endsWith('\n')) {
        trimEndSpace();
        if (out.length && !endsWith('\n')) out.push('\n');
      } else if (isCell && out.length && !endsWith(' ') && !endsWith('\n')) {
        out.push(' ');
      }
      for (const child of node.childNodes) walk(child);
      if (isBlock && out.length && !endsWith('\n')) {
        trimEndSpace();
        if (out.length && !endsWith('\n')) out.push('\n');
      }
    };
    walk(panel);
    const normalized = out.join('').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
    return normalized || null;
  };

  const selectionTarget = () => {
    const sel = window.getSelection?.();
    if (!sel || !sel.rangeCount || sel.isCollapsed) return null;
    const range = sel.getRangeAt(0);
    const sEl = range.startContainer.nodeType === 3 ? range.startContainer.parentElement : range.startContainer;
    const eEl = range.endContainer.nodeType === 3 ? range.endContainer.parentElement : range.endContainer;
    if (!sEl || !eEl || sEl.closest(EXCLUDED_SEL) || eEl.closest(EXCLUDED_SEL)) return null;
    const panel = realPanelOf(sEl);
    if (!panel || panel !== realPanelOf(eEl)) return null;
    const id = panel.id.replace(/^panel-/, '');
    if (!panelControllers.has(id)) return null;
    const text = extractRangeText(range, panel);
    if (!text) return null;
    return { id, text, range };
  };

  let pendingQuote = null;
  let quoteTimer = null;
  let quoteDragging = false;
  let quoteScrollRaf = 0;

  const hideQuotePop = () => {
    clearTimeout(quoteTimer);
    quoteTimer = null;
    cancelAnimationFrame(quoteScrollRaf);
    quoteScrollRaf = 0;
    pendingQuote = null;
    quotePop.hidden = true;
  };

  const placeQuotePop = (range) => {
    const rects = [...(range.getClientRects?.() ?? [])].filter((r) => r.width > 0 || r.height > 0);
    const rect = rects.length ? rects[rects.length - 1] : range.getBoundingClientRect?.();
    if (!rect || (rect.width === 0 && rect.height === 0)) return false;
    if (rect.bottom < 0 || rect.top > window.innerHeight) return false;
    quotePop.hidden = false;
    const w = quotePop.offsetWidth || 84;
    const h = quotePop.offsetHeight || 30;
    const desiredX = rect.right - w / 2;
    const left = Math.max(8, Math.min(desiredX, window.innerWidth - w - 8));
    const below = rect.bottom + 6 + h <= window.innerHeight - 8;
    const top = below ? rect.bottom + 6 : Math.max(8, rect.top - h - 6);
    quotePop.style.left = `${Math.round(left)}px`;
    quotePop.style.top = `${Math.round(top)}px`;
    return true;
  };

  const refreshQuotePop = () => {
    const hit = selectionTarget();
    if (!hit) {
      hideQuotePop();
      return;
    }
    pendingQuote = { id: hit.id, text: hit.text };
    if (!placeQuotePop(hit.range)) hideQuotePop();
  };

  const scheduleQuotePop = (delay = 0) => {
    clearTimeout(quoteTimer);
    quoteTimer = setTimeout(refreshQuotePop, delay);
  };

  quotePop.addEventListener('pointerdown', (e) => e.preventDefault());
  quotePop.addEventListener('mousedown', (e) => e.preventDefault());
  quoteBtn.addEventListener('click', () => {
    const target = selectionTarget() ?? pendingQuote;
    if (!target) {
      hideQuotePop();
      return;
    }
    const ctrl = panelControllers.get(target.id);
    if (!ctrl) {
      hideQuotePop();
      return;
    }
    ctrl.show(true);
    ctrl.editor.insertQuote(target.text);
    window.getSelection?.()?.removeAllRanges();
    hideQuotePop();
    ctrl.editor.focus();
    ctrl.box.scrollIntoView?.({ block: 'nearest' });
  });

  document.addEventListener('pointerdown', (e) => {
    if (quotePop.contains(e.target)) return;
    quoteDragging = true;
    hideQuotePop();
  });
  document.addEventListener('pointerup', () => {
    if (!quoteDragging) return;
    quoteDragging = false;
    scheduleQuotePop(0);
  });
  document.addEventListener('mouseup', () => {
    quoteDragging = false;
    scheduleQuotePop(0);
  });
  document.addEventListener('keyup', (e) => {
    if (e.key === 'Escape') {
      hideQuotePop();
      return;
    }
    if (e.shiftKey || e.key.startsWith('Arrow')) scheduleQuotePop(20);
  });
  document.addEventListener('selectionchange', () => {
    if (!quoteDragging) scheduleQuotePop(120);
  });
  window.addEventListener('resize', hideQuotePop);
  document.addEventListener('scroll', () => {
    if (quotePop.hidden || quoteScrollRaf) return;
    quoteScrollRaf = requestAnimationFrame(() => {
      quoteScrollRaf = 0;
      refreshQuotePop();
    });
  }, true);

  const sheet = document.createElement('dialog');
  sheet.className = 'am-reply';
  sheet.setAttribute('aria-label', ui.title);
  sheet.innerHTML = '<div class="am-reply-head"><strong></strong><span></span></div><div class="am-reply-view" tabindex="0"></div><details class="am-reply-raw"><summary></summary><textarea readonly rows="10"></textarea></details><div class="am-reply-actions"><button type="button" class="am-btn am-btn--reply" data-act="send-all"></button><button type="button" class="am-btn" data-act="copy"></button><button type="button" class="am-btn" data-act="close"></button></div>';
  sheet.querySelector('strong').textContent = ui.title;
  sheet.querySelector('span').textContent = useMcpSend ? ui.hintMcp : (brokerDelivery ? ui.hintBroker : ui.hint);
  sheet.querySelector('summary').textContent = ui.raw;
  const view = sheet.querySelector('.am-reply-view');
  const raw = sheet.querySelector('details');
  const text = sheet.querySelector('textarea');
  const sheetActions = sheet.querySelector('.am-reply-actions');
  const sendAll = sheet.querySelector('[data-act="send-all"]');
  const copy = sheet.querySelector('[data-act="copy"]');
  const close = sheet.querySelector('[data-act="close"]');
  if (brokerDelivery) sheetActions.prepend(makeTargetControl('sheet'));
  sendAll.textContent = ui.sendAll;
  sendAll.hidden = !canSend;
  if (!canSend) copy.className = 'am-btn am-btn--reply';
  copy.textContent = ui.copy;
  close.textContent = ui.close;
  document.body.append(sheet);

  // The text goes through the clipboard API; a page the browser treats as insecure (file://) falls back to selecting a temporary
  // textarea, because the sheet's own textarea can sit inside a closed fold, where it cannot be selected.
  // That fallback reports whether it worked. When it does not, the text stays selected (so Cmd/Ctrl+C still copies it) and the
  // button says what to do instead of showing the "Copied ✓" label the reader cannot trust.
  const copyText = async (str, btn) => {
    stuck?.remove();
    stuck = null;
    try {
      await navigator.clipboard.writeText(str);
      // The close_after_reply script (close-after-reply.js) closes the tab once the reply is on the clipboard.
      document.dispatchEvent(new Event('am-reply-copied'));
    } catch {
      const tmp = Object.assign(document.createElement('textarea'), { value: str });
      tmp.style.cssText = 'position:fixed;top:-100px;opacity:0';
      // Inside the sheet while it is open: while a modal dialog is open the rest of the document cannot take focus, so a textarea
      // in the body can be selected but not focused, and the keyboard shortcut the reader is told to press would copy nothing.
      // The bottom bar copies while the sheet is closed, and a closed dialog is not rendered, so there the textarea goes in the body.
      (sheet.open ? sheet : document.body).append(tmp);
      tmp.select();
      let copied = false;
      try {
        copied = document.execCommand('copy');
      } catch {
        copied = false;
      }
      if (!copied) {
        stuck = tmp;
        btn.textContent = ui.copyFailed;
        setTimeout(() => { btn.textContent = ui.copy; }, 3000);
        return;
      }
      tmp.remove();
    }
    btn.textContent = ui.done;
    setTimeout(() => { btn.textContent = ui.copy; }, 1400);
  };

  const open = () => {
    const full = compose();
    const pendingState = canSend ? composePending() : null;
    const shown = canSend ? (pendingState.text || full) : full;
    if (shown) view.innerHTML = replyViewHtml(shown);
    else view.textContent = ui.empty;
    view.scrollTop = 0;
    text.value = shown;
    raw.open = false;
    raw.hidden = !shown;
    copy.disabled = !shown;
    if (canSend) sendAll.disabled = sendingAll || !pendingState.pending.hasPending;
    if (sheet.showModal) sheet.showModal();
    else sheet.setAttribute('open', '');
    if (canSend) (pendingState.pending.hasPending ? sendAll : (shown ? copy : close)).focus();
    else (shown ? copy : close).focus();
  };
  replyBtn.addEventListener('click', open);
  close.addEventListener('click', () => (sheet.close ? sheet.close() : sheet.removeAttribute('open')));
  // A failed copy leaves the text selected for Cmd/Ctrl+C; closing the sheet drops that textarea.
  sheet.addEventListener('close', () => { stuck?.remove(); stuck = null; });
  copy.addEventListener('click', () => copyText(text.value, copy));

  const bar = Object.assign(document.createElement('div'), { className: 'am-reply-bar', hidden: true });
  bar.setAttribute('role', 'region');
  bar.setAttribute('aria-label', ui.title);
  const summary = Object.assign(document.createElement('span'), { className: 'am-reply-bar-count' });
  summary.setAttribute('aria-live', 'polite');
  const preview = Object.assign(document.createElement('button'), { type: 'button', className: 'am-btn', textContent: ui.preview });
  const barCopy = Object.assign(document.createElement('button'), { type: 'button', className: canSend ? 'am-btn' : 'am-btn am-btn--reply', textContent: ui.copy });
  const barClear = Object.assign(document.createElement('button'), { type: 'button', className: 'am-btn am-btn--reply-clear', textContent: ui.clearAll, hidden: true });
  const barSend = Object.assign(document.createElement('button'), { type: 'button', className: 'am-btn am-btn--reply', textContent: ui.sendAll, hidden: !canSend });
  preview.addEventListener('click', open);
  barCopy.addEventListener('click', () => copyText(canSend ? (composePending().text || compose()) : compose(), barCopy));

  let clearTimer = null;
  let clearArmed = false;
  const hasReplyInputs = () => touched.size > 0 || [...boxes.values()].some((box) => box.value.trim());
  const hasUnsentReplies = () => {
    if (!hasReplyInputs()) return false;
    if (!canSend) return true;
    const pending = computePending({ ...collectData(), sent });
    return pending.decisions.length > 0 || pending.comments.length > 0;
  };
  resetClear = () => {
    if (clearTimer !== null) clearTimeout(clearTimer);
    clearTimer = null;
    clearArmed = false;
    barClear.classList.remove('is-armed');
    barClear.textContent = ui.clearAll;
  };
  const clearAllReplies = () => {
    if (sendingAll) return;
    for (const ask of asks) {
      for (const input of inputsOf(ask)) input.checked = false;
    }
    touched.clear();
    for (const fn of panelResetters) fn();
    sent = normalizeSent({ remarks: sent.remarks });
    resetBatchError();
    resetDone();
    resetClear();
    if (sheet.open) sheet.close ? sheet.close() : sheet.removeAttribute('open');
    save({ immediate: true });
    refreshBar();
  };
  barClear.addEventListener('click', () => {
    if (sendingAll || !hasReplyInputs()) return;
    if (hasUnsentReplies() && !clearArmed) {
      clearArmed = true;
      barClear.classList.add('is-armed');
      barClear.textContent = ui.clearConfirm;
      clearTimer = setTimeout(resetClear, 4000);
      return;
    }
    clearAllReplies();
  });

  if (brokerDelivery) {
    doneBtn = Object.assign(document.createElement('button'), { type: 'button', className: 'am-btn am-btn--done', textContent: ui.doneReading });
    bar.append(makeTargetControl('bar'), summary, preview, barCopy, barClear, barSend, doneBtn);
    renderTargetSelects();
  } else {
    bar.append(summary, preview, barCopy, barClear, barSend);
  }
  document.body.append(bar);

  resetBatchError = () => {
    clearTimeout(batchFailTimer);
    batchFailTimer = null;
    batchQueued = false;
    batchError = '';
    if (!sendingAll) {
      barSend.textContent = ui.sendAll;
      sendAll.textContent = ui.sendAll;
    }
  };

  resetDone = () => {
    if (sendingDone) return;
    clearTimeout(doneFailTimer);
    doneFailTimer = null;
    doneError = '';
    doneMarked = false;
    if (doneBtn) {
      doneBtn.disabled = false;
      doneBtn.textContent = ui.doneReading;
      doneBtn.classList.remove('is-done', 'is-error');
    }
  };

  if (doneBtn) {
    doneBtn.addEventListener('click', async () => {
      if (!brokerDelivery || sendingDone || doneMarked) return;
      const reqTarget = broker?.submit ? targetState.selectedId : null;
      clearTimeout(doneFailTimer);
      doneFailTimer = null;
      doneError = '';
      sendingDone = true;
      doneBtn.disabled = true;
      doneBtn.textContent = ui.sending;
      doneBtn.classList.remove('is-error');
      let shouldResetAfterSwitch = false;
      try {
        await deliverReply({ kind: 'done' });
        if (!broker?.submit || targetState.selectedId === reqTarget) {
          doneMarked = true;
          doneBtn.disabled = true;
          doneBtn.textContent = ui.doneSent;
          doneBtn.classList.add('is-done');
        } else {
          shouldResetAfterSwitch = true;
        }
      } catch (err) {
        if (!broker?.submit || targetState.selectedId === reqTarget) {
          const errText = isOfflineError(err) ? ui.targetOffline : ui.sendFailed;
          doneError = errText;
          doneBtn.disabled = false;
          doneBtn.textContent = errText;
          doneBtn.classList.add('is-error');
          doneFailTimer = setTimeout(() => {
            doneFailTimer = null;
            doneError = '';
            if (!sendingDone && !doneMarked) {
              doneBtn.textContent = ui.doneReading;
              doneBtn.classList.remove('is-error');
            }
            refreshBar();
          }, 3000);
        } else {
          shouldResetAfterSwitch = true;
        }
      } finally {
        sendingDone = false;
        if (shouldResetAfterSwitch) resetDone();
        refreshBar();
      }
    });
  }

  const sendBatch = async (btn) => {
    if (!canSend || sendingAll) return;
    const { pending, text: msg } = composePending();
    if (!pending.hasPending) return;
    clearTimeout(batchFailTimer);
    batchFailTimer = null;
    batchError = '';
    sendingAll = true;
    btn.textContent = ui.sending;
    barSend.disabled = true;
    sendAll.disabled = true;
    try {
      const delivery = await deliverReply({ kind: 'batch', markdown: msg });
      batchQueued = delivery?.status === 'queued';
      const queuedIds = batchQueued ? new Set(pending.comments.map((c) => c.panel)) : null;
      sent = markSentState(sent, pending);
      save({ immediate: true });
      for (const fn of panelSyncs) fn(queuedIds);
      if (sheet.open) sheet.close ? sheet.close() : sheet.removeAttribute('open');
      barSend.textContent = ui.sendAll;
      sendAll.textContent = ui.sendAll;
    } catch (err) {
      batchQueued = false;
      const errText = isOfflineError(err) ? ui.targetOffline : ui.sendFailed;
      batchError = errText;
      btn.textContent = errText;
      batchFailTimer = setTimeout(() => {
        batchFailTimer = null;
        batchError = '';
        barSend.textContent = ui.sendAll;
        sendAll.textContent = ui.sendAll;
        refreshBar();
      }, 3000);
    } finally {
      sendingAll = false;
      refreshBar();
    }
  };
  barSend.addEventListener('click', () => sendBatch(barSend));
  sendAll.addEventListener('click', () => sendBatch(sendAll));

  if (brokerDelivery) {
    if (typeof EventSource === 'function' && broker.targetEvents) {
      try {
        const es = new EventSource(broker.targetEvents);
        es.addEventListener('targets', (ev) => {
          const parsed = parseTargetsEvent(ev?.data);
          if (parsed) applyTargets(parsed.sessions);
        });
        es.addEventListener('error', () => {
          // Browser EventSource retries automatically; ignore transient errors silently.
        });
      } catch {
        // Ignore in static or restricted contexts.
      }
    }
    if (broker.targets) {
      fetch(broker.targets)
        .then((res) => (res.ok ? res.json() : null))
        .then((data) => {
          if (targetsLoaded) return;
          const parsed = parseTargetsEvent(data);
          if (parsed) applyTargets(parsed.sessions);
        })
        .catch(() => {});
    }
  }

  // The bar shows only the counts that are above zero, and only once there is any input at all (or always in broker mode for target + Done).
  refreshBar = () => {
    const canClear = hasReplyInputs();
    barClear.hidden = !canClear;
    barClear.disabled = sendingAll;
    if (!canClear && clearArmed) resetClear();
    if (canSend) {
      const pending = computePending({ ...collectData(), sent });
      const counts = {
        answered: pending.decisions.filter((d) => d.touched).length,
        comments: pending.comments.length,
        remarks: pending.remarks.length,
      };
      const parts = Object.entries(counts).filter(([, n]) => n > 0).map(([kind, n]) => ui.count[kind].replace('{n}', n));
      if (pending.hasPending) {
        summary.textContent = batchError || parts.join(' · ');
        summary.classList.remove('is-queued');
        summary.hidden = false;
        preview.hidden = false;
        barCopy.hidden = false;
        barSend.hidden = false;
        barSend.disabled = sendingAll;
        if (doneBtn) {
          doneBtn.hidden = true;
          doneBtn.disabled = true;
        }
        bar.hidden = false;
      } else if (pending.hasAny) {
        summary.textContent = batchError || (batchQueued ? ui.allQueued : ui.allSent);
        summary.classList.toggle('is-queued', !batchError && batchQueued);
        summary.hidden = false;
        preview.hidden = false;
        barCopy.hidden = false;
        barSend.hidden = true;
        if (doneBtn) {
          doneBtn.hidden = false;
          doneBtn.disabled = sendingDone || doneMarked;
        }
        bar.hidden = false;
      } else if (brokerDelivery) {
        summary.textContent = batchError;
        summary.classList.remove('is-queued');
        summary.hidden = !batchError;
        preview.hidden = true;
        barCopy.hidden = true;
        barSend.hidden = true;
        if (doneBtn) {
          doneBtn.hidden = false;
          doneBtn.disabled = sendingDone || doneMarked;
        }
        bar.hidden = false;
      } else {
        summary.textContent = '';
        summary.classList.remove('is-queued');
        summary.hidden = false;
        barSend.hidden = true;
        bar.hidden = true;
      }
      summary.classList.toggle('is-error', Boolean(batchError));
      sendAll.disabled = sendingAll || !pending.hasPending;
      document.body.classList.toggle('am-has-reply-bar', !bar.hidden);
      return;
    }
    const counts = {
      answered: touched.size,
      comments: [...boxes.values()].filter((box) => box.value.trim()).length,
      remarks: (window.__amRemarkData?.() ?? []).length,
    };
    const parts = Object.entries(counts).filter(([, n]) => n > 0).map(([kind, n]) => ui.count[kind].replace('{n}', n));
    summary.textContent = parts.join(' · ');
    bar.hidden = !parts.length;
    document.body.classList.toggle('am-has-reply-bar', parts.length > 0);
  };
  document.addEventListener('am-remark-change', () => {
    batchQueued = false;
    if (doneMarked) resetDone();
    refreshBar();
  });
  // Saved remarks are restored by remark.js, which runs after this script in the same <script> element: its data is not there yet.
  // A microtask runs when that whole element has finished, so the first count includes them.
  queueMicrotask(() => refreshBar());
}
