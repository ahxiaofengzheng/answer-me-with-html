// Interactive HTML diagrams (src/components/diagram.js).
// Runs inline on rendered pages (CSP-hashed) and inside the MCP App viewer mount scope,
// so access window, document, and timer functions directly and avoid closing script tag literals.
(() => {
  const PLAY_INTERVAL_MS = 1400;
  const INTERACTIVE_SEL = 'a, button, input, select, textarea, label, [contenteditable]';
  const FORM_SEL = 'input, textarea, select, [contenteditable]';
  const ESC_BLOCK_SEL = 'dialog, .am-lightbox, .am-image-lightbox, .am-remark-pop, .am-steps';
  const ESC_OVERLAY_SEL = 'dialog[open], .am-lightbox:not([hidden]), .am-image-lightbox:not([hidden]), .am-remark-pop:not([hidden])';

  const roots = [...document.querySelectorAll('.am-dd')];
  if (!roots.length) return;

  const unhide = (el) => {
    el.hidden = false;
    el.removeAttribute?.('hidden');
  };
  const hide = (el) => {
    el.hidden = true;
    el.setAttribute?.('hidden', '');
  };
  const hasTextSelection = () => {
    const sel = window.getSelection?.();
    return Boolean(sel && !sel.isCollapsed && String(sel).trim());
  };
  const isRemarkMode = () => Boolean(document.querySelector('.am-btn--remark.is-on'));
  const isRtl = (el) => typeof window.getComputedStyle === 'function' && window.getComputedStyle(el)?.direction === 'rtl';
  const prefersReducedMotion = () => Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)').matches);
  const isInteractiveInside = (target, boundary) => {
    const hit = target?.closest?.(INTERACTIVE_SEL);
    return Boolean(hit && hit !== boundary);
  };
  const splitTokens = (val) => (val || '').split(/\s+/).filter(Boolean);
  const blockedEscapes = new WeakSet();
  const isEscapeBlocked = (target) => {
    const blocker = target?.closest?.(ESC_BLOCK_SEL);
    if (blocker) {
      if (blocker.matches('.am-steps')) return true;
      if (blocker.matches('dialog')) {
        if (blocker.open || blocker.hasAttribute?.('open')) return true;
      } else if (!blocker.hidden) {
        return true;
      }
    }
    return Boolean(document.querySelector?.(ESC_OVERLAY_SEL));
  };

  function setupExplore(root) {
    for (const ui of root.querySelectorAll('[data-dd-ui]')) unhide(ui);

    const nodes = [...root.querySelectorAll('[data-dd-node]')];
    const edges = [...root.querySelectorAll('[data-dd-from][data-dd-to]')];
    const details = [...root.querySelectorAll('[data-dd-detail]')];
    const kindItems = [...root.querySelectorAll('[data-dd-kind]')];
    const statusEl = root.querySelector('[data-dd-status]');
    const idleStatus = statusEl ? statusEl.textContent : '';

    const filters = [];
    for (const el of root.querySelectorAll('[data-dd-filter]')) {
      const input = el.tagName === 'INPUT' ? el : el.querySelector?.('input[type="checkbox"]');
      if (!input) continue;
      const kind = (el.getAttribute('data-dd-filter') || input.getAttribute?.('data-dd-filter') || input.value || '').trim();
      if (!kind) continue;
      filters.push({ input, kind, initialChecked: Boolean(input.checked) });
    }

    let pinnedId = null;
    let previewId = null;

    const applyFilters = () => {
      const seenKinds = new Set();
      const enabledKinds = new Set();
      for (const f of filters) {
        seenKinds.add(f.kind);
        if (f.input.checked) enabledKinds.add(f.kind);
      }
      const hiddenKinds = new Set([...seenKinds].filter((k) => !enabledKinds.has(k)));
      for (const item of kindItems) {
        const kinds = splitTokens(item.getAttribute('data-dd-kind'));
        const isHidden = kinds.length > 0 && kinds.every((k) => hiddenKinds.has(k));
        item.classList.toggle('is-filtered', isHidden);
      }
    };

    const applySelection = () => {
      const activeId = previewId ?? pinnedId;
      for (const node of nodes) {
        const id = node.getAttribute('data-dd-node');
        node.setAttribute('aria-pressed', String(pinnedId !== null && id === pinnedId));
      }

      if (activeId === null) {
        for (const edge of edges) edge.classList.remove('is-active', 'is-dimmed');
        for (const node of nodes) node.classList.remove('is-active', 'is-dimmed');
        for (const detail of details) detail.classList.remove('is-selected', 'is-dimmed');
        if (statusEl) statusEl.textContent = idleStatus;
        return;
      }

      const neighbors = new Set([activeId]);
      const pairKeys = new Set();
      for (const edge of edges) {
        if (edge.classList.contains('is-filtered')) {
          edge.classList.remove('is-active', 'is-dimmed');
          continue;
        }
        const froms = splitTokens(edge.getAttribute('data-dd-from'));
        const tos = splitTokens(edge.getAttribute('data-dd-to'));
        const connected = froms.includes(activeId) || tos.includes(activeId);
        edge.classList.toggle('is-active', connected);
        edge.classList.toggle('is-dimmed', !connected);
        if (connected) {
          for (const id of froms) neighbors.add(id);
          for (const id of tos) neighbors.add(id);
          pairKeys.add(`${froms.join(',')}=>${tos.join(',')}`);
        }
      }

      for (const node of nodes) {
        const id = node.getAttribute('data-dd-node');
        node.classList.toggle('is-active', id === activeId);
        node.classList.toggle('is-dimmed', !neighbors.has(id));
      }
      for (const detail of details) {
        const id = detail.getAttribute('data-dd-detail');
        detail.classList.toggle('is-selected', id === activeId);
        detail.classList.toggle('is-dimmed', !neighbors.has(id));
      }

      if (statusEl) {
        const activeNode = nodes.find((n) => n.getAttribute('data-dd-node') === activeId);
        const titleEl = activeNode?.querySelector?.('.am-dd-node-title');
        const label = (titleEl?.textContent || activeNode?.getAttribute?.('aria-label') || activeNode?.textContent || activeId).trim().replace(/\s+/g, ' ');
        const connectionCount = pairKeys.size;
        const neighborCount = Math.max(0, neighbors.size - 1);
        const suffix = pinnedId === activeId && previewId === null ? ' pinned' : '';
        statusEl.textContent = `${label}${suffix} — ${connectionCount} connection${connectionCount === 1 ? '' : 's'}, ${neighborCount} neighbor${neighborCount === 1 ? '' : 's'}`;
      }
    };

    const togglePin = (id) => {
      if (pinnedId === id) {
        pinnedId = null;
        previewId = null;
      } else {
        pinnedId = id;
        previewId = null;
      }
      applySelection();
    };

    const reset = (restoreFilters) => {
      pinnedId = null;
      previewId = null;
      if (restoreFilters) {
        for (const f of filters) f.input.checked = f.initialChecked;
        applyFilters();
      }
      applySelection();
    };

    for (const node of nodes) {
      const id = node.getAttribute('data-dd-node');
      if (!id) continue;
      node.addEventListener('pointerenter', (e) => {
        if (e.pointerType === 'touch' || isRemarkMode()) return;
        previewId = id;
        applySelection();
      });
      node.addEventListener('pointerleave', () => {
        if (previewId === id) {
          previewId = null;
          applySelection();
        }
      });
      node.addEventListener('focus', () => {
        if (isRemarkMode()) return;
        previewId = id;
        applySelection();
      });
      node.addEventListener('blur', () => {
        if (previewId === id) {
          previewId = null;
          applySelection();
        }
      });
    }

    applyFilters();
    applySelection();

    return {
      isActive: () => pinnedId !== null || previewId !== null,
      onFilterChange() {
        applyFilters();
        applySelection();
      },
      onClick(target) {
        const resetBtn = target.closest?.('[data-dd-reset]');
        if (resetBtn && root.contains(resetBtn)) {
          reset(true);
          return true;
        }
        if (hasTextSelection() || isRemarkMode()) return false;
        const node = target.closest?.('[data-dd-node]');
        if (node && root.contains(node)) {
          if (isInteractiveInside(target, node)) return false;
          const id = node.getAttribute('data-dd-node');
          if (id) togglePin(id);
          return true;
        }
        if (target.closest?.('[data-dd-detail], [data-dd-filter], [data-dd-ui], [data-dd-tab], [data-dd-step], [data-dd-step-action]') || target.closest?.(INTERACTIVE_SEL)) {
          return false;
        }
        if (pinnedId !== null || previewId !== null) {
          reset(false);
          return true;
        }
        return false;
      },
      onKeydown(e) {
        const node = e.target?.closest?.('[data-dd-node]');
        if (node && root.contains(node) && !isInteractiveInside(e.target, node) && (e.key === 'Enter' || e.key === ' ')) {
          if (isRemarkMode()) return false;
          e.preventDefault();
          const id = node.getAttribute('data-dd-node');
          if (id) togglePin(id);
          return true;
        }
        if (e.key === 'Escape' && (pinnedId !== null || previewId !== null)) {
          reset(false);
          return true;
        }
        return false;
      },
      onEscape() {
        if (pinnedId !== null || previewId !== null) reset(false);
      },
    };
  }

  function setupSteps(root) {
    for (const ui of root.querySelectorAll('[data-dd-ui]')) unhide(ui);

    const stepEls = [...root.querySelectorAll('[data-dd-step]')];
    const seen = new Set();
    const keys = [];
    for (const el of stepEls) {
      const key = (el.getAttribute('data-dd-step') || '').trim();
      if (key && !seen.has(key)) {
        seen.add(key);
        keys.push(key);
      }
    }
    if (keys.length && keys.every((k) => /^\d+$/.test(k))) {
      keys.sort((a, b) => Number(a) - Number(b));
    }

    const actionBtns = [...root.querySelectorAll('[data-dd-step-action]')];
    const prevBtns = actionBtns.filter((b) => b.getAttribute('data-dd-step-action') === 'prev');
    const nextBtns = actionBtns.filter((b) => b.getAttribute('data-dd-step-action') === 'next');
    const playBtns = actionBtns.filter((b) => b.getAttribute('data-dd-step-action') === 'play');
    const statusEls = [...root.querySelectorAll('[data-dd-step-status]')].map((el) => ({ el, idle: el.textContent }));
    const noteEls = [...root.querySelectorAll('[data-dd-step-note]')].map((el) => ({
      el,
      key: (el.getAttribute('data-dd-step-note') || '').trim(),
      idleText: el.textContent,
      idleHidden: Boolean(el.hidden),
    }));

    let activeIndex = -1;
    let timer = null;

    const syncPlayButtons = () => {
      const reduced = prefersReducedMotion();
      for (const btn of playBtns) {
        btn.disabled = reduced || keys.length < 2;
        btn.setAttribute('aria-pressed', String(timer !== null));
      }
    };

    const stopPlay = () => {
      if (timer !== null) {
        clearInterval(timer);
        timer = null;
      }
      syncPlayButtons();
    };

    const applyStep = (index) => {
      activeIndex = index;
      const activeKey = index >= 0 && index < keys.length ? keys[index] : null;
      const activeEls = [];

      for (const el of stepEls) {
        const key = (el.getAttribute('data-dd-step') || '').trim();
        if (activeKey === null) {
          el.classList.remove('is-step-active', 'is-step-dim');
          el.removeAttribute('aria-current');
        } else {
          const match = key === activeKey;
          el.classList.toggle('is-step-active', match);
          el.classList.toggle('is-step-dim', !match);
          if (match) {
            el.setAttribute('aria-current', 'step');
            activeEls.push(el);
          } else {
            el.removeAttribute('aria-current');
          }
        }
      }

      for (const btn of prevBtns) btn.disabled = keys.length === 0 || activeIndex <= 0;
      for (const btn of nextBtns) btn.disabled = keys.length === 0 || activeIndex >= keys.length - 1;
      for (const s of statusEls) {
        s.el.textContent = activeKey === null ? s.idle : `Step ${activeIndex + 1} of ${keys.length}`;
      }

      const activeNote = activeEls.map((el) => el.getAttribute('data-dd-note')).find(Boolean) || '';
      for (const n of noteEls) {
        if (n.key) {
          if (activeKey === null) {
            if (n.idleHidden) hide(n.el);
            else unhide(n.el);
          } else if (n.key === activeKey) {
            unhide(n.el);
          } else {
            hide(n.el);
          }
          continue;
        }
        if (activeKey === null) {
          n.el.textContent = n.idleText;
          if (n.idleHidden) hide(n.el);
          else unhide(n.el);
        } else if (activeNote) {
          n.el.textContent = activeNote;
          unhide(n.el);
        } else {
          n.el.textContent = '';
          hide(n.el);
        }
      }
    };

    const stepBy = (delta) => {
      stopPlay();
      if (!keys.length) return;
      if (delta > 0) applyStep(activeIndex < keys.length - 1 ? activeIndex + 1 : keys.length - 1);
      else if (activeIndex > 0) applyStep(activeIndex - 1);
    };

    const reset = () => {
      stopPlay();
      applyStep(-1);
    };

    const togglePlay = () => {
      if (prefersReducedMotion() || keys.length < 2) {
        stopPlay();
        return;
      }
      if (timer !== null) {
        stopPlay();
        return;
      }
      const next = activeIndex >= 0 && activeIndex < keys.length - 1 ? activeIndex + 1 : 0;
      applyStep(next);
      if (activeIndex >= keys.length - 1) {
        stopPlay();
        return;
      }
      timer = setInterval(() => {
        if (activeIndex >= keys.length - 1) {
          stopPlay();
          return;
        }
        applyStep(activeIndex + 1);
        if (activeIndex >= keys.length - 1) stopPlay();
      }, PLAY_INTERVAL_MS);
      syncPlayButtons();
    };

    applyStep(-1);
    syncPlayButtons();

    return {
      onClick(target) {
        const actionBtn = target.closest?.('[data-dd-step-action]');
        if (actionBtn && root.contains(actionBtn)) {
          const action = actionBtn.getAttribute('data-dd-step-action');
          if (action === 'prev') stepBy(-1);
          else if (action === 'next') stepBy(1);
          else if (action === 'reset') reset();
          else if (action === 'play') togglePlay();
          return true;
        }
        if (hasTextSelection() || isRemarkMode()) return false;
        const stepEl = target.closest?.('[data-dd-step]');
        if (stepEl && root.contains(stepEl) && !isInteractiveInside(target, stepEl)) {
          const key = (stepEl.getAttribute('data-dd-step') || '').trim();
          const idx = keys.indexOf(key);
          if (idx >= 0) {
            stopPlay();
            applyStep(idx);
            return true;
          }
        }
        return false;
      },
      onKeydown(e) {
        if (e.target?.closest?.('[data-dd-tab]')) return false;
        if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
          e.preventDefault();
          const forward = (e.key === 'ArrowRight') !== isRtl(root);
          stepBy(forward ? 1 : -1);
          return true;
        }
        if (e.key === 'Escape') {
          if (activeIndex >= 0 || timer !== null) {
            reset();
            return true;
          }
          return false;
        }
        return false;
      },
    };
  }

  function setupTabs(root) {
    const hosts = root.hasAttribute('data-dd-tabs') ? [root] : [...root.querySelectorAll('[data-dd-tabs]')];
    const groups = [];

    for (const host of hosts) {
      const tabs = [...host.querySelectorAll('[data-dd-tab]')];
      if (!tabs.length) continue;
      const keys = new Set(tabs.map((t) => t.getAttribute('data-dd-tab')));
      const localPanels = [...host.querySelectorAll('[data-dd-tab-panel]')];
      const panels = localPanels.length
        ? localPanels
        : [...root.querySelectorAll('[data-dd-tab-panel]')].filter((panel) => keys.has(panel.getAttribute('data-dd-tab-panel')));

      const selectTab = (key, focus) => {
        for (const tab of tabs) {
          const selected = tab.getAttribute('data-dd-tab') === key;
          tab.setAttribute('aria-selected', String(selected));
          tab.tabIndex = selected ? 0 : -1;
          if (focus && selected) tab.focus?.();
        }
        for (const panel of panels) {
          const match = panel.getAttribute('data-dd-tab-panel') === key;
          if (match) unhide(panel);
          else hide(panel);
        }
      };

      const initial = tabs.find((t) => t.getAttribute('aria-selected') === 'true') || tabs[0];
      selectTab(initial.getAttribute('data-dd-tab'), false);

      groups.push({ host, tabs, selectTab });
    }

    if (!groups.length) return null;
    for (const ui of root.querySelectorAll('[data-dd-ui]')) unhide(ui);
    if (root.hasAttribute('data-dd-ui')) unhide(root);
    return {
      onClick(target) {
        const tab = target.closest?.('[data-dd-tab]');
        if (!tab || !root.contains(tab)) return false;
        const group = groups.find((g) => g.tabs.includes(tab));
        if (!group) return false;
        group.selectTab(tab.getAttribute('data-dd-tab'), false);
        return true;
      },
      onKeydown(e) {
        if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return false;
        const tab = e.target?.closest?.('[data-dd-tab]');
        if (!tab || !root.contains(tab)) return false;
        const group = groups.find((g) => g.tabs.includes(tab));
        if (!group) return false;
        const idx = group.tabs.indexOf(tab);
        if (idx < 0) return false;
        e.preventDefault();
        const delta = (e.key === 'ArrowRight') !== isRtl(root) ? 1 : -1;
        const nextIdx = (idx + delta + group.tabs.length) % group.tabs.length;
        group.selectTab(group.tabs[nextIdx].getAttribute('data-dd-tab'), true);
        return true;
      },
    };
  }

  const controllers = new Map();
  for (const root of roots) {
    const entry = {
      explore: root.hasAttribute('data-dd-explore') ? setupExplore(root) : null,
      steps: root.hasAttribute('data-dd-steps') ? setupSteps(root) : null,
      tabs: setupTabs(root),
    };
    if (entry.explore || entry.steps || entry.tabs) controllers.set(root, entry);
  }
  if (!controllers.size) return;

  document.addEventListener('change', (e) => {
    const filterEl = e.target?.closest?.('[data-dd-filter]');
    if (!filterEl) return;
    const root = filterEl.closest?.('.am-dd');
    const entry = root && controllers.get(root);
    entry?.explore?.onFilterChange();
  });

  document.addEventListener('click', (e) => {
    const target = e.target;
    if (!target?.closest) return;
    const root = target.closest('.am-dd');
    const entry = root && controllers.get(root);
    if (!entry) return;
    if (entry.tabs?.onClick(target)) return;
    if (entry.steps?.onClick(target)) return;
    entry.explore?.onClick(target);
  });

  // Capture Escape state before earlier bubble listeners (such as remark.js) hide popovers and restore focus.
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && isEscapeBlocked(e.target)) blockedEscapes.add(e);
  }, true);

  document.addEventListener('keydown', (e) => {
    if (e.altKey || e.ctrlKey || e.metaKey) return;
    if (e.key === 'Escape' && (blockedEscapes.has(e) || isEscapeBlocked(e.target))) return;
    if (e.target?.closest?.(FORM_SEL)) return;
    const root = e.target?.closest?.('.am-dd');
    const entry = root && controllers.get(root);
    if (entry) {
      if (entry.tabs?.onKeydown(e)) return;
      if (entry.steps?.onKeydown(e)) return;
      if (entry.explore?.onKeydown(e)) return;
    }
    if (e.key === 'Escape') {
      for (const c of controllers.values()) c.explore?.onEscape();
    }
  });
})();
