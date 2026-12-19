// Answer on the page: every panel gets a Comment box, and the Reply button collects the ask answers, the comments and the remarks
// into one Markdown reply (replyText) to copy back to the agent, or send directly via window.__amMcp inside an MCP App host.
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
  const canSend = Boolean(mcp?.canSend);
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
  const panelSyncs = [];
  // The bar is built below with the sheet; the handlers that change the counts only call this.
  let refreshBar = () => {};
  // The textarea a failed copy keeps selected, so the reader can still use the keyboard shortcut.
  let stuck = null;

  const saved = sync.load() || {};
  let sent = normalizeSent(mcp?.restored?.sent ?? saved.sent);
  let sendingAll = false;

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
    sync.saveLocal(mcp ? { ...state, sent } : state);
    sync.saveRemote(mcp ? { reply: state, sent } : { reply: state }, { immediate });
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
    const box = Object.assign(document.createElement('textarea'), { rows: 3, placeholder: ui.commentHint, value: saved.comments?.[id] ?? '' });
    box.setAttribute('aria-label', `${ui.comment} ${id}`);
    const actions = Object.assign(document.createElement('div'), { className: 'am-comment-actions', hidden: !canSend });
    const status = Object.assign(document.createElement('span'), { className: 'am-comment-status' });
    status.setAttribute('aria-live', 'polite');
    const sendOne = Object.assign(document.createElement('button'), { type: 'button', className: 'am-btn am-btn--send-one', textContent: ui.send });
    actions.append(status, sendOne);
    wrap.append(box, actions);

    let sendingOne = false;
    let failTimer = null;
    const syncPanel = () => {
      const hasText = Boolean(box.value.trim());
      const isSent = hasText && box.value === (sent.comments[id] ?? '');
      sendOne.disabled = sendingOne || !hasText || isSent;
      status.textContent = isSent ? ui.sent : '';
      status.classList.toggle('is-sent', isSent);
    };
    panelSyncs.push(syncPanel);

    const show = (open) => {
      wrap.hidden = !open;
      btn.setAttribute('aria-expanded', String(open));
    };
    btn.addEventListener('click', () => {
      show(wrap.hidden);
      if (!wrap.hidden) box.focus();
    });
    box.addEventListener('input', () => {
      if (!box.value.trim() && sent.comments[id]) delete sent.comments[id];
      btn.classList.toggle('am-comment-btn--on', Boolean(box.value.trim()));
      syncPanel();
      save();
      refreshBar();
    });
    box.addEventListener('keydown', (e) => {
      if (canSend && e.key === 'Enter' && (e.ctrlKey || e.metaKey) && !e.isComposing && !sendOne.disabled) {
        e.preventDefault();
        sendOne.click();
      }
    });
    sendOne.addEventListener('click', async () => {
      if (!canSend || sendingOne || !box.value.trim()) return;
      clearTimeout(failTimer);
      sendingOne = true;
      sendOne.textContent = ui.sending;
      syncPanel();
      try {
        const msg = formatReply({ decisions: [], comments: [{ panel: id, title: panelOf(box).title, text: box.value }], remarks: [] });
        await mcp.sendMessage(msg);
        sent = markSentState(sent, { comments: [{ panel: id, text: box.value }] });
        save({ immediate: true });
        sendOne.textContent = ui.send;
      } catch {
        sendOne.textContent = ui.sendFailed;
        failTimer = setTimeout(() => { sendOne.textContent = ui.send; }, 2500);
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
  }

  const sheet = document.createElement('dialog');
  sheet.className = 'am-reply';
  sheet.setAttribute('aria-label', ui.title);
  sheet.innerHTML = '<div class="am-reply-head"><strong></strong><span></span></div><div class="am-reply-view" tabindex="0"></div><details class="am-reply-raw"><summary></summary><textarea readonly rows="10"></textarea></details><div class="am-reply-actions"><button type="button" class="am-btn am-btn--reply" data-act="send-all"></button><button type="button" class="am-btn" data-act="copy"></button><button type="button" class="am-btn" data-act="close"></button></div>';
  sheet.querySelector('strong').textContent = ui.title;
  sheet.querySelector('span').textContent = canSend ? ui.hintMcp : ui.hint;
  sheet.querySelector('summary').textContent = ui.raw;
  const view = sheet.querySelector('.am-reply-view');
  const raw = sheet.querySelector('details');
  const text = sheet.querySelector('textarea');
  const sendAll = sheet.querySelector('[data-act="send-all"]');
  const copy = sheet.querySelector('[data-act="copy"]');
  const close = sheet.querySelector('[data-act="close"]');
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
  const barSend = Object.assign(document.createElement('button'), { type: 'button', className: 'am-btn am-btn--reply', textContent: ui.sendAll, hidden: !canSend });
  preview.addEventListener('click', open);
  barCopy.addEventListener('click', () => copyText(canSend ? (composePending().text || compose()) : compose(), barCopy));
  bar.append(summary, preview, barCopy, barSend);
  document.body.append(bar);

  let batchFailTimer = null;
  const sendBatch = async (btn) => {
    if (!canSend || sendingAll) return;
    const { pending, text: msg } = composePending();
    if (!pending.hasPending) return;
    clearTimeout(batchFailTimer);
    sendingAll = true;
    btn.textContent = ui.sending;
    barSend.disabled = true;
    sendAll.disabled = true;
    try {
      await mcp.sendMessage(msg);
      sent = markSentState(sent, pending);
      save({ immediate: true });
      for (const fn of panelSyncs) fn();
      if (sheet.open) sheet.close ? sheet.close() : sheet.removeAttribute('open');
      barSend.textContent = ui.sendAll;
      sendAll.textContent = ui.sendAll;
    } catch {
      btn.textContent = ui.sendFailed;
      batchFailTimer = setTimeout(() => {
        barSend.textContent = ui.sendAll;
        sendAll.textContent = ui.sendAll;
      }, 2500);
    } finally {
      sendingAll = false;
      refreshBar();
    }
  };
  barSend.addEventListener('click', () => sendBatch(barSend));
  sendAll.addEventListener('click', () => sendBatch(sendAll));

  // The bar shows only the counts that are above zero, and only once there is any input at all.
  refreshBar = () => {
    if (canSend) {
      const pending = computePending({ ...collectData(), sent });
      const counts = {
        answered: pending.decisions.filter((d) => d.touched).length,
        comments: pending.comments.length,
        remarks: pending.remarks.length,
      };
      const parts = Object.entries(counts).filter(([, n]) => n > 0).map(([kind, n]) => ui.count[kind].replace('{n}', n));
      if (pending.hasPending) {
        summary.textContent = parts.join(' · ');
        barSend.hidden = false;
        barSend.disabled = sendingAll;
        bar.hidden = false;
      } else if (pending.hasAny) {
        summary.textContent = ui.allSent;
        barSend.hidden = true;
        bar.hidden = false;
      } else {
        summary.textContent = '';
        barSend.hidden = true;
        bar.hidden = true;
      }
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
  document.addEventListener('am-remark-change', () => refreshBar());
  // Saved remarks are restored by remark.js, which runs after this script in the same <script> element: its data is not there yet.
  // A microtask runs when that whole element has finished, so the first count includes them.
  queueMicrotask(() => refreshBar());
}
