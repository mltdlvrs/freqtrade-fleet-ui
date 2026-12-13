'use strict';

/* Freqtrade Fleet UI — Multi-Bot Deck Frontend
   Features:
   - Privacy / Anonymization Mode (Shift+P, persisted in localStorage)
   - Clickable Hero & Switcher WARNING/ERROR Alert Badges
   - Scroll-safe, focus-safe Live Logs stream (zero jump-to-top, Pause Stream toggle)
   - TradingView Lightweight Charts v5 with multi-scale panes & O(1) crosshair hover
   - Smart DOM diffing & poll de-duplication (never destroys active charts or inputs)
*/
(function (root) {
  const C = root.FleetCharts;
  const chartDesk = new C.FleetChartDesk();
  const GREEK = ['α', 'β', 'γ', 'δ', 'ε', 'ζ', 'η', 'θ', 'ι', 'κ'];

  const state = {
    page: 'overview',          // 'overview' | 'chart' | 'logs'
    activeBot: 'ALL',
    privacy: localStorage.getItem('fleet_privacy_mode') === '1',
    soundEnabled: localStorage.getItem('fleet_sound_enabled') !== '0',
    skipConfirm: localStorage.getItem('fleet_skip_confirm') === '1',
    feedFilter: 'all',         // all | scale | openclose
    tradeFilter: 'open',       // open | closed | all | scaled | winners | losers
    tradeSearch: '',
    selectedUid: null,
    profitPeriod: 'days',      // days | weeks | months
    profitMode: 'abs',         // abs | rel
    walletMode: localStorage.getItem('fleet_wallet_mode') === 'pct' ? 'pct' : 'abs', // abs | pct
    telemetryCompact: localStorage.getItem('fleet_telemetry_compact') === '1',
    hiddenWalletBots: new Set(),
    histBins: 20,
    // Chart & Trade state
    chartBotId: null,
    chartPair: null,
    chartTf: '1h',
    chartLimit: 1000,
    pairSearch: '',
    showScaleMarkers: true,
    showOverlays: true,
    showIndicators: true,
    showEntryLines: true,
    showStoplossLines: true,
    showVolume: true,
    statsTab: 'ALL',           // 'ALL' | <bot_id> when fleet scope is ALL
    statsAttribTab: 'pairs',   // 'pairs' | 'exits' | 'tags'
    hiddenSeries: new Set(),
    candlesCache: new Map(),   // client-side 60s cache so switching pairs/tabs never re-fetches
    candlesData: null,
    candlesError: null,
    candlesLoading: false,
    // Logs state (scroll-safe!)
    logsData: [],
    logSrc: 'ALL',
    logLvl: 'ALL',
    logQuery: '',
    logsPaused: false,
    logsPendingCount: 0,
    logsShellMounted: false,
    // Latest backend fleet payload + render signature cache + trade event alerts
    fleet: null,
    summaryEtag: null,
    summaryEtagKey: '',
    pollIntervalMs: 5000,
    consecutiveErrors: 0,
    nextPollAt: 0,
    lastOverviewSig: '',
    lastHeaderSig: '',
    lastSwitcherSig: '',
    lastInspectorSig: '',
    lastStatsSig: '',
    lastFaviconKey: '',
    _dirtyWhileHidden: false,
    _aliasCache: new Map(),
    _busyActions: new Set(),
    pollTimer: null,
    pollWorker: null,
    seenEventIds: new Set(),
    feedInitialized: false,
    sessionStartTs: 0,
    audioCtx: null,
    notifTimers: new Map(),
    notifSeq: 0,
    // Client rendering & telemetry performance stats (for bottom perf footer)
    perf: {
      fps: 60,
      lastRenderMs: 0,
      avgRenderMs: 0,
      renders: 0,
      skipped: 0,
      notModified: 0,
      lastApiMs: 0,
      avgApiMs: 0,
      apiCalls: 0,
      payloadKb: 0,
      lastSyncAt: 0,
      domNodes: 0,
    },
  };

  const TAB_ID = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  const fleetBC = (typeof BroadcastChannel === 'function')
    ? (() => { try { return new BroadcastChannel('fleet_ui_sync_v1'); } catch { return null; } })()
    : null;

  function esc(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  /* ==================== ZERO-FLICKER KEYED IN-PLACE DOM MORPHER ====================
     Patches existing DOM nodes in-place instead of replacing innerHTML so hover states,
     CSS transitions, tooltips, scroll positions, and active clicks NEVER flicker or drop
     during 5s live telemetry refreshes or 1Hz footer updates.
  */
  function _syncAttrs(oldEl, newEl) {
    const oldAttrs = oldEl.attributes;
    for (let i = oldAttrs.length - 1; i >= 0; i--) {
      const name = oldAttrs[i].name;
      if (!newEl.hasAttribute(name)) oldEl.removeAttribute(name);
    }
    const newAttrs = newEl.attributes;
    for (let i = 0; i < newAttrs.length; i++) {
      const a = newAttrs[i];
      if (oldEl.getAttribute(a.name) !== a.value) {
        oldEl.setAttribute(a.name, a.value);
      }
    }
    const tag = oldEl.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') {
      if (oldEl !== document.activeElement) {
        if ('value' in newEl && oldEl.value !== newEl.value) oldEl.value = newEl.value;
      }
      if (tag === 'INPUT' && (oldEl.type === 'checkbox' || oldEl.type === 'radio')) {
        if (oldEl.checked !== newEl.checked) oldEl.checked = newEl.checked;
      }
    }
    if ('disabled' in oldEl && oldEl.disabled !== newEl.disabled) {
      oldEl.disabled = newEl.disabled;
    }
  }

  function _morphNode(oldNode, newNode) {
    if (oldNode.nodeType !== newNode.nodeType) {
      oldNode.parentNode.replaceChild(newNode, oldNode);
      return;
    }
    if (oldNode.nodeType === 3 || oldNode.nodeType === 8) {
      if (oldNode.nodeValue !== newNode.nodeValue) oldNode.nodeValue = newNode.nodeValue;
      return;
    }
    if (oldNode.nodeType !== 1) return;
    if (oldNode.tagName !== newNode.tagName || oldNode.namespaceURI !== newNode.namespaceURI) {
      oldNode.parentNode.replaceChild(newNode, oldNode);
      return;
    }
    // Fast-path for SVGs (sparklines, monochrome icons, wallet charts): skip untouched subtrees
    if (oldNode.namespaceURI === 'http://www.w3.org/2000/svg') {
      if (oldNode.outerHTML === newNode.outerHTML) return;
      _syncAttrs(oldNode, newNode);
      if (oldNode.innerHTML !== newNode.innerHTML) oldNode.innerHTML = newNode.innerHTML;
      return;
    }
    _syncAttrs(oldNode, newNode);
    _morphChildren(oldNode, newNode);
  }

  function _nodeKey(node) {
    if (!node || node.nodeType !== 1) return null;
    return node.getAttribute('data-key') || node.id || null;
  }

  function _morphChildren(oldParent, newParent) {
    const newChildren = Array.from(newParent.childNodes);
    const newKeySet = new Set();
    for (let i = 0; i < newChildren.length; i++) {
      const k = _nodeKey(newChildren[i]);
      if (k) newKeySet.add(k);
    }
    const keyedOld = new Map();
    for (let c = oldParent.firstChild; c; c = c.nextSibling) {
      const k = _nodeKey(c);
      if (k) keyedOld.set(k, c);
    }

    let cursor = oldParent.firstChild;
    for (let i = 0; i < newChildren.length; i++) {
      const nextNew = newChildren[i];
      const nextKey = _nodeKey(nextNew);

      if (nextKey && keyedOld.has(nextKey)) {
        const matched = keyedOld.get(nextKey);
        keyedOld.delete(nextKey);
        if (matched !== cursor) {
          oldParent.insertBefore(matched, cursor);
        } else {
          cursor = matched.nextSibling;
        }
        _morphNode(matched, nextNew);
        continue;
      }

      if (!cursor) {
        oldParent.appendChild(nextNew);
        continue;
      }

      const curKey = _nodeKey(cursor);
      // Preserve a keyed existing node if it is still needed later in the list
      if (curKey && newKeySet.has(curKey) && curKey !== nextKey) {
        oldParent.insertBefore(nextNew, cursor);
        continue;
      }
      // Replace rather than morph across two unrelated keyed elements
      if (curKey && nextKey && curKey !== nextKey) {
        const after = cursor.nextSibling;
        oldParent.replaceChild(nextNew, cursor);
        cursor = after;
        continue;
      }

      const after = cursor.nextSibling;
      _morphNode(cursor, nextNew);
      cursor = after;
    }

    while (cursor) {
      const next = cursor.nextSibling;
      oldParent.removeChild(cursor);
      cursor = next;
    }
  }

  function morphHTML(targetEl, html) {
    if (!targetEl) return;
    if (!targetEl.firstChild) {
      targetEl.innerHTML = html;
      return;
    }
    const tpl = document.createElement('template');
    tpl.innerHTML = html;
    _morphChildren(targetEl, tpl.content);
  }

  /* ==================== PRIVACY / ANONYMIZATION HELPERS ==================== */
  function rebuildAliasCache(bots) {
    const map = new Map();
    (bots || []).forEach((b, i) => {
      const sym = GREEK[i] || String(i + 1);
      const val = { name: `Bot ${sym}`, strat: `strategy_${sym}` };
      map.set(b.id, val);
      if (b.name) map.set(b.name, val);
    });
    state._aliasCache = map;
  }

  function dBot(botIdOrName) {
    if (!state.privacy) return String(botIdOrName ?? '');
    const entry = state._aliasCache.get(botIdOrName);
    return entry ? entry.name : 'Bot •';
  }

  function dStrat(botId, rawStrat) {
    if (!state.privacy) return String(rawStrat ?? '—');
    const entry = state._aliasCache.get(botId);
    return entry ? entry.strat : 'strategy_•';
  }

  function dTag(rawTag) {
    if (!rawTag) return '';
    if (!state.privacy) return String(rawTag);
    return 'signal_redacted';
  }

  function dUsd(n, sign = true) {
    if (state.privacy) return '<span class="redacted">$••••</span>';
    const v = Number(n || 0);
    const s = sign && v > 0 ? '+' : (v < 0 ? '-' : '');
    return `${s}$${Math.abs(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  }

  function dUsdPlain(n, decimals = 0) {
    if (state.privacy) return '$••••';
    const v = Number(n || 0);
    return `$${v.toLocaleString('en-US', { minimumFractionDigits: decimals, maximumFractionDigits: decimals })}`;
  }

  function dQty(q) {
    if (state.privacy) return '••••';
    return String(q ?? '—');
  }

  function dDeltaInt(n) {
    if (state.privacy) return '•••';
    const r = Math.round(Number(n || 0));
    return `${r >= 0 ? '+' : ''}${r}`;
  }

  function scrubLogText(msg) {
    if (!state.privacy) return String(msg ?? '');
    let out = String(msg ?? '');
    // Replace configured bot names, IDs, and strategy names
    (state.fleet?.bots || []).forEach((b, i) => {
      const sym = GREEK[i] || String(i + 1);
      [b.name, b.id].filter(Boolean).forEach(tok => {
        out = out.split(tok).join(`Bot_${sym}`);
      });
      if (b.strategy && b.strategy !== '—') {
        out = out.split(b.strategy).join(`strategy_${sym}`);
      }
    });
    // Scrub dollar values like $1,234.56 or 1234.56 USDC
    out = out.replace(/([+-]?\$)\s?\d[\d,]*(?:\.\d+)?/g, '$1••••');
    out = out.replace(/\b\d[\d,]*(?:\.\d+)?\s?(USDC|USDT|USD)\b/gi, '•••• $1');
    return out;
  }

  function fmtPx(p) {
    const v = Number(p || 0);
    if (!Number.isFinite(v) || v <= 0) return '—';
    if (v >= 1000) return v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    if (v >= 10) return v.toFixed(3);
    if (v >= 1) return v.toFixed(4);
    return v.toFixed(5);
  }

  function showToast(msg, isError = false) {
    const el = document.getElementById('toast');
    if (!el) return;
    el.textContent = msg;
    el.style.borderColor = isError ? '#e86f7c' : '#35e6c0';
    el.classList.add('show');
    clearTimeout(el._t);
    el._t = setTimeout(() => el.classList.remove('show'), 3200);
  }

  /* ==================== UNIFIED MONOCHROME STROKE ICON SET (16x16) ==================== */
  const ICO_PATHS = {
    soundOn:   '<path d="M2.5 6v4h3l3.5 3V3L5.5 6h-3z"/><path d="M11.6 5.4a3.6 3.6 0 0 1 0 5.2"/><path d="M13.5 3.6a6 6 0 0 1 0 8.8"/>',
    soundOff:  '<path d="M2.5 6v4h3l3.5 3V3L5.5 6h-3z"/><path d="M11.5 6l3 4m0-4l-3 4"/>',
    eye:       '<path d="M1.5 8s2.4-4.2 6.5-4.2S14.5 8 14.5 8s-2.4 4.2-6.5 4.2S1.5 8 1.5 8z"/><circle cx="8" cy="8" r="2"/>',
    eyeOff:    '<path d="M2 2l12 12"/><path d="M6.6 6.7a2 2 0 0 0 2.7 2.7"/><path d="M9.9 4.1A6.8 6.8 0 0 0 8 3.8C3.9 3.8 1.5 8 1.5 8a11.7 11.7 0 0 0 2.7 3.1"/><path d="M12.2 10.7A11.4 11.4 0 0 0 14.5 8s-1.2-2.1-3.4-3.3"/>',
    lock:      '<rect x="3.2" y="7.2" width="9.6" height="6.8" rx="1.6"/><path d="M5.4 7.2V5.3a2.6 2.6 0 0 1 5.2 0v1.9"/>',
    unlock:    '<rect x="3.2" y="7.2" width="9.6" height="6.8" rx="1.6"/><path d="M5.4 7.2V5.3a2.6 2.6 0 0 1 4.9-1.2"/>',
    bolt:      '<path d="M9 1.8 3.6 9h4.2L7 14.2 12.4 7H8.2L9 1.8z"/>',
    sliders:   '<path d="M2.5 4.5h11M2.5 8h11M2.5 11.5h11"/><circle cx="5.5" cy="4.5" r="1.4" fill="currentColor"/><circle cx="10.5" cy="8" r="1.4" fill="currentColor"/><circle cx="6.5" cy="11.5" r="1.4" fill="currentColor"/>',
    refresh:   '<path d="M13.5 8a5.5 5.5 0 1 1-1.4-3.7"/><path d="M13.5 2.5v2.8h-2.8"/>',
    pause:     '<path d="M5.5 3.2v9.6M10.5 3.2v9.6"/>',
    play:      '<path d="M4.5 3.2 12.5 8l-8 4.8V3.2z"/>',
    stop:      '<rect x="3.8" y="3.8" width="8.4" height="8.4" rx="1.2"/>',
    exitLimit: '<path d="M6 3.5h6.5V10"/><path d="M12.5 3.5 4.5 11.5"/>',
    partial:   '<circle cx="8" cy="8" r="5.5"/><path d="M8 2.5v11"/><path d="M8 8h5.5"/>',
    plus:      '<path d="M8 3.2v9.6M3.2 8h9.6"/>',
    ban:       '<circle cx="8" cy="8" r="5.5"/><path d="M4.2 4.2l7.6 7.6"/>',
    check:     '<path d="M3.2 8.4 6.5 11.7 12.8 4.6"/>',
    x:         '<path d="M4 4l8 8M12 4l-8 8"/>',
    trash:     '<path d="M3 4.5h10M6 4.5V3h4v1.5M4.5 4.5l.6 8.5h5.8l.6-8.5"/>',
    alert:     '<path d="M8 2.4 14 13H2L8 2.4z"/><path d="M8 6.4v3.2"/><circle cx="8" cy="11.4" r="0.6" fill="currentColor"/>',
    clock:     '<circle cx="8" cy="8" r="5.5"/><path d="M8 5v3.2l2.2 1.4"/>',
    more:      '<circle cx="3.5" cy="8" r="1.1" fill="currentColor" stroke="none"/><circle cx="8" cy="8" r="1.1" fill="currentColor" stroke="none"/><circle cx="12.5" cy="8" r="1.1" fill="currentColor" stroke="none"/>',
    chevron:   '<path d="M4.5 6.2 8 9.8l3.5-3.6"/>',
    trendUp:   '<path d="M2.5 11 6.5 7l2.5 2.5 4.5-4.5"/><path d="M10 5h3.5v3.5"/>',
    trendDown: '<path d="M2.5 5 6.5 9 9 6.5l4.5 4.5"/><path d="M10 11h3.5V7.5"/>',
    layers:    '<path d="M8 2.5 13.5 5.5 8 8.5 2.5 5.5 8 2.5z"/><path d="M2.5 8.5 8 11.5l5.5-3"/>',
    bell:      '<path d="M8 2.5a3.8 3.8 0 0 0-3.8 3.8v2.6L3 10.8h10l-1.2-1.9V6.3A3.8 3.8 0 0 0 8 2.5z"/><path d="M6.6 12.6a1.6 1.6 0 0 0 2.8 0"/>',
    minimize:  '<path d="M5 4.2 8 7.2l3-3"/><path d="M5 11.8 8 8.8l3 3"/>',
    maximize:  '<path d="M5 6.8 8 3.8l3 3"/><path d="M5 9.2 8 12.2l3-3"/>',
  };

  function ico(name, sm = false) {
    const p = ICO_PATHS[name] || '';
    const cls = sm ? 'n-ico-sm' : 'n-ico';
    return `<svg class="${cls}" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${p}</svg>`;
  }

  function syncPrivacyButton() {
    const btn = document.getElementById('privacy-btn');
    if (!btn) return;
    btn.dataset.active = String(state.privacy);
    btn.innerHTML = state.privacy
      ? `${ico('eyeOff')}<span>Privacy ON</span>`
      : `${ico('eye')}<span>Privacy</span>`;
  }

  function syncSoundButton() {
    const btn = document.getElementById('sound-btn');
    if (!btn) return;
    btn.dataset.active = String(state.soundEnabled);
    btn.innerHTML = state.soundEnabled
      ? `${ico('soundOn')}<span>Sound</span>`
      : `${ico('soundOff')}<span>Muted</span>`;
  }

  function syncSkipConfirmButton() {
    const btn = document.getElementById('skip-confirm-btn');
    if (!btn) return;
    btn.style.display = state.skipConfirm ? 'inline-flex' : 'none';
  }

  function setSkipConfirm(val) {
    state.skipConfirm = Boolean(val);
    localStorage.setItem('fleet_skip_confirm', state.skipConfirm ? '1' : '0');
    syncSkipConfirmButton();
  }

  /* ==================== WEB AUDIO CHIMES & TRADE NOTIFICATIONS ==================== */
  function ensureAudioCtx() {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (!Ctx) return null;
    if (!state.audioCtx) {
      try { state.audioCtx = new Ctx(); } catch { return null; }
    }
    if (state.audioCtx && state.audioCtx.state === 'suspended') {
      state.audioCtx.resume().catch(() => {});
    }
    return state.audioCtx;
  }

  function playTradeCue(kind, pnlAbs = null, forcePlay = false) {
    if (!state.soundEnabled && !forcePlay) return;
    const ctx = ensureAudioCtx();
    if (!ctx) return;

    const isNeg = typeof pnlAbs === 'number' && pnlAbs < 0;
    // Warm, pleasant marimba/glass harmonic intervals per event type
    let notes;
    if (kind === 'ENTRY') {
      notes = [[523.25, 0.00, 0.24, 0.11], [783.99, 0.09, 0.34, 0.12]];           // C5 -> G5
    } else if (kind === 'SCALE_IN') {
      notes = [[587.33, 0.00, 0.18, 0.09], [880.00, 0.08, 0.26, 0.10]];           // D5 -> A5
    } else if (kind === 'SCALE_OUT') {
      notes = isNeg
        ? [[587.33, 0.00, 0.20, 0.09], [440.00, 0.10, 0.28, 0.09]]                // D5 -> A4
        : [[659.25, 0.00, 0.20, 0.09], [987.77, 0.08, 0.24, 0.10], [1318.51, 0.16, 0.36, 0.09]]; // E5 -> B5 -> E6
    } else if (kind === 'EXIT') {
      notes = isNeg
        ? [[440.00, 0.00, 0.24, 0.10], [329.63, 0.12, 0.38, 0.10]]                // A4 -> E4
        : [[523.25, 0.00, 0.18, 0.09], [659.25, 0.07, 0.20, 0.10], [783.99, 0.14, 0.24, 0.10], [1046.50, 0.21, 0.42, 0.11]]; // C5 E5 G5 C6
    } else {
      notes = [[659.25, 0.00, 0.24, 0.09]];
    }

    const now = ctx.currentTime + 0.015;
    const filter = ctx.createBiquadFilter();
    filter.type = 'lowpass';
    filter.frequency.setValueAtTime(2800, now);
    filter.connect(ctx.destination);

    notes.forEach(([freq, offset, dur, peakGain]) => {
      const t0 = now + offset;
      const osc = ctx.createOscillator();
      const overtone = ctx.createOscillator();
      const gain = ctx.createGain();
      const overGain = ctx.createGain();

      osc.type = 'triangle';
      osc.frequency.setValueAtTime(freq, t0);
      overtone.type = 'sine';
      overtone.frequency.setValueAtTime(freq * 2, t0);

      overGain.gain.setValueAtTime(0.16, t0);
      gain.gain.setValueAtTime(0.0001, t0);
      gain.gain.linearRampToValueAtTime(peakGain, t0 + 0.014);
      gain.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);

      osc.connect(gain);
      overtone.connect(overGain);
      overGain.connect(gain);
      gain.connect(filter);

      osc.start(t0);
      overtone.start(t0);
      osc.stop(t0 + dur + 0.03);
      overtone.stop(t0 + dur + 0.03);
    });
  }

  function fmtRelativeTs(tsSec, fallbackLabel = '') {
    const t = Number(tsSec || 0);
    if (!t) return fallbackLabel || '—';
    const ref = Number(state.fleet?.generated_at || Math.floor(Date.now() / 1000));
    const diff = Math.max(0, ref - t);
    if (diff < 60) return 'just now';
    if (diff < 3600) return `${Math.floor(diff / 60)}m ago`;
    if (diff < 86400) return `${Math.floor(diff / 3600)}h ago`;
    if (diff < 7 * 86400) return `${Math.floor(diff / 86400)}d ago`;
    return fallbackLabel || '—';
  }

  function feedKindMeta(ev) {
    const isBuy = ev.action === 'BUY';
    const isLifecycle = ev.kind === 'ENTRY' || ev.kind === 'EXIT';
    const arrow = isBuy ? '▲' : '▼';
    const arrowCol = isBuy ? '#35e6c0' : '#e86f7c';
    const isWinExit = ev.kind === 'EXIT' && (ev.pnl_abs === null || ev.pnl_abs === undefined || ev.pnl_abs >= 0);

    let badgeCls, shortLbl, fullLbl, accent, dirHtml;
    if (ev.kind === 'ENTRY') {
      badgeCls = isBuy ? 'f-badge-open-buy' : 'f-badge-open-sell';
      shortLbl = `${arrow} OPEN`;
      fullLbl = `${arrow} POSITION OPEN`;
      accent = isBuy ? '#35e6c0' : '#e86f7c';
      dirHtml = '';
    } else if (ev.kind === 'EXIT') {
      badgeCls = isWinExit ? 'f-badge-close-win' : 'f-badge-close-loss';
      shortLbl = '■ CLOSE';
      fullLbl = '■ POSITION CLOSE';
      accent = isWinExit ? '#35e6c0' : '#e86f7c';
      dirHtml = '';
    } else if (ev.kind === 'SCALE_IN') {
      badgeCls = 'f-badge-scale-in';
      shortLbl = '+SCALE';
      fullLbl = 'SCALE IN';
      accent = '#66c7e8';
      dirHtml = `<span style="color:${arrowCol};margin-right:2px;">${arrow}</span>`;
    } else {
      badgeCls = 'f-badge-scale-out';
      shortLbl = '-SCALE';
      fullLbl = 'SCALE OUT';
      accent = '#edc178';
      dirHtml = `<span style="color:${arrowCol};margin-right:2px;">${arrow}</span>`;
    }
    return {
      isBuy,
      isLifecycle,
      tier: isLifecycle ? 'lifecycle' : 'scale',
      badgeCls,
      arrow,
      dirHtml,
      shortLbl,
      fullLbl,
      accent,
    };
  }

  function dismissNotif(nid) {
    const rec = state.notifTimers.get(nid);
    if (rec) {
      clearTimeout(rec.timer);
      state.notifTimers.delete(nid);
    }
    const card = document.querySelector(`.notif-card[data-nid="${nid}"]`);
    if (!card) return;
    card.classList.add('leaving');
    setTimeout(() => card.remove(), 220);
  }

  function pauseNotif(nid) {
    const rec = state.notifTimers.get(nid);
    if (!rec || rec.paused) return;
    rec.paused = true;
    clearTimeout(rec.timer);
    rec.remaining = Math.max(1200, rec.remaining - (Date.now() - rec.startedAt));
    const bar = document.querySelector(`.notif-card[data-nid="${nid}"] .notif-bar`);
    if (bar) bar.style.animationPlayState = 'paused';
  }

  function resumeNotif(nid) {
    const rec = state.notifTimers.get(nid);
    if (!rec || !rec.paused) return;
    rec.paused = false;
    rec.startedAt = Date.now();
    rec.timer = setTimeout(() => dismissNotif(nid), rec.remaining);
    const bar = document.querySelector(`.notif-card[data-nid="${nid}"] .notif-bar`);
    if (bar) bar.style.animationPlayState = 'running';
  }

  function pushTradeNotif(ev, opts = {}) {
    const { playAudio = true, durationMs = 9000, isPreview = false } = opts;
    const host = document.getElementById('trade-notifs');
    if (!host || !ev) return;

    const nid = `n${++state.notifSeq}`;
    const m = feedKindMeta(ev);
    const shortPair = String(ev.symbol || (ev.pair || '').split('/')[0] || '');
    const pnlHtml = (ev.pnl_abs !== null && ev.pnl_abs !== undefined)
      ? `<span class="mono ${ev.pnl_abs >= 0 ? (ev.kind === 'SCALE_OUT' ? 't-gold' : 't-teal') : 't-neg'}" style="font-weight:600;">${ev.kind === 'SCALE_OUT' ? 'Locked ' : ''}${dUsd(ev.pnl_abs)}${ev.profit_pct !== null && ev.profit_pct !== undefined ? ` (${ev.profit_pct >= 0 ? '+' : ''}${ev.profit_pct.toFixed(1)}%)` : ''}</span>`
      : '';
    const deltaHtml = ev.stake_delta
      ? `<span class="mono ${ev.stake_delta >= 0 ? 't-cyan' : 't-mut'}">${dDeltaInt(ev.stake_delta)}${state.privacy ? '' : ' stk'}</span>`
      : '';
    const tagText = ev.tag ? dTag(ev.tag) : '';

    const card = document.createElement('div');
    card.className = 'notif-card';
    card.dataset.nid = nid;
    card.dataset.tier = m.tier;
    card.style.setProperty('--notif-accent', m.accent);
    card.setAttribute('onmouseenter', `window.FleetApp.pauseNotif('${nid}')`);
    card.setAttribute('onmouseleave', `window.FleetApp.resumeNotif('${nid}')`);
    card.setAttribute('onclick', `window.FleetApp.clickNotif('${nid}','${esc(ev.uid || '')}')`);
    card.innerHTML = `
      <div class="notif-head">
        <div style="display:flex;align-items:center;gap:6px;min-width:0;flex-wrap:wrap;">
          <span class="f-badge mono ${m.badgeCls}">${m.dirHtml}${m.fullLbl}</span>
          <strong class="mono t-pri" style="font-size:12.5px;">${esc(shortPair)}</strong>
          <span class="pill mono ${ev.is_short ? 'p-neg' : 'p-teal'}" style="padding:0 5px;font-size:9.5px;">${ev.side ? ev.side[0] : ''} ${ev.leverage || 1}x</span>
          ${isPreview ? '<span class="pill p-dim mono" style="padding:0 4px;font-size:9px;">PREVIEW</span>' : ''}
        </div>
        <button class="notif-close" title="Dismiss" onclick="event.stopPropagation();window.FleetApp.dismissNotif('${nid}')">×</button>
      </div>
      <div class="notif-body mono tabular">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;">
          <span class="t-mut">${esc(dBot(ev.bot_id))} <span class="t-dim">#${ev.trade_id}</span> · <span class="t-pri">@${fmtPx(ev.price)}</span></span>
          ${deltaHtml}
        </div>
        ${(pnlHtml || tagText) ? `
          <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;margin-top:3px;">
            <span>${pnlHtml}</span>
            ${tagText ? `<span class="t-dim" style="font-size:10px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:165px;">${esc(tagText)}</span>` : ''}
          </div>` : ''}
      </div>
      <div class="notif-bar" style="animation-duration:${durationMs}ms;"></div>
    `;

    host.prepend(card);
    // Keep stack tidy (max 4 visible cards)
    while (host.children.length > 4) {
      const oldest = host.lastElementChild;
      if (oldest && oldest.dataset.nid) dismissNotif(oldest.dataset.nid);
      else break;
    }

    const rec = {
      paused: false,
      startedAt: Date.now(),
      remaining: durationMs,
      timer: setTimeout(() => dismissNotif(nid), durationMs),
    };
    state.notifTimers.set(nid, rec);

    if (playAudio) playTradeCue(ev.kind, ev.pnl_abs);
  }

  function processTradeFeedEvents(data) {
    const feed = data.trade_feed || [];
    if (!state.feedInitialized) {
      state.sessionStartTs = Number(data.generated_at || Math.floor(Date.now() / 1000));
      feed.forEach(ev => state.seenEventIds.add(ev.event_id));
      state.feedInitialized = true;
      return;
    }
    const fresh = [];
    for (const ev of feed) {
      if (state.seenEventIds.has(ev.event_id)) continue;
      state.seenEventIds.add(ev.event_id);
      if (Number(ev.ts || 0) >= state.sessionStartTs - 45) {
        fresh.push(ev);
      }
    }
    // Keep seenEventIds bounded so multi-day sessions stay flat in memory
    if (state.seenEventIds.size > 500) {
      const excess = state.seenEventIds.size - 400;
      let i = 0;
      for (const id of state.seenEventIds) {
        state.seenEventIds.delete(id);
        if (++i >= excess) break;
      }
    }
    if (!fresh.length) return;
    // Show up to 3 newest alerts in chronological order so newest sits at top; play highest-priority sound once
    const toShow = fresh.slice(0, 3).reverse();
    const prio = { EXIT: 4, ENTRY: 3, SCALE_OUT: 2, SCALE_IN: 1 };
    let topEv = toShow[0];
    toShow.forEach(ev => {
      if ((prio[ev.kind] || 0) >= (prio[topEv.kind] || 0)) topEv = ev;
      pushTradeNotif(ev, { playAudio: false });
    });
    playTradeCue(topEv.kind, topEv.pnl_abs);
  }

  /* ==================== FLOATING HERO HEADER TOOLTIPS ==================== */
  const HERO_TIPS = {
    bot:      ['Bot / Strategy', 'Instance name, strategy class, timeframe, and clickable warning/error badges (last 60m). Click any row to focus that bot.'],
    state:    ['State / Trades', 'Execution mode (DRY / LIVE / OFFLINE) and active open trade slots vs configured max_open_trades.'],
    curve:    ['Recent Equity Curve (21d)', 'Dynamically scaled to the recent 21-day min/max window so trends never flatten out as long-term history accumulates.'],
    balance:  ['Balance / Margin', 'Total wallet balance and % of balance currently locked as open position margin.'],
    open:     ['Open Profit', 'Live unrealized P&L across currently open positions and weighted return (%) on active stake.'],
    closed:   ['Closed / Win-Loss', 'Realized P&L from closed trades, winning/losing trade count, and closed win-rate %.'],
    risk:     ['Sharpe / Max DD / PF', 'Annualized Sharpe ratio from closed-trade daily returns, maximum drawdown %, and Profit Factor (gross wins ÷ gross losses).'],
    scaling:  ['Scale-Ins / Outs · Locked', 'Position adjustments parsed from native trade.orders[]: +IN additions, -OUT partial trims, avg fills/trade, and partial profit already locked in on open trades.'],
    delta:    ['Net Delta / Gross Lev', 'Signed net directional notional (Long +, Short -) and gross notional leverage relative to wallet balance.'],
    controls: ['Direct Bot Controls', 'StopBuy pauses new entries while managing existing trades; Reload re-reads the bot configuration via Freqtrade REST.'],
  };

  function showTip(key, el) {
    const tt = document.getElementById('fleet-tooltip');
    const info = HERO_TIPS[key];
    if (!tt || !info || !el) return;
    tt.innerHTML = `<div class="tt-title">${esc(info[0])}</div><div>${esc(info[1])}</div>`;
    const r = el.getBoundingClientRect();
    tt.classList.add('show');
    const tw = tt.offsetWidth || 250;
    const th = tt.offsetHeight || 68;
    let left = r.left + r.width / 2 - tw / 2;
    left = Math.max(10, Math.min(window.innerWidth - tw - 10, left));
    let top = r.top - th - 10;
    if (top < 10) top = r.bottom + 8;
    tt.style.left = `${Math.round(left)}px`;
    tt.style.top = `${Math.round(top)}px`;
  }

  function hideTip() {
    const tt = document.getElementById('fleet-tooltip');
    if (tt) tt.classList.remove('show');
  }

  function thHelp(key, label, extraClass = '') {
    return `<th class="th-help ${extraClass}" onmouseenter="window.FleetApp.showTip('${key}', this)" onmouseleave="window.FleetApp.hideTip()"><span>${label}</span></th>`;
  }

  async function fetchWithTimeout(url, options = {}, timeoutMs = 12000) {
    const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
    let timer = null;
    if (ctrl && timeoutMs > 0) {
      timer = setTimeout(() => ctrl.abort(), timeoutMs);
    }
    try {
      return await fetch(url, {
        ...options,
        ...(ctrl ? { signal: ctrl.signal } : {}),
      });
    } catch (err) {
      if (err && err.name === 'AbortError') {
        throw new Error(`Request timeout (${Math.round(timeoutMs / 1000)}s)`);
      }
      throw err;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async function apiGet(url, trackPerf = false, opts = {}) {
    const { timeoutMs = 12000, etag = null } = opts || {};
    const headers = { Accept: 'application/json' };
    if (etag) headers['If-None-Match'] = etag;
    const t0 = performance.now();
    const resp = await fetchWithTimeout(url, { headers, cache: 'no-store' }, timeoutMs);
    const dt = performance.now() - t0;
    const pollHdr = Number(resp.headers.get('X-Poll-Interval') || 0);
    if (Number.isFinite(pollHdr) && pollHdr >= 2) {
      updatePollInterval(pollHdr * 1000);
    }
    if (resp.status === 304) {
      if (trackPerf) {
        const p = state.perf;
        p.lastApiMs = dt;
        p.apiCalls += 1;
        p.notModified += 1;
        p.avgApiMs = p.apiCalls === 1 ? dt : (p.avgApiMs * 0.78 + dt * 0.22);
        p.lastSyncAt = Date.now();
      }
      return { __notModified: true, etag: resp.headers.get('ETag') || etag };
    }
    if (resp.status === 401) {
      if (!window.location.pathname.startsWith('/login')) {
        window.location.href = `/login?next=${encodeURIComponent(window.location.pathname + window.location.search)}`;
      }
      throw new Error('Authentication required');
    }
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    const text = await resp.text();
    const data = JSON.parse(text);
    const respEtag = resp.headers.get('ETag') || null;
    if (trackPerf) {
      const p = state.perf;
      p.lastApiMs = dt;
      p.apiCalls += 1;
      p.avgApiMs = p.apiCalls === 1 ? dt : (p.avgApiMs * 0.78 + dt * 0.22);
      p.payloadKb = text.length / 1024;
      p.lastSyncAt = Date.now();
    }
    if (etag !== null || respEtag) {
      return { __notModified: false, data, etag: respEtag };
    }
    return data;
  }

  function recordRenderPerf(ms, skipped = false) {
    const p = state.perf;
    if (skipped) {
      p.skipped += 1;
    } else {
      p.renders += 1;
      p.lastRenderMs = ms;
      p.avgRenderMs = p.renders === 1 ? ms : (p.avgRenderMs * 0.75 + ms * 0.25);
      p.domNodes = document.getElementsByTagName('*').length;
    }
    if (document.visibilityState === 'visible') renderPerfFooter();
  }

  function renderPerfFooter() {
    const el = document.getElementById('perf-footer');
    if (!el) return;
    const p = state.perf;
    const sum = state.fleet?.summary || {};
    const fpsCls = p.fps >= 55 ? 't-teal' : (p.fps >= 35 ? 't-gold' : 't-neg');
    const rndCls = p.lastRenderMs <= 8 ? 't-teal' : (p.lastRenderMs <= 24 ? 't-gold' : 't-neg');
    const apiCls = p.lastApiMs <= 120 ? 't-teal' : (p.lastApiMs <= 350 ? 't-gold' : 't-neg');
    const totalChecks = p.renders + p.skipped;
    const savedPct = totalChecks > 0 ? Math.round((p.skipped / totalChecks) * 100) : 0;
    const mem = performance && performance.memory ? performance.memory : null;
    const heapHtml = mem
      ? `<span class="perf-sep">·</span><span class="perf-item"><span class="perf-lbl">Heap</span><span class="perf-val">${(mem.usedJSHeapSize / 1048576).toFixed(1)} MB</span></span>`
      : '';
    const ageSec = p.lastSyncAt ? Math.max(0, Math.round((Date.now() - p.lastSyncAt) / 1000)) : null;
    const pollSec = Math.max(2, Math.round(state.pollIntervalMs / 1000));
    const botsLabel = sum.total_bots ? `${sum.online_bots ?? 0}/${sum.total_bots}` : '—';
    const botsCls = sum.total_bots && sum.online_bots === sum.total_bots ? 't-teal' : (sum.online_bots > 0 ? 't-gold' : 't-dim');
    const nmTag = p.notModified > 0 ? `<span class="t-dim"> · ${p.notModified}×304</span>` : '';
    const syncCls = state.consecutiveErrors > 0 ? 't-neg' : (ageSec !== null && ageSec > pollSec * 3 ? 't-gold' : '');

    morphHTML(el, `
      <div class="perf-group">
        <span class="perf-item"><span class="perf-dot" style="${state.consecutiveErrors > 0 ? 'background:#e86f7c;' : ''}"></span><span class="perf-lbl">Render</span><span class="perf-val ${rndCls}">${p.lastRenderMs.toFixed(1)}ms</span><span class="t-dim">(avg ${p.avgRenderMs.toFixed(1)}ms)</span></span>
        <span class="perf-sep">·</span>
        <span class="perf-item"><span class="perf-lbl">FPS</span><span class="perf-val ${fpsCls}">${Math.round(p.fps)}</span></span>
        <span class="perf-sep">·</span>
        <span class="perf-item"><span class="perf-lbl">Diff</span><span class="perf-val t-cyan">${p.renders}</span><span class="t-dim">paints /</span><span class="perf-val">${p.skipped}</span><span class="t-dim">skipped (${savedPct}%)</span></span>
        <span class="perf-sep">·</span>
        <span class="perf-item"><span class="perf-lbl">DOM</span><span class="perf-val">${p.domNodes || '—'}</span></span>
        ${heapHtml}
      </div>
      <div class="perf-group">
        <span class="perf-item"><span class="perf-lbl">API RTT</span><span class="perf-val ${apiCls}">${Math.round(p.lastApiMs)}ms</span><span class="t-dim">(avg ${Math.round(p.avgApiMs)}ms · ${p.payloadKb.toFixed(1)} KB${nmTag})</span></span>
        <span class="perf-sep">·</span>
        <span class="perf-item"><span class="perf-lbl">Bots</span><span class="perf-val ${botsCls}">${botsLabel}</span></span>
        <span class="perf-sep">·</span>
        <span class="perf-item"><span class="perf-lbl">Sync</span><span class="perf-val ${syncCls}">${ageSec === null ? '—' : `${ageSec}s ago`}</span><span class="t-dim">/ ${pollSec}s${state.pollWorker ? ' · bg' : ''}</span></span>
      </div>`);
  }

  async function apiPost(url, body, timeoutMs = 15000) {
    const resp = await fetchWithTimeout(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(body),
    }, timeoutMs);
    const data = await resp.json().catch(() => ({}));
    if (resp.status === 401) {
      if (!window.location.pathname.startsWith('/login')) {
        window.location.href = `/login?next=${encodeURIComponent(window.location.pathname + window.location.search)}`;
      }
      throw new Error('Authentication required');
    }
    if (!resp.ok) throw new Error(data.detail || `HTTP ${resp.status}`);
    return data;
  }

  function isTypingInStage() {
    const ae = document.activeElement;
    if (!ae) return false;
    const stage = document.getElementById('stage');
    return Boolean(stage && stage.contains(ae) && (ae.tagName === 'INPUT' || ae.tagName === 'TEXTAREA' || ae.tagName === 'SELECT'));
  }

  function updatePollInterval(ms) {
    const clamped = Math.max(2000, Math.min(120000, Math.round(Number(ms) || 5000)));
    if (clamped !== state.pollIntervalMs) {
      state.pollIntervalMs = clamped;
    }
  }

  function applyFleetData(data, opts = {}) {
    const { fromBroadcast = false, etag = null, etagKey = '' } = opts || {};
    state.fleet = data;
    state.consecutiveErrors = 0;
    if (data && data.poll_interval_seconds) {
      updatePollInterval(Number(data.poll_interval_seconds) * 1000);
    }
    if (etag) {
      state.summaryEtag = etag;
      state.summaryEtagKey = etagKey;
    }
    rebuildAliasCache(data.bots || []);
    // Always process trade notifications, favicon & document title — even when window is inactive!
    processTradeFeedEvents(data);
    updateFaviconAndTitle();

    const allTrades = [...(data.open_trades || []), ...(data.closed_trades || [])];
    if (!state.selectedUid || !allTrades.some(t => t.uid === state.selectedUid)) {
      state.selectedUid = allTrades.length ? allTrades[0].uid : null;
    }

    const onlineBots = (data.bots || []).filter(b => b.online);
    if (!state.chartBotId || !onlineBots.some(b => b.id === state.chartBotId)) {
      state.chartBotId = state.activeBot !== 'ALL' ? state.activeBot : (onlineBots[0]?.id || data.bots?.[0]?.id || null);
    }
    const chartBot = (data.bots || []).find(b => b.id === state.chartBotId);
    if (chartBot) {
      const botOpen = (data.open_trades || []).filter(t => t.bot_id === chartBot.id).map(t => t.pair);
      const candidates = [...new Set([...botOpen, ...(chartBot.whitelist || [])])];
      if (!state.chartPair || !candidates.includes(state.chartPair)) {
        state.chartPair = candidates[0] || null;
      }
      if (chartBot.timeframe && chartBot.timeframe !== '—' && !state._tfManual) {
        state.chartTf = chartBot.timeframe;
      }
    }

    if (!fromBroadcast && fleetBC) {
      try {
        fleetBC.postMessage({
          tabId: TAB_ID,
          scope: state.activeBot,
          histBins: state.histBins,
          etag: state.summaryEtag,
          data,
          ts: Date.now(),
        });
      } catch (_e) {}
    }

    // While tab/window is inactive, defer heavy DOM repaints until visible again (zero background GPU/CPU burn)
    if (document.visibilityState !== 'visible') {
      state._dirtyWhileHidden = true;
      return;
    }
    state._dirtyWhileHidden = false;
    paintActivePage();
  }

  function paintActivePage(forceOverview = false) {
    if (!state.fleet) return;
    renderHeader();
    renderSwitcher();
    if (state.page === 'overview') {
      if (!isTypingInStage()) renderOverview(forceOverview);
    } else if (state.page === 'chart') {
      if (!state.candlesData && state.chartBotId && state.chartPair) {
        loadCandles();
      } else {
        patchChartInspector();
        patchChartStats();
      }
    } else if (state.page === 'logs') {
      patchFleetHealthCard();
    }
    renderPerfFooter();
  }

  async function fetchFleet(force = false) {
    if (!force && state._fleetInFlight) return state._fleetInFlight;
    const run = (async () => {
      try {
        const etagKey = `${state.activeBot}|${state.histBins}`;
        const useEtag = (!force && state.summaryEtag && state.summaryEtagKey === etagKey && state.fleet)
          ? state.summaryEtag
          : null;
        const qs = new URLSearchParams({
          scope: state.activeBot,
          hist_bins: String(state.histBins),
          ...(force ? { force: 'true' } : {}),
        });
        const res = await apiGet(`/api/fleet/summary?${qs.toString()}`, true, {
          timeoutMs: 12000,
          etag: useEtag,
        });
        if (res && res.__notModified) {
          state.consecutiveErrors = 0;
          if (document.visibilityState === 'visible') {
            renderHeader();
            renderPerfFooter();
          }
          return;
        }
        const payload = res && res.data ? res.data : res;
        const nextEtag = res && res.etag ? res.etag : null;
        applyFleetData(payload, { fromBroadcast: false, etag: nextEtag, etagKey });
      } catch (err) {
        state.consecutiveErrors += 1;
        if (document.visibilityState === 'visible') {
          renderHeader(err.message);
          renderPerfFooter();
        }
      } finally {
        if (state._fleetInFlight === run) state._fleetInFlight = null;
      }
    })();
    state._fleetInFlight = run;
    return run;
  }

  function applyCandlesPayload(data) {
    state.candlesData = data;
    const nextHidden = new Set();
    (data.overlay_indicators || []).forEach(ind => {
      if (ind.default_on === false) nextHidden.add(ind.name);
    });
    (data.panes || []).forEach(p => {
      (p.series || []).forEach(ind => {
        if (ind.default_on === false) nextHidden.add(ind.name);
      });
    });
    state.hiddenSeries = nextHidden;
  }

  async function loadCandles(force = false) {
    if (!state.chartBotId || !state.chartPair) {
      state.candlesData = null;
      state.candlesError = null;
      renderChartPage();
      return;
    }
    const cacheKey = `${state.chartBotId}|${state.chartPair}|${state.chartTf}|${state.chartLimit}`;
    const cached = state.candlesCache.get(cacheKey);
    if (!force && cached && (Date.now() - cached.ts) < 60000) {
      state.candlesError = null;
      state.candlesLoading = false;
      applyCandlesPayload(cached.data);
      renderChartPage();
      return;
    }
    state.candlesLoading = true;
    state.candlesError = null;
    renderChartPage();
    try {
      const qs = new URLSearchParams({
        bot_id: state.chartBotId,
        pair: state.chartPair,
        timeframe: state.chartTf,
        limit: String(state.chartLimit),
        ...(force ? { force: 'true' } : {}),
      });
      const res = await apiGet(`/api/fleet/candles?${qs.toString()}`, false, { timeoutMs: 20000 });
      const data = (res && res.__notModified === false && res.data) ? res.data : res;
      state.candlesCache.set(cacheKey, { ts: Date.now(), data });
      if (state.candlesCache.size > 32) {
        const firstKey = state.candlesCache.keys().next().value;
        state.candlesCache.delete(firstKey);
      }
      applyCandlesPayload(data);
    } catch (err) {
      state.candlesData = null;
      state.candlesError = err.message;
      showToast(`Candle fetch failed (${state.chartTf}): ${err.message}`, true);
    } finally {
      state.candlesLoading = false;
      renderChartPage();
    }
  }

  async function loadLogs(isBackgroundPoll = false) {
    if (isBackgroundPoll && state._logsInFlight) return state._logsInFlight;
    const run = (async () => {
      try {
        const res = await apiGet('/api/fleet/logs?limit=60', false, { timeoutMs: 10000 });
        const data = (res && res.__notModified === false && res.data) ? res.data : res;
        const incoming = data.logs || [];

        const box = document.getElementById('logs-scroll-box');
        const userScrolledDown = Boolean(box && box.scrollTop > 24);

        if (isBackgroundPoll && (state.logsPaused || userScrolledDown)) {
          // Don't touch scroll position! Just show how many new entries arrived
          const prevTopTs = state.logsData[0]?.ts_ms || 0;
          const newer = incoming.filter(l => (l.ts_ms || 0) > prevTopTs).length;
          state.logsPendingCount = Math.max(state.logsPendingCount, newer);
          state._bufferedLogs = incoming;
          patchLogsPauseBanner();
          patchFleetHealthCard();
          return;
        }

        state.logsData = incoming;
        state._bufferedLogs = null;
        state.logsPendingCount = 0;

        if (state.page === 'logs') {
          if (state.logsShellMounted && box) {
            patchLogsListOnly();
            patchFleetHealthCard();
            patchLogsPauseBanner();
          } else {
            renderLogsPage();
          }
        }
      } catch (err) {
        if (!isBackgroundPoll) showToast(`Log fetch failed: ${err.message}`, true);
      } finally {
        if (state._logsInFlight === run) state._logsInFlight = null;
      }
    })();
    state._logsInFlight = run;
    return run;
  }

  /* ==================== STYLED ACTION MODALS & FREQTRADE PARITY ==================== */
  function findTradeByUid(uid) {
    const f = state.fleet;
    if (!f || !uid) return null;
    return (f.open_trades || []).find(t => t.uid === uid) || (f.closed_trades || []).find(t => t.uid === uid) || null;
  }

  function findBotById(botId) {
    return (state.fleet?.bots || []).find(b => b.id === botId) || null;
  }

  function findPairLock(botId, pair) {
    const b = findBotById(botId);
    if (!b || !pair) return null;
    return (b.locks || []).find(lk => lk.pair === pair) || null;
  }

  function isPairBlacklisted(botId, pair) {
    const b = findBotById(botId);
    if (!b || !pair) return false;
    return (b.blacklist || []).includes(pair);
  }

  function closeActionMenu() {
    const el = document.getElementById('fleet-action-menu');
    if (!el) return;
    el.classList.remove('open');
    el.setAttribute('aria-hidden', 'true');
    el.innerHTML = '';
    state._actionMenu = null;
  }

  function closeModal() {
    const rootEl = document.getElementById('fleet-modal-root');
    if (!rootEl) return;
    rootEl.classList.remove('open');
    rootEl.setAttribute('aria-hidden', 'true');
    rootEl.innerHTML = '';
    state._activeModal = null;
  }

  const ACTION_SPEC = {
    start:             { title: 'Start Bot',           badge: 'BOT CONTROL',   sev: 'info',   btn: 'Start Bot',        desc: 'Resumes automated entry scanning and trade management on this instance.' },
    stop:              { title: 'Stop Bot',            badge: 'HIGH IMPACT',   sev: 'danger', btn: 'Stop Bot',         desc: 'Stops the trading loop completely. Existing positions will NOT be managed while stopped.' },
    stopbuy:           { title: 'Pause Entries (StopBuy)', badge: 'CAUTION',   sev: 'warn',   btn: 'Pause Entries',    desc: 'Halts new trade entries while continuing to manage stoplosses and exits on open positions.' },
    reload_config:     { title: 'Reload Configuration', badge: 'BOT CONTROL',  sev: 'info',   btn: 'Reload Config',    desc: 'Reloads config files and strategy parameters from disk via Freqtrade REST.' },
    forceexit:         { title: 'Force Exit Position', badge: 'LIVE ORDER',    sev: 'danger', btn: 'Force Exit',       desc: 'Submits an immediate exit order to close (or partially trim) this open trade on the exchange.' },
    forceenter:        { title: 'Force Enter Position', badge: 'LIVE ORDER',   sev: 'warn',   btn: 'Force Enter',      desc: 'Submits a manual entry or position increase order bypassing strategy entry signals.' },
    cancel_open_order: { title: 'Cancel Open Order',   badge: 'ORDER ACTION',  sev: 'warn',   btn: 'Cancel Order',     desc: 'Cancels any currently unfilled exchange order attached to this trade.' },
    reload_trade:      { title: 'Reload Trade from Exchange', badge: 'SYNC',   sev: 'info',   btn: 'Reload Trade',     desc: 'Re-fetches exchange order fills and reconciles this trade state in Freqtrade.' },
    delete_trade:      { title: 'Delete Trade from Database', badge: 'DESTRUCTIVE', sev: 'danger', btn: 'Delete Trade', desc: 'Permanently removes this trade record from the bot SQLite database without placing an exchange order.' },
    lock_pair:         { title: 'Lock Trading Pair',   badge: 'RISK CONTROL',  sev: 'warn',   btn: 'Lock Pair',        desc: 'Blocks new entries on this pair until the selected expiry timestamp.' },
    unlock_pair:       { title: 'Unlock Trading Pair', badge: 'RISK CONTROL',  sev: 'info',   btn: 'Unlock Pair',      desc: 'Removes the active pair lock so the strategy can trade this asset again.' },
    blacklist_add:     { title: 'Blacklist Pair',      badge: 'PAIR FILTER',   sev: 'danger', btn: 'Add to Blacklist', desc: 'Adds this pair to the bot runtime blacklist (excludes it from future entries).' },
    blacklist_remove:  { title: 'Remove from Blacklist', badge: 'PAIR FILTER', sev: 'info',   btn: 'Un-blacklist',     desc: 'Removes this pair from the runtime blacklist so it can re-enter the whitelist.' },
  };

  function actionSummaryLabel(action, extra = {}) {
    if (action === 'forceexit') {
      const ot = extra.ordertype ? ` (${extra.ordertype})` : '';
      const amt = extra.amount ? ` · qty ${extra.amount}` : '';
      return `Force Exit #${extra.tradeid || ''}${ot}${amt}`;
    }
    if (action === 'forceenter') {
      const sd = extra.side ? ` ${String(extra.side).toUpperCase()}` : '';
      return `Force Enter${sd} ${extra.pair || ''}`;
    }
    if (action === 'lock_pair') return `Lock ${extra.pair || ''}`;
    if (action === 'unlock_pair') return `Unlock ${extra.pair || `#${extra.lockid || ''}`}`;
    if (action === 'blacklist_add') return `Blacklist ${extra.pair || ''}`;
    if (action === 'blacklist_remove') return `Un-blacklist ${extra.pair || ''}`;
    return extra.tradeid ? `${action} #${extra.tradeid}` : action;
  }

  async function executeBotAction(botId, action, extra = {}) {
    const busyKey = `${botId}:${action}:${extra.tradeid || extra.pair || ''}`;
    if (state._busyActions.has(busyKey)) return;
    const label = actionSummaryLabel(action, extra);
    state._busyActions.add(busyKey);
    if (state.page === 'overview') renderOverview(true);
    try {
      await apiPost(`/api/fleet/bots/${encodeURIComponent(botId)}/action`, { action, ...extra });
      showToast(`${dBot(botId)}: ${label} executed`);
      state.summaryEtag = null;
      await fetchFleet(true);
    } catch (err) {
      showToast(`${dBot(botId)} ${label} failed: ${err.message}`, true);
    } finally {
      state._busyActions.delete(busyKey);
      if (state.page === 'overview') renderOverview(true);
    }
  }

  function openConfirmModal(cfg) {
    closeActionMenu();
    const rootEl = document.getElementById('fleet-modal-root');
    if (!rootEl) return;
    const sev = cfg.severity || 'info';
    const badgeCls = sev === 'danger' ? 'p-neg' : (sev === 'warn' ? 'p-gold' : 'p-teal');
    const btnCls = sev === 'danger' ? 'n-btn-danger-solid' : (sev === 'warn' ? 'n-btn-warn-solid' : 'n-btn-primary');
    const rows = cfg.details || [];

    state._activeModal = {
      onConfirm: () => {
        const chk = document.getElementById('fleet-skip-chk');
        if (chk) setSkipConfirm(chk.checked);
        closeModal();
        if (typeof cfg.onConfirm === 'function') cfg.onConfirm();
      },
    };

    rootEl.innerHTML = `
      <div class="n-modal" data-severity="${sev}" role="dialog" aria-modal="true" onclick="event.stopPropagation()">
        <div class="n-modal-head">
          <div>
            <span class="pill mono ${badgeCls}" style="font-size:10px;padding:1px 6px;">${esc(cfg.badge || 'CONFIRMATION')}</span>
            <div class="n-modal-title">${esc(cfg.title || 'Confirm Action')}</div>
          </div>
          <button class="n-modal-close" aria-label="Close" onclick="window.FleetApp.closeModal()">×</button>
        </div>
        ${cfg.description ? `<p class="n-modal-desc">${esc(cfg.description)}</p>` : ''}
        ${rows.length ? `
          <div class="n-well n-modal-summary mono tabular">
            ${rows.map(([k, v, cls]) => `
              <div class="n-modal-kv">
                <span class="t-dim">${esc(k)}</span>
                <span class="${cls || 't-pri'}" style="font-weight:600;text-align:right;">${v}</span>
              </div>`).join('')}
          </div>` : ''}
        <label class="n-modal-chk">
          <input type="checkbox" id="fleet-skip-chk" ${state.skipConfirm ? 'checked' : ''} />
          <span>Skip confirmation popups for future actions</span>
        </label>
        <div class="n-modal-foot">
          <button class="n-btn" onclick="window.FleetApp.closeModal()">Cancel</button>
          <button class="n-btn ${btnCls}" id="fleet-modal-confirm-btn" onclick="window.FleetApp._confirmModal()">${esc(cfg.confirmLabel || 'Confirm')}</button>
        </div>
      </div>`;
    rootEl.classList.add('open');
    rootEl.setAttribute('aria-hidden', 'false');
    const cBtn = document.getElementById('fleet-modal-confirm-btn');
    if (cBtn) cBtn.focus();
  }

  function runBotAction(botId, action, extra = {}) {
    closeActionMenu();
    if (state.skipConfirm) {
      executeBotAction(botId, action, extra);
      return;
    }
    const spec = ACTION_SPEC[action] || {
      title: `Confirm ${action}`,
      badge: 'ACTION',
      sev: 'warn',
      btn: 'Confirm',
      desc: 'Submit this action to the Freqtrade REST API.',
    };
    const details = [['Bot Instance', esc(dBot(botId)), 't-pri']];
    if (extra.pair) details.push(['Pair', esc(extra.pair), 't-pri']);
    if (extra.tradeid) details.push(['Trade ID', `#${esc(extra.tradeid)}`, 't-pri']);
    if (extra.side) details.push(['Side', esc(String(extra.side).toUpperCase()), extra.side === 'short' ? 't-neg' : 't-teal']);
    if (extra.ordertype) details.push(['Order Type', esc(String(extra.ordertype).toUpperCase()), 't-cyan']);
    if (extra.amount !== undefined && extra.amount !== null) details.push(['Exit Amount', esc(dQty(extra.amount)), 't-gold']);
    if (extra.price !== undefined && extra.price !== null) details.push(['Limit Price', esc(fmtPx(extra.price)), 't-pri']);
    if (extra.stakeamount !== undefined && extra.stakeamount !== null) details.push(['Stake Amount', dUsdPlain(extra.stakeamount, 2), 't-pri']);
    if (extra.leverage !== undefined && extra.leverage !== null) details.push(['Leverage', `${esc(extra.leverage)}x`, 't-gold']);
    if (extra.entry_tag) details.push(['Entry Tag', esc(dTag(extra.entry_tag)), 't-cyan']);
    if (extra.until) details.push(['Lock Until (UTC)', esc(extra.until), 't-gold']);
    if (extra.reason) details.push(['Reason', esc(extra.reason), 't-mut']);

    openConfirmModal({
      title: spec.title,
      badge: spec.badge,
      severity: spec.sev,
      description: spec.desc,
      details,
      confirmLabel: spec.btn,
      onConfirm: () => executeBotAction(botId, action, extra),
    });
  }

  /* ---- Parameterized Modal 1: Force Exit (Full / Partial, Limit / Market) ---- */
  function openForceExitModal(botId, tradeUid) {
    closeActionMenu();
    const t = findTradeByUid(tradeUid);
    if (!t || !t.is_open) return;
    const rootEl = document.getElementById('fleet-modal-root');
    if (!rootEl) return;

    const formState = { ordertype: 'limit', pct: 100, amount: t.amount };
    const renderBody = () => {
      const isPartial = formState.pct < 100;
      const amtStr = formState.amount ? Number(formState.amount).toPrecision(6).replace(/\.?0+$/, '') : '';
      rootEl.innerHTML = `
        <div class="n-modal" data-severity="danger" role="dialog" aria-modal="true" onclick="event.stopPropagation()">
          <div class="n-modal-head">
            <div>
              <span class="pill mono p-neg" style="font-size:10px;padding:1px 6px;">FORCE EXIT</span>
              <div class="n-modal-title">${esc(t.pair.replace('/USDC:USDC', ''))} · ${esc(dBot(t.bot_id))} #${t.id}</div>
            </div>
            <button class="n-modal-close" aria-label="Close" onclick="window.FleetApp.closeModal()">×</button>
          </div>
          <div class="n-well n-modal-summary mono tabular">
            <div class="n-modal-kv"><span class="t-dim">Position</span><span class="${t.is_short ? 't-neg' : 't-teal'}">${t.side} ${t.leverage}x · Qty ${dQty(t.amount)}</span></div>
            <div class="n-modal-kv"><span class="t-dim">Current P&amp;L</span><span class="${t.profit_abs >= 0 ? 't-teal' : 't-neg'}">${t.profit_pct >= 0 ? '+' : ''}${t.profit_pct.toFixed(2)}% (${dUsd(t.profit_abs)})</span></div>
          </div>
          <div class="n-modal-form">
            <div class="n-field">
              <span class="n-field-lbl">Order Type</span>
              <div class="n-preset-row">
                <button class="f-pill mono" data-active="${formState.ordertype === 'limit'}" onclick="window.FleetApp._feSet('ordertype','limit')">Limit</button>
                <button class="f-pill mono" data-active="${formState.ordertype === 'market'}" onclick="window.FleetApp._feSet('ordertype','market')">Market</button>
              </div>
            </div>
            <div class="n-field">
              <span class="n-field-lbl">Exit Size (${isPartial ? `Partial ${formState.pct}%` : 'Full 100%'})</span>
              <div class="n-preset-row">
                ${[25, 50, 75, 100].map(p => `<button class="f-pill mono" data-active="${formState.pct === p}" onclick="window.FleetApp._feSet('pct',${p})">${p === 100 ? '100% Full' : `${p}%`}</button>`).join('')}
              </div>
              <input id="fe-amount-inp" class="n-input" type="number" step="any" min="0" value="${esc(amtStr)}" placeholder="Exact amount (blank = full exit)"
                oninput="window.FleetApp._feAmt(this.value)" />
            </div>
          </div>
          <label class="n-modal-chk">
            <input type="checkbox" id="fleet-skip-chk" ${state.skipConfirm ? 'checked' : ''} onchange="window.FleetApp._syncSkipFromChk(this.checked)" />
            <span>Skip confirmation popups for future actions</span>
          </label>
          <div class="n-modal-foot">
            <button class="n-btn" onclick="window.FleetApp.closeModal()">Cancel</button>
            <button class="n-btn n-btn-danger-solid" onclick="window.FleetApp._feSubmit()">${state.skipConfirm ? `Execute ${isPartial ? 'Partial ' : ''}Exit` : 'Review & Confirm →'}</button>
          </div>
        </div>`;
    };

    state._activeModal = {
      feState: formState,
      feRender: renderBody,
      feTrade: t,
      feSubmit: () => {
        const chk = document.getElementById('fleet-skip-chk');
        if (chk) setSkipConfirm(chk.checked);
        const extra = { tradeid: String(t.id), pair: t.pair, ordertype: formState.ordertype };
        const parsedAmt = parseFloat(formState.amount);
        if (formState.pct < 100 && Number.isFinite(parsedAmt) && parsedAmt > 0 && parsedAmt < t.amount) {
          extra.amount = Number(parsedAmt.toPrecision(6));
        }
        closeModal();
        runBotAction(t.bot_id, 'forceexit', extra);
      },
    };
    renderBody();
    rootEl.classList.add('open');
    rootEl.setAttribute('aria-hidden', 'false');
  }

  /* ---- Parameterized Modal 2: Force Enter / Increase Position ---- */
  function openForceEnterModal(botId, pair, defaultSide = 'long', tradeUid = null) {
    closeActionMenu();
    const b = findBotById(botId);
    const t = tradeUid ? findTradeByUid(tradeUid) : null;
    if (!b || !pair) return;
    const rootEl = document.getElementById('fleet-modal-root');
    if (!rootEl) return;

    const formState = {
      side: t ? (t.is_short ? 'short' : 'long') : (defaultSide === 'short' ? 'short' : 'long'),
      ordertype: 'market',
      price: t ? String(t.current_rate || '') : '',
      stakeamount: '',
      leverage: t ? String(t.leverage || '') : '',
      entry_tag: t ? 'manual_adjust' : 'force_entry',
    };
    const isAdjust = Boolean(t && t.is_open);

    const renderBody = () => {
      rootEl.innerHTML = `
        <div class="n-modal" data-severity="warn" role="dialog" aria-modal="true" onclick="event.stopPropagation()">
          <div class="n-modal-head">
            <div>
              <span class="pill mono p-gold" style="font-size:10px;padding:1px 6px;">${isAdjust ? 'INCREASE POSITION' : 'FORCE ENTER'}</span>
              <div class="n-modal-title">${esc(pair.replace('/USDC:USDC', ''))} · ${esc(dBot(b.id))}</div>
            </div>
            <button class="n-modal-close" aria-label="Close" onclick="window.FleetApp.closeModal()">×</button>
          </div>
          ${!b.force_entry_enable ? `<div class="n-modal-warn-box">${ico('alert')}<span>Bot config reports <code>force_entry_enable: false</code>. Freqtrade will reject manual entries unless enabled in config.</span></div>` : ''}
          <div class="n-modal-form">
            <div class="n-field-row">
              <div class="n-field">
                <span class="n-field-lbl">Direction</span>
                <div class="n-preset-row">
                  <button class="f-pill mono" data-active="${formState.side === 'long'}" ${isAdjust ? 'disabled' : ''} onclick="window.FleetApp._fenSet('side','long')">Long</button>
                  <button class="f-pill mono" data-active="${formState.side === 'short'}" ${isAdjust ? 'disabled' : ''} onclick="window.FleetApp._fenSet('side','short')">Short</button>
                </div>
              </div>
              <div class="n-field">
                <span class="n-field-lbl">Order Type</span>
                <div class="n-preset-row">
                  <button class="f-pill mono" data-active="${formState.ordertype === 'market'}" onclick="window.FleetApp._fenSet('ordertype','market')">Market</button>
                  <button class="f-pill mono" data-active="${formState.ordertype === 'limit'}" onclick="window.FleetApp._fenSet('ordertype','limit')">Limit</button>
                </div>
              </div>
            </div>
            ${formState.ordertype === 'limit' ? `
              <div class="n-field">
                <span class="n-field-lbl">Limit Price (optional)</span>
                <input class="n-input" type="number" step="any" value="${esc(formState.price)}" placeholder="Leave blank for ticker rate"
                  oninput="window.FleetApp._fenField('price', this.value)" />
              </div>` : ''}
            <div class="n-field-row">
              <div class="n-field">
                <span class="n-field-lbl">Stake (${esc(b.stake_currency || 'USDC')})</span>
                <input class="n-input" type="number" step="any" min="0" value="${esc(formState.stakeamount)}" placeholder="Bot default"
                  oninput="window.FleetApp._fenField('stakeamount', this.value)" />
              </div>
              <div class="n-field">
                <span class="n-field-lbl">Leverage (optional)</span>
                <input class="n-input" type="number" step="0.5" min="1" value="${esc(formState.leverage)}" placeholder="Strategy default"
                  oninput="window.FleetApp._fenField('leverage', this.value)" />
              </div>
            </div>
            <div class="n-field">
              <span class="n-field-lbl">Entry Tag</span>
              <input class="n-input" type="text" value="${esc(formState.entry_tag)}" placeholder="force_entry"
                oninput="window.FleetApp._fenField('entry_tag', this.value)" />
            </div>
          </div>
          <label class="n-modal-chk">
            <input type="checkbox" id="fleet-skip-chk" ${state.skipConfirm ? 'checked' : ''} onchange="window.FleetApp._syncSkipFromChk(this.checked)" />
            <span>Skip confirmation popups for future actions</span>
          </label>
          <div class="n-modal-foot">
            <button class="n-btn" onclick="window.FleetApp.closeModal()">Cancel</button>
            <button class="n-btn n-btn-warn-solid" onclick="window.FleetApp._fenSubmit()">${state.skipConfirm ? (isAdjust ? 'Execute Increase' : 'Execute Force Enter') : 'Review & Confirm →'}</button>
          </div>
        </div>`;
    };

    state._activeModal = {
      fenState: formState,
      fenRender: renderBody,
      fenSubmit: () => {
        const chk = document.getElementById('fleet-skip-chk');
        if (chk) setSkipConfirm(chk.checked);
        const extra = { pair, side: formState.side, ordertype: formState.ordertype };
        const px = parseFloat(formState.price);
        if (formState.ordertype === 'limit' && Number.isFinite(px) && px > 0) extra.price = px;
        const stk = parseFloat(formState.stakeamount);
        if (Number.isFinite(stk) && stk > 0) extra.stakeamount = stk;
        const lev = parseFloat(formState.leverage);
        if (Number.isFinite(lev) && lev >= 1) extra.leverage = lev;
        if (formState.entry_tag && formState.entry_tag.trim()) extra.entry_tag = formState.entry_tag.trim();
        closeModal();
        runBotAction(b.id, 'forceenter', extra);
      },
    };
    renderBody();
    rootEl.classList.add('open');
    rootEl.setAttribute('aria-hidden', 'false');
  }

  /* ---- Parameterized Modal 3: Lock / Unlock Pair ---- */
  function openLockPairModal(botId, pair) {
    closeActionMenu();
    const b = findBotById(botId);
    if (!b || !pair) return;
    const rootEl = document.getElementById('fleet-modal-root');
    if (!rootEl) return;

    const existing = findPairLock(botId, pair);
    const formState = { hours: 4, side: '*', reason: 'Manual lock from Fleet Deck' };
    const fmtUntil = (hrs) => {
      const dt = new Date(Date.now() + hrs * 3600 * 1000);
      return dt.toISOString().slice(0, 19).replace('T', ' ');
    };

    const renderBody = () => {
      const untilStr = fmtUntil(formState.hours);
      rootEl.innerHTML = `
        <div class="n-modal" data-severity="warn" role="dialog" aria-modal="true" onclick="event.stopPropagation()">
          <div class="n-modal-head">
            <div>
              <span class="pill mono p-gold" style="font-size:10px;padding:1px 6px;">PAIR LOCK</span>
              <div class="n-modal-title">${esc(pair.replace('/USDC:USDC', ''))} · ${esc(dBot(b.id))}</div>
            </div>
            <button class="n-modal-close" aria-label="Close" onclick="window.FleetApp.closeModal()">×</button>
          </div>
          ${existing ? `
            <div class="n-modal-warn-box" style="justify-content:space-between;">
              <span style="display:inline-flex;align-items:center;gap:6px;">${ico('lock')}<span>Locked (${esc(existing.side)}) until ${esc(existing.until)}</span></span>
              <button class="n-btn" style="padding:3px 8px;" onclick="window.FleetApp.closeModal();window.FleetApp.botAction('${esc(b.id)}','unlock_pair',{lockid:${existing.id},pair:'${esc(pair)}'})">${ico('unlock', true)}<span>Unlock</span></button>
            </div>` : ''}
          <div class="n-modal-form">
            <div class="n-field">
              <span class="n-field-lbl">Lock Duration (Until ${esc(untilStr)} UTC)</span>
              <div class="n-preset-row">
                ${[[1,'1h'],[4,'4h'],[12,'12h'],[24,'24h'],[72,'3d'],[168,'7d']].map(([h, lbl]) => `
                  <button class="f-pill mono" data-active="${formState.hours === h}" onclick="window.FleetApp._lkSet('hours',${h})">${lbl}</button>
                `).join('')}
              </div>
            </div>
            <div class="n-field">
              <span class="n-field-lbl">Lock Side</span>
              <div class="n-preset-row">
                <button class="f-pill mono" data-active="${formState.side === '*'}" onclick="window.FleetApp._lkSet('side','*')">Both (*)</button>
                <button class="f-pill mono" data-active="${formState.side === 'long'}" onclick="window.FleetApp._lkSet('side','long')">Long only</button>
                <button class="f-pill mono" data-active="${formState.side === 'short'}" onclick="window.FleetApp._lkSet('side','short')">Short only</button>
              </div>
            </div>
            <div class="n-field">
              <span class="n-field-lbl">Reason</span>
              <input class="n-input" type="text" value="${esc(formState.reason)}" oninput="window.FleetApp._lkField('reason', this.value)" />
            </div>
          </div>
          <label class="n-modal-chk">
            <input type="checkbox" id="fleet-skip-chk" ${state.skipConfirm ? 'checked' : ''} onchange="window.FleetApp._syncSkipFromChk(this.checked)" />
            <span>Skip confirmation popups for future actions</span>
          </label>
          <div class="n-modal-foot">
            <button class="n-btn" onclick="window.FleetApp.closeModal()">Cancel</button>
            <button class="n-btn n-btn-warn-solid" onclick="window.FleetApp._lkSubmit()">${state.skipConfirm ? 'Lock Pair' : 'Review & Confirm →'}</button>
          </div>
        </div>`;
    };

    state._activeModal = {
      lkState: formState,
      lkRender: renderBody,
      lkSubmit: () => {
        const chk = document.getElementById('fleet-skip-chk');
        if (chk) setSkipConfirm(chk.checked);
        const until = fmtUntil(formState.hours);
        closeModal();
        runBotAction(b.id, 'lock_pair', { pair, until, side: formState.side, reason: formState.reason });
      },
    };
    renderBody();
    rootEl.classList.add('open');
    rootEl.setAttribute('aria-hidden', 'false');
  }

  /* ---- Floating Per-Trade / Per-Pair Action Menu ---- */
  function positionFloatingMenu(el, anchorEl) {
    el.classList.add('open');
    el.setAttribute('aria-hidden', 'false');
    const r = anchorEl.getBoundingClientRect();
    const mw = el.offsetWidth || 224;
    const mh = el.offsetHeight || 240;
    let left = r.right - mw;
    if (left < 10) left = Math.min(window.innerWidth - mw - 10, r.left);
    left = Math.max(10, Math.min(window.innerWidth - mw - 10, left));
    let top = r.bottom + 6;
    if (top + mh > window.innerHeight - 10) {
      top = Math.max(10, r.top - mh - 6);
    }
    el.style.left = `${Math.round(left)}px`;
    el.style.top = `${Math.round(top)}px`;
  }

  function openTradeActionMenu(ev, tradeUid) {
    if (ev) ev.stopPropagation();
    const anchor = ev && ev.currentTarget ? ev.currentTarget : null;
    const t = findTradeByUid(tradeUid);
    const el = document.getElementById('fleet-action-menu');
    if (!t || !el || !anchor) return;
    if (state._actionMenu === `trade:${tradeUid}`) {
      closeActionMenu();
      return;
    }
    const lk = findPairLock(t.bot_id, t.pair);
    const isBl = isPairBlacklisted(t.bot_id, t.pair);
    const shortPair = t.pair.replace('/USDC:USDC', '');

    el.innerHTML = `
      <div class="n-am-head mono">
        <strong class="t-pri">${esc(shortPair)} #${t.id}</strong>
        <span>${esc(dBot(t.bot_id))}</span>
      </div>
      ${t.is_open ? `
        <button class="n-am-item danger" onclick="window.FleetApp.botAction('${esc(t.bot_id)}','forceexit',{tradeid:'${t.id}',pair:'${esc(t.pair)}',ordertype:'limit'})"><span class="n-am-lbl">${ico('exitLimit')}<span>Force Exit (Limit)</span></span></button>
        <button class="n-am-item danger" onclick="window.FleetApp.botAction('${esc(t.bot_id)}','forceexit',{tradeid:'${t.id}',pair:'${esc(t.pair)}',ordertype:'market'})"><span class="n-am-lbl">${ico('bolt')}<span>Force Exit (Market)</span></span></button>
        <button class="n-am-item warn" onclick="window.FleetApp.openForceExitModal('${esc(t.bot_id)}','${esc(t.uid)}')"><span class="n-am-lbl">${ico('partial')}<span>Partial Force Exit…</span></span></button>
        <button class="n-am-item pos" onclick="window.FleetApp.openForceEnterModal('${esc(t.bot_id)}','${esc(t.pair)}','${t.is_short ? 'short' : 'long'}','${esc(t.uid)}')"><span class="n-am-lbl">${ico('plus')}<span>Increase Position…</span></span></button>
        <div class="n-am-sep"></div>
        <button class="n-am-item warn" onclick="window.FleetApp.botAction('${esc(t.bot_id)}','cancel_open_order',{tradeid:'${t.id}',pair:'${esc(t.pair)}'})"><span class="n-am-lbl">${ico('ban')}<span>Cancel Open Order</span></span>${t.has_open_orders ? '<span class="pill p-gold" style="padding:0 4px;font-size:9px;">OPEN</span>' : ''}</button>
        <button class="n-am-item" onclick="window.FleetApp.botAction('${esc(t.bot_id)}','reload_trade',{tradeid:'${t.id}',pair:'${esc(t.pair)}'})"><span class="n-am-lbl">${ico('refresh')}<span>Reload Trade</span></span></button>
      ` : `
        <button class="n-am-item pos" onclick="window.FleetApp.openForceEnterModal('${esc(t.bot_id)}','${esc(t.pair)}','${t.is_short ? 'short' : 'long'}',null)"><span class="n-am-lbl">${ico('plus')}<span>Force Enter Pair…</span></span></button>
        <button class="n-am-item" onclick="window.FleetApp.botAction('${esc(t.bot_id)}','reload_trade',{tradeid:'${t.id}',pair:'${esc(t.pair)}'})"><span class="n-am-lbl">${ico('refresh')}<span>Reload Trade</span></span></button>
      `}
      ${lk
        ? `<button class="n-am-item pos" onclick="window.FleetApp.botAction('${esc(t.bot_id)}','unlock_pair',{lockid:${lk.id},pair:'${esc(t.pair)}'})"><span class="n-am-lbl">${ico('unlock')}<span>Unlock Pair</span></span></button>`
        : `<button class="n-am-item warn" onclick="window.FleetApp.openLockPairModal('${esc(t.bot_id)}','${esc(t.pair)}')"><span class="n-am-lbl">${ico('lock')}<span>Lock Pair…</span></span></button>`}
      ${isBl
        ? `<button class="n-am-item pos" onclick="window.FleetApp.botAction('${esc(t.bot_id)}','blacklist_remove',{pair:'${esc(t.pair)}'})"><span class="n-am-lbl">${ico('check')}<span>Un-blacklist Pair</span></span></button>`
        : `<button class="n-am-item danger" onclick="window.FleetApp.botAction('${esc(t.bot_id)}','blacklist_add',{pair:'${esc(t.pair)}'})"><span class="n-am-lbl">${ico('ban')}<span>Blacklist Pair</span></span></button>`}
      <div class="n-am-sep"></div>
      <button class="n-am-item danger" onclick="window.FleetApp.botAction('${esc(t.bot_id)}','delete_trade',{tradeid:'${t.id}',pair:'${esc(t.pair)}'})"><span class="n-am-lbl">${ico('trash')}<span>Delete Trade (DB)</span></span></button>`;

    state._actionMenu = `trade:${tradeUid}`;
    positionFloatingMenu(el, anchor);
  }

  function openPairActionMenu(ev, botId, pair) {
    if (ev) ev.stopPropagation();
    const anchor = ev && ev.currentTarget ? ev.currentTarget : null;
    const b = findBotById(botId);
    const el = document.getElementById('fleet-action-menu');
    if (!b || !pair || !el || !anchor) return;
    if (state._actionMenu === `pair:${botId}:${pair}`) {
      closeActionMenu();
      return;
    }
    const lk = findPairLock(botId, pair);
    const isBl = isPairBlacklisted(botId, pair);
    const openTr = (state.fleet?.open_trades || []).find(t => t.bot_id === botId && t.pair === pair);
    const shortPair = pair.replace('/USDC:USDC', '');

    el.innerHTML = `
      <div class="n-am-head mono">
        <strong class="t-pri">${esc(shortPair)}</strong>
        <span>${esc(dBot(botId))}</span>
      </div>
      <button class="n-am-item pos" onclick="window.FleetApp.openForceEnterModal('${esc(botId)}','${esc(pair)}','long',null)"><span class="n-am-lbl">${ico('trendUp')}<span>Force Enter Long…</span></span></button>
      <button class="n-am-item danger" onclick="window.FleetApp.openForceEnterModal('${esc(botId)}','${esc(pair)}','short',null)"><span class="n-am-lbl">${ico('trendDown')}<span>Force Enter Short…</span></span></button>
      ${openTr ? `
        <div class="n-am-sep"></div>
        <button class="n-am-item warn" onclick="window.FleetApp.openForceExitModal('${esc(botId)}','${esc(openTr.uid)}')"><span class="n-am-lbl">${ico('partial')}<span>Force Exit #${openTr.id}…</span></span></button>
        <button class="n-am-item warn" onclick="window.FleetApp.botAction('${esc(botId)}','cancel_open_order',{tradeid:'${openTr.id}',pair:'${esc(pair)}'})"><span class="n-am-lbl">${ico('ban')}<span>Cancel Open Order</span></span></button>
        <button class="n-am-item" onclick="window.FleetApp.botAction('${esc(botId)}','reload_trade',{tradeid:'${openTr.id}',pair:'${esc(pair)}'})"><span class="n-am-lbl">${ico('refresh')}<span>Reload Trade #${openTr.id}</span></span></button>
      ` : ''}
      <div class="n-am-sep"></div>
      ${lk
        ? `<button class="n-am-item pos" onclick="window.FleetApp.botAction('${esc(botId)}','unlock_pair',{lockid:${lk.id},pair:'${esc(pair)}'})"><span class="n-am-lbl">${ico('unlock')}<span>Unlock Pair</span></span></button>`
        : `<button class="n-am-item warn" onclick="window.FleetApp.openLockPairModal('${esc(botId)}','${esc(pair)}')"><span class="n-am-lbl">${ico('lock')}<span>Lock Pair…</span></span></button>`}
      ${isBl
        ? `<button class="n-am-item pos" onclick="window.FleetApp.botAction('${esc(botId)}','blacklist_remove',{pair:'${esc(pair)}'})"><span class="n-am-lbl">${ico('check')}<span>Un-blacklist Pair</span></span></button>`
        : `<button class="n-am-item danger" onclick="window.FleetApp.botAction('${esc(botId)}','blacklist_add',{pair:'${esc(pair)}'})"><span class="n-am-lbl">${ico('ban')}<span>Blacklist Pair</span></span></button>`}`;

    state._actionMenu = `pair:${botId}:${pair}`;
    positionFloatingMenu(el, anchor);
  }

  function alertBadgesHTML(bot, compact = false) {
    const a = bot.alerts || {};
    const errs = Number(a.errors || 0);
    const warns = Number(a.warnings || 0);
    if (!errs && !warns) return '';
    const tip = a.last_message ? `${a.last_level}: ${scrubLogText(a.last_message)}` : `${errs} errors, ${warns} warnings in last 60m`;
    const parts = [];
    if (errs > 0) {
      parts.push(`<button class="alert-badge alert-err" title="${esc(tip)}" onclick="event.stopPropagation(); window.FleetApp.openBotAlerts('${esc(bot.id)}','ERROR')">▲ ${errs}${compact ? '' : ' ERR'}</button>`);
    }
    if (warns > 0) {
      parts.push(`<button class="alert-badge alert-warn" title="${esc(tip)}" onclick="event.stopPropagation(); window.FleetApp.openBotAlerts('${esc(bot.id)}','WARNING')">▲ ${warns}${compact ? '' : ' WARN'}</button>`);
    }
    return parts.join(' ');
  }

  function updateFaviconAndTitle() {
    const f = state.fleet;
    if (!f || !f.summary) return;
    const openCount = Number(f.summary.open_slots || 0);
    const activeObj = (f.bots || []).find(b => b.id === state.activeBot);
    const fleetName = String(f.fleet_name || 'FLEET').trim() || 'FLEET';
    const subName = String(f.subtitle || 'Freqtrade Deck').trim() || 'Freqtrade Deck';
    const scopeTitle = activeObj ? dBot(activeObj.id) : fleetName;
    document.title = `(${openCount}) ${scopeTitle} · ${subName}`;

    const badgeText = openCount > 99 ? '99+' : String(openCount);
    const key = `${badgeText}|${openCount > 0 ? 'on' : 'off'}`;
    if (key === state.lastFaviconKey) return;
    state.lastFaviconKey = key;

    const textFill = openCount > 0 ? '#ffffff' : '#c6dbe8';
    const borderCol = openCount > 0 ? '#35e6c0' : '#2a4d5c';
    const badgeFill = openCount > 0 ? '#cc4b08' : '#264150';
    const len = badgeText.length;
    const badgeW = len >= 3 ? 49 : (len === 2 ? 43 : 38);
    const badgeH = len >= 3 ? 35 : (len === 2 ? 37 : 38);
    const badgeX = 63.5 - badgeW;
    const badgeY = 63.5 - badgeH;
    const badgeRx = badgeH / 2;
    const textX = badgeX + badgeW / 2;
    const fontSize = len >= 3 ? 22 : (len === 2 ? 29 : 32);
    const textY = badgeY + badgeH / 2 + fontSize * 0.36;
    const letterSp = len >= 2 ? '-1.2' : '0';

    // High-visibility wave across upper band (vertical teal vortices + vivid golden crest)
    // + solid flat darker-orange circle/pill behind the bottom-right open-position count.
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">
      <defs>
        <linearGradient id="bg" gradientUnits="userSpaceOnUse" x1="0" y1="0" x2="0" y2="64"><stop offset="0%" stop-color="#050d15"/><stop offset="100%" stop-color="#081a26"/></linearGradient>
        <radialGradient id="gl" cx="48%" cy="28%" r="48%"><stop offset="0%" stop-color="#35e6c0" stop-opacity="0.38"/><stop offset="58%" stop-color="#147378" stop-opacity="0.14"/><stop offset="100%" stop-color="#050d15" stop-opacity="0"/></radialGradient>
        <linearGradient id="rp" gradientUnits="userSpaceOnUse" x1="0" y1="8" x2="0" y2="52"><stop offset="0%" stop-color="#ffe6a8"/><stop offset="22%" stop-color="#8cfce2"/><stop offset="62%" stop-color="#28bfa7"/><stop offset="100%" stop-color="#061922" stop-opacity="0.1"/></linearGradient>
        <linearGradient id="rs" gradientUnits="userSpaceOnUse" x1="0" y1="16" x2="0" y2="52"><stop offset="0%" stop-color="#68f5d7"/><stop offset="58%" stop-color="#1a8584"/><stop offset="100%" stop-color="#05131c" stop-opacity="0.06"/></linearGradient>
        <linearGradient id="cg" gradientUnits="userSpaceOnUse" x1="5" y1="0" x2="60" y2="0"><stop offset="0%" stop-color="#35e6c0" stop-opacity="0.55"/><stop offset="30%" stop-color="#8cfce2"/><stop offset="52%" stop-color="#ffe5a8"/><stop offset="70%" stop-color="#f2be6b"/><stop offset="100%" stop-color="#35e6c0" stop-opacity="0.5"/></linearGradient>
      </defs>
      <rect width="64" height="64" rx="13" fill="url(#bg)"/>
      <rect width="64" height="64" rx="13" fill="url(#gl)"/>
      <rect x="1.5" y="1.5" width="61" height="61" rx="12" fill="none" stroke="${borderCol}" stroke-width="2.2"/>
      <g>
        <rect x="4.5"  y="29" width="3.2" height="25" rx="1.6" fill="url(#rs)" opacity="0.74"/>
        <rect x="10.5" y="25" width="3.2" height="29" rx="1.6" fill="url(#rs)" opacity="0.90"/>
        <rect x="16.5" y="19" width="3.4" height="33" rx="1.7" fill="url(#rp)" opacity="0.96"/>
        <rect x="22.5" y="13" width="3.4" height="36" rx="1.7" fill="url(#rp)"/>
        <rect x="28.5" y="9"  width="3.6" height="36" rx="1.8" fill="url(#rp)"/>
        <rect x="34.5" y="8"  width="3.6" height="33" rx="1.8" fill="url(#rp)"/>
        <rect x="40.5" y="11" width="3.4" height="28" rx="1.7" fill="url(#rp)"/>
        <rect x="46.5" y="17" width="3.2" height="21" rx="1.6" fill="url(#rs)" opacity="0.92"/>
        <rect x="52.5" y="23" width="3.2" height="14" rx="1.6" fill="url(#rs)" opacity="0.80"/>
        <rect x="57.5" y="27" width="3.0" height="10" rx="1.5" fill="url(#rs)" opacity="0.66"/>
      </g>
      <path d="M5 30 C14 27, 23 8, 35 8 C45 8, 51 22, 60 28" fill="none" stroke="url(#cg)" stroke-width="4" stroke-linecap="round"/>
      <rect x="${badgeX}" y="${badgeY}" width="${badgeW}" height="${badgeH}" rx="${badgeRx}" fill="${badgeFill}"/>
      <text x="${textX}" y="${textY.toFixed(1)}" text-anchor="middle" fill="${textFill}" font-family="system-ui,-apple-system,Segoe UI,sans-serif" font-weight="900" font-size="${fontSize}" letter-spacing="${letterSp}">${badgeText}</text>
    </svg>`;

    const link = document.getElementById('dynamic-favicon');
    if (link) {
      link.href = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
    }
  }

  function renderHeader(errMsg = null) {
    const f = state.fleet;
    const dot = document.getElementById('global-dot');
    const meta = document.getElementById('header-meta');
    if (!f) {
      if (dot) dot.style.background = '#e86f7c';
      if (meta && errMsg) meta.innerHTML = `<span class="t-neg">Reconnecting (${state.consecutiveErrors}): ${esc(errMsg)}</span>`;
      return;
    }
    const nameEl = document.getElementById('fleet-name');
    const subEl = document.getElementById('fleet-sub');
    const logoutBtn = document.getElementById('logout-btn');
    if (nameEl && f.fleet_name && nameEl.textContent !== f.fleet_name) nameEl.textContent = f.fleet_name;
    if (subEl && f.subtitle && subEl.textContent !== f.subtitle) subEl.textContent = f.subtitle;
    if (logoutBtn) logoutBtn.style.display = f.auth_enabled ? '' : 'none';

    updateFaviconAndTitle();
    const s = f.summary;
    const pollSec = Math.max(2, Math.round((f.poll_interval_seconds || state.pollIntervalMs / 1000) || 5));
    const sig = `${f.fleet_name || ''}|${f.subtitle || ''}|${f.auth_enabled ? 1 : 0}|${s.online_bots}|${s.total_bots}|${s.open_slots}|${s.max_slots}|${pollSec}|${state.privacy}|${state.consecutiveErrors}|${errMsg || ''}`;
    if (sig === state.lastHeaderSig) return;
    state.lastHeaderSig = sig;

    if (dot) {
      dot.style.background = state.consecutiveErrors > 0 ? '#edc178' : (s.online_bots > 0 ? '#35e6c0' : '#e86f7c');
    }

    if (meta) {
      const reconBadge = state.consecutiveErrors > 0
        ? `<span class="pill p-neg mono" style="margin-left:4px;display:inline-flex;align-items:center;gap:4px;" title="${esc(errMsg || 'Connection interrupted')}">${ico('alert', true)}<span>RECONNECTING (${state.consecutiveErrors})</span></span>`
        : '';
      morphHTML(meta, `
        <span><strong class="t-pri">${s.online_bots}/${s.total_bots}</strong> online</span>
        <span class="t-dim">·</span>
        <span><strong class="t-pri">${s.open_slots}/${s.max_slots}</strong> open</span>
        <span class="t-dim">·</span>
        <span class="mono t-dim">${pollSec}s sync</span>
        ${state.privacy ? '<span class="pill p-gold mono" style="margin-left:4px;">PRIVACY MODE</span>' : ''}
        ${reconBadge}`);
    }
  }

  function renderSwitcher() {
    const f = state.fleet;
    const bar = document.getElementById('bot-switcher-bar');
    if (!f || !bar) return;
    const bots = f.bots || [];
    const sig = `${state.activeBot}|${state.privacy}|` + bots.map(b =>
      `${b.id}:${b.online ? 1 : 0}:${b.open_slots}/${b.max_slots}:${b.open_pnl >= 0 ? 1 : 0}:${b.alerts?.errors || 0}:${b.alerts?.warnings || 0}`
    ).join(',');
    if (sig === state.lastSwitcherSig && bar.children.length > 0) return;
    state.lastSwitcherSig = sig;
    const activeObj = bots.find(b => b.id === state.activeBot);

    morphHTML(bar, `
      <div class="switcher-pills">
        <span class="switcher-label">Instance:</span>
        <button class="bot-pill" data-key="ALL" data-active="${state.activeBot === 'ALL'}" onclick="window.FleetApp.selectBot('ALL')">
          <span style="width:6px;height:6px;border-radius:50%;background:#35e6c0;display:inline-block;"></span>
          <span>All Fleet (${bots.length})</span>
        </button>
        ${bots.map(b => {
          const errs = b.alerts?.errors || 0;
          const warns = b.alerts?.warnings || 0;
          const alertDot = errs > 0
            ? `<span class="t-neg mono" style="font-size:10px;" title="${errs} recent errors">▲${errs}</span>`
            : (warns > 0 ? `<span class="t-gold mono" style="font-size:10px;" title="${warns} recent warnings">▲${warns}</span>` : '');
          return `
            <button class="bot-pill" data-key="${esc(b.id)}" data-active="${state.activeBot === b.id}" onclick="window.FleetApp.selectBot('${esc(b.id)}')">
              <span style="width:6px;height:6px;border-radius:50%;background:${b.online ? (b.open_slots > 0 ? '#35e6c0' : '#edc178') : '#e86f7c'};display:inline-block;"></span>
              <span>${esc(dBot(b.id))}</span>
              <span class="mono ${b.online ? (b.open_pnl >= 0 ? 't-teal' : 't-neg') : 't-dim'}" style="font-size:11px;">${b.online ? `${b.open_slots}/${b.max_slots}` : 'OFF'}</span>
              ${alertDot}
            </button>`;
        }).join('')}
      </div>
      ${activeObj ? `
        <div class="active-scope-banner">
          <span class="live-dot"></span>
          <span>ACTIVE: <strong class="t-pri">${esc(dBot(activeObj.id))}</strong> <span class="mono t-mut">(${esc(dStrat(activeObj.id, activeObj.strategy))})</span></span>
          ${alertBadgesHTML(activeObj)}
          <button class="link-btn" onclick="window.FleetApp.selectBot('ALL')">Show All ×</button>
        </div>
      ` : `<div class="mono t-mut" style="font-size:11.5px;">Aggregated view across all ${bots.length} configured instances</div>`}`);
  }

  function renderInspectorHTML() {
    const f = state.fleet;
    const allTrades = [...(f?.open_trades || []), ...(f?.closed_trades || [])];
    const t = allTrades.find(x => x.uid === state.selectedUid) || allTrades[0];
    if (!t) {
      return `
        <aside class="n-panel" style="display:flex;flex-direction:column;justify-content:center;align-items:center;min-height:260px;text-align:center;">
          <div class="eyebrow">Inspected Position</div>
          <p class="t-dim mono" style="margin-top:8px;">No open or closed trades in this scope.</p>
        </aside>`;
    }
    const totalPnl = t.profit_abs + (t.is_open ? t.locked_partial_pnl : 0);
    const distLiq = t.liquidation_price ? Math.abs((t.liquidation_price - t.current_rate) / Math.max(t.current_rate, 1e-9) * 100) : null;
    const remainPct = Math.min(100, Math.round((t.stake_amount / Math.max(t.peak_stake, 1e-6)) * 100));
    const pairLk = findPairLock(t.bot_id, t.pair);
    const pairBl = isPairBlacklisted(t.bot_id, t.pair);
    const enterTagTxt = t.enter_tag ? dTag(t.enter_tag) : '';
    const exitTagTxt = t.exit_reason ? dTag(t.exit_reason) : '';

    return `
      <aside class="n-panel" style="display:flex;flex-direction:column;justify-content:space-between;gap:12px;">
        <div style="display:flex;flex-direction:column;gap:11px;">
          <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:8px;padding-bottom:10px;border-bottom:1px solid var(--rule);">
            <div style="min-width:0;">
              <div class="eyebrow">Inspected Position</div>
              <div class="mono t-pri" style="font-size:14px;font-weight:600;margin-top:2px;">${esc(t.pair.replace('/USDC:USDC', ''))} <span class="t-mut" style="font-size:12px;font-weight:400;">· ${esc(dBot(t.bot_id))} #${t.id}</span></div>
              ${(enterTagTxt || exitTagTxt || pairLk || pairBl) ? `
                <div class="tag-pill-row mono" style="margin-top:5px;">
                  ${enterTagTxt ? `<span class="tag-chip tag-in" title="Entry tag: ${esc(enterTagTxt)}">IN ${esc(enterTagTxt)}</span>` : ''}
                  ${exitTagTxt ? `<span class="tag-chip tag-out" title="Exit reason: ${esc(exitTagTxt)}">OUT ${esc(exitTagTxt)}</span>` : ''}
                  ${pairLk ? `<span class="pill p-gold" style="padding:1px 5px;font-size:9.5px;display:inline-flex;align-items:center;gap:3px;" title="Locked (${esc(pairLk.side)}) until ${esc(pairLk.until)}">${ico('lock', true)}<span>LOCK</span></span>` : ''}
                  ${pairBl ? `<span class="pill p-neg" style="padding:1px 5px;font-size:9.5px;display:inline-flex;align-items:center;gap:3px;" title="Pair is blacklisted">${ico('ban', true)}<span>BL</span></span>` : ''}
                </div>` : ''}
            </div>
            <span class="pill mono ${t.is_short ? 'p-neg' : 'p-teal'}">${t.side} ${t.leverage}x</span>
          </div>

          <div class="n-well tabular" style="display:flex;justify-content:space-between;align-items:baseline;">
            <div>
              <div class="t-mut" style="font-size:11px;">${t.is_open ? 'Current Rate' : 'Close Rate'}</div>
              <div class="mono t-pri" style="font-size:17px;font-weight:600;">${fmtPx(t.current_rate)}</div>
            </div>
            <div style="text-align:right;">
              <div class="t-mut" style="font-size:11px;">Net + Locked</div>
              <div class="mono ${totalPnl >= 0 ? 't-teal' : 't-neg'}" style="font-size:13.5px;font-weight:600;">${dUsd(totalPnl)} <span style="font-size:11px;">(${t.profit_pct >= 0 ? '+' : ''}${t.profit_pct.toFixed(1)}%)</span></div>
            </div>
          </div>

          <div class="tabular" style="display:flex;flex-direction:column;gap:6px;font-size:12px;">
            <div style="display:flex;justify-content:space-between;" class="t-mut">
              <span>Stake (Curr / Peak)</span>
              <span class="mono t-pri">${dUsdPlain(t.stake_amount, 1)} / ${dUsdPlain(t.peak_stake, 1)} (${remainPct}%)</span>
            </div>
            <div class="bar-track"><div class="bar-fill-teal" style="width:${remainPct}%;"></div></div>
            <div style="display:grid;grid-template-columns:repeat(3,1fr);gap:6px;margin-top:2px;" class="mono">
              <div class="n-well" style="padding:6px 7px;"><div class="t-dim" style="font-size:10px;">Avg In</div><div class="t-pri" style="font-size:11px;">${fmtPx(t.open_rate)}</div></div>
              <div class="n-well" style="padding:6px 7px;"><div class="t-dim" style="font-size:10px;">Locked</div><div class="${t.locked_partial_pnl > 0 ? 't-gold' : 't-dim'}" style="font-size:11px;">${dUsd(t.locked_partial_pnl)}</div></div>
              <div class="n-well" style="padding:6px 7px;"><div class="t-dim" style="font-size:10px;">${distLiq !== null ? 'Liq Buf' : 'Qty'}</div><div class="${distLiq !== null ? 't-teal' : 't-pri'}" style="font-size:11px;">${distLiq !== null ? '+' + distLiq.toFixed(0) + '%' : dQty(t.amount)}</div></div>
            </div>
            ${(t.is_open && t.stop_loss_abs) ? `
              <div class="n-well mono" style="display:flex;justify-content:space-between;align-items:center;padding:5px 8px;font-size:11px;border-color:rgba(255,107,122,0.32);">
                <span class="t-dim">Stoploss</span>
                <span style="color:#ff6b7a;font-weight:600;">${fmtPx(t.stop_loss_abs)}${typeof t.stoploss_current_dist_pct === 'number' ? ` <span class="t-mut" style="font-weight:400;">(${t.stoploss_current_dist_pct >= 0 ? '+' : ''}${t.stoploss_current_dist_pct.toFixed(1)}%)</span>` : ''}</span>
              </div>` : ''}
          </div>

          <div style="display:flex;flex-direction:column;gap:6px;">
            <div style="display:flex;justify-content:space-between;align-items:center;">
              <span class="eyebrow">Order Fill Ladder</span>
              <span class="mono t-mut" style="font-size:11px;">${t.total_fills} fills · <span class="t-cyan">+${t.scale_ins}</span>/<span class="t-gold">-${t.scale_outs}</span></span>
            </div>
            <div id="inspector-ladder-scroll" class="n-well mono tabular" style="padding:7px;max-height:270px;overflow-y:auto;">
              <div class="ladder-head"><span>FILL</span><span style="text-align:right;">PRICE</span><span style="text-align:right;">STAKE</span><span style="text-align:right;">LOCKED</span></div>
              ${(t.orders && t.orders.length) ? t.orders.map(o => {
                const isOut = o.kind === 'SCALE_OUT' || o.kind === 'EXIT';
                const isIn = o.kind === 'SCALE_IN';
                const col = isOut ? 't-gold' : (isIn ? 't-cyan' : 't-pri');
                const lbl = o.kind === 'SCALE_IN' ? '+IN' : (o.kind === 'SCALE_OUT' ? '-OUT' : o.kind);
                return `
                  <div class="ladder-row">
                    <div><span class="${col}" style="font-weight:600;">${lbl}</span><div class="t-dim" style="font-size:10px;">${esc(o.ts_label)}</div></div>
                    <div style="text-align:right;" class="t-pri">${fmtPx(o.price)}</div>
                    <div style="text-align:right;" class="${o.stake_delta >= 0 ? 't-cyan' : 't-neg'}">${dDeltaInt(o.stake_delta)}</div>
                    <div style="text-align:right;" class="${o.locked_pnl === null ? 't-dim' : (o.locked_pnl >= 0 ? 't-gold' : 't-neg')}">${o.locked_pnl === null ? '—' : dUsd(o.locked_pnl)}</div>
                  </div>`;
              }).join('') : '<div class="t-dim" style="padding:10px 4px;text-align:center;">Single-fill trade (no order breakdown)</div>'}
            </div>
          </div>
        </div>

        <div style="padding-top:10px;border-top:1px solid var(--rule);display:flex;flex-direction:column;gap:7px;">
          <div style="display:grid;grid-template-columns:1fr 1fr;gap:6px;">
            <button class="n-btn" onclick="window.FleetApp.inspectOnChart('${esc(t.bot_id)}','${esc(t.pair)}')">Open Chart →</button>
            ${t.is_open
              ? `<button class="n-btn n-btn-danger" onclick="window.FleetApp.openForceExitModal('${esc(t.bot_id)}','${esc(t.uid)}')">Force Exit…</button>`
              : `<button class="n-btn" onclick="window.FleetApp.openForceEnterModal('${esc(t.bot_id)}','${esc(t.pair)}','${t.is_short ? 'short' : 'long'}',null)">+ Force Enter…</button>`}
          </div>
          <div class="ins-action-grid">
            ${t.is_open ? `
              <button class="n-btn ins-action-btn n-btn-danger" title="Immediate Limit exit" onclick="window.FleetApp.botAction('${esc(t.bot_id)}','forceexit',{tradeid:'${t.id}',pair:'${esc(t.pair)}',ordertype:'limit'})">Exit Lim</button>
              <button class="n-btn ins-action-btn n-btn-danger" title="Immediate Market exit" onclick="window.FleetApp.botAction('${esc(t.bot_id)}','forceexit',{tradeid:'${t.id}',pair:'${esc(t.pair)}',ordertype:'market'})">Exit Mkt</button>
              <button class="n-btn ins-action-btn" title="Increase position / Force Enter" onclick="window.FleetApp.openForceEnterModal('${esc(t.bot_id)}','${esc(t.pair)}','${t.is_short ? 'short' : 'long'}','${esc(t.uid)}')">Adjust +</button>
              <button class="n-btn ins-action-btn n-btn-warn" title="Cancel open exchange order(s)" onclick="window.FleetApp.botAction('${esc(t.bot_id)}','cancel_open_order',{tradeid:'${t.id}',pair:'${esc(t.pair)}'})">Cancel Ord</button>
            ` : ''}
            <button class="n-btn ins-action-btn n-btn-sync" title="Reload trade fills from exchange" onclick="window.FleetApp.botAction('${esc(t.bot_id)}','reload_trade',{tradeid:'${t.id}',pair:'${esc(t.pair)}'})">${ico('refresh', true)}<span>Reload</span></button>
            ${pairLk
              ? `<button class="n-btn ins-action-btn" title="Remove active pair lock" onclick="window.FleetApp.botAction('${esc(t.bot_id)}','unlock_pair',{lockid:${pairLk.id},pair:'${esc(t.pair)}'})">${ico('unlock', true)}<span>Unlock</span></button>`
              : `<button class="n-btn ins-action-btn n-btn-warn" title="Lock pair against new entries" onclick="window.FleetApp.openLockPairModal('${esc(t.bot_id)}','${esc(t.pair)}')">${ico('lock', true)}<span>Lock</span></button>`}
            ${pairBl
              ? `<button class="n-btn ins-action-btn" title="Remove pair from runtime blacklist" onclick="window.FleetApp.botAction('${esc(t.bot_id)}','blacklist_remove',{pair:'${esc(t.pair)}'})">${ico('check', true)}<span>Un-BL</span></button>`
              : `<button class="n-btn ins-action-btn n-btn-danger" title="Add pair to runtime blacklist" onclick="window.FleetApp.botAction('${esc(t.bot_id)}','blacklist_add',{pair:'${esc(t.pair)}'})">${ico('ban', true)}<span>Blacklist</span></button>`}
            <button class="n-btn ins-action-btn n-btn-danger" title="Delete trade record from bot DB" onclick="window.FleetApp.botAction('${esc(t.bot_id)}','delete_trade',{tradeid:'${t.id}',pair:'${esc(t.pair)}'})">${ico('trash', true)}<span>Delete</span></button>
          </div>
          <div class="t-dim mono" style="font-size:10.5px;">Open: ${esc(t.open_date)}${t.close_date ? ' · Close: ' + esc(t.close_date) : ''}</div>
        </div>
      </aside>`;
  }

  /* ==================== DETAILED TRADE STATISTICS WIDGET (CHART PAGE) ==================== */
  function _fmtSignedPct(v, decimals = 1) {
    const n = Number(v || 0);
    return `${n >= 0 ? '+' : ''}${n.toFixed(decimals)}%`;
  }

  function _fmtPlainUsd(v, sign = true) {
    if (state.privacy) return '$••••';
    const n = Number(v || 0);
    const s = sign && n > 0 ? '+' : (n < 0 ? '-' : '');
    return `${s}$${Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  }

  function renderTradeStatsWidgetHTML() {
    const f = state.fleet;
    if (!f) return '';
    const bots = f.bots || [];
    const tsRoot = f.trade_stats || {};
    const isFleetScope = state.activeBot === 'ALL';

    let activeTab = isFleetScope ? state.statsTab : state.activeBot;
    if (isFleetScope && activeTab !== 'ALL' && !bots.some(b => b.id === activeTab)) {
      activeTab = 'ALL';
      state.statsTab = 'ALL';
    }

    const st = (activeTab === 'ALL')
      ? tsRoot.combined
      : (tsRoot.by_bot?.[activeTab] || tsRoot.combined);
    const activeBotObj = activeTab === 'ALL' ? null : bots.find(b => b.id === activeTab);

    const tabsHTML = isFleetScope ? `
      <div class="ts-bot-tabs" role="tablist" aria-label="Trade statistics bot selector">
        <button class="ts-tab" role="tab" data-active="${activeTab === 'ALL'}" onclick="window.FleetApp.setStatsTab('ALL')">
          <span class="ts-tab-dot" style="background:#35e6c0;"></span>
          <span>All</span>
          <span class="ts-tab-cnt">${tsRoot.combined?.closed_count ?? 0}</span>
        </button>
        ${bots.map(b => {
          const bCnt = tsRoot.by_bot?.[b.id]?.closed_count ?? ((b.wins || 0) + (b.losses || 0));
          return `
            <button class="ts-tab" role="tab" data-active="${activeTab === b.id}" data-offline="${!b.online}"
              onclick="window.FleetApp.setStatsTab('${esc(b.id)}')" title="${esc(dBot(b.id))} (${b.online ? `${bCnt} closed` : 'Offline'})">
              <span class="ts-tab-dot" style="background:${b.online ? esc(b.color) : '#e86f7c'};"></span>
              <span class="ts-tab-name">${esc(dBot(b.id))}</span>
              <span class="ts-tab-cnt">${b.online ? bCnt : 'OFF'}</span>
            </button>`;
        }).join('')}
      </div>` : '';

    const scopePillHTML = !isFleetScope && activeBotObj
      ? `<span class="pill p-teal mono" style="font-size:10px;padding:1px 6px;display:inline-flex;align-items:center;gap:4px;"><span style="width:5px;height:5px;border-radius:50%;background:${esc(activeBotObj.color)};"></span>${esc(dBot(activeBotObj.id))}</span>`
      : (activeTab === 'ALL'
          ? '<span class="pill p-dim mono" style="font-size:10px;padding:1px 6px;">COMBINED</span>'
          : `<span class="pill p-cyan mono" style="font-size:10px;padding:1px 6px;">${esc(dBot(activeTab))}</span>`);

    if (!st || (!st.online && !st.has_data)) {
      return `
        <aside class="n-panel ts-panel">
          <div class="ts-head">
            <div>
              <div class="eyebrow">Quant Telemetry</div>
              <div class="ts-title">Trade Statistics</div>
            </div>
            ${scopePillHTML}
          </div>
          ${tabsHTML}
          <div class="n-well t-dim mono" style="padding:20px 10px;text-align:center;font-size:11px;">
            ${st && !st.online ? 'Instance is currently offline.' : 'No trade telemetry available yet.'}
          </div>
        </aside>`;
    }

    const hasClosed = (st.closed_count || 0) > 0;
    const pfTxt = st.pf_infinite ? '∞' : Number(st.profit_factor || 0).toFixed(2);
    const pfCls = (st.pf_infinite || st.profit_factor >= 1.5) ? 't-teal' : (st.profit_factor >= 1.0 ? 't-gold' : 't-neg');
    const srCls = st.sharpe >= 1.5 ? 't-teal' : (st.sharpe > 0 ? 't-pri' : (st.sharpe < 0 ? 't-neg' : 't-dim'));
    const soCls = st.sortino >= 2.0 ? 't-teal' : (st.sortino > 0 ? 't-pri' : (st.sortino < 0 ? 't-neg' : 't-dim'));
    const expCls = st.expectancy_abs > 0 ? 't-teal' : (st.expectancy_abs < 0 ? 't-neg' : 't-dim');
    const ddCls = Math.abs(st.max_dd_pct || 0) >= 15 ? 't-neg' : (Math.abs(st.max_dd_pct || 0) >= 7 ? 't-gold' : 't-mut');
    const curStr = Number(st.current_streak || 0);
    const curStrTxt = curStr > 0 ? `+${curStr}W` : (curStr < 0 ? `${curStr}L` : '—');
    const curStrCls = curStr > 0 ? 't-teal' : (curStr < 0 ? 't-neg' : 't-dim');

    // Long vs Short share
    const lSt = st.long || { count: 0, wins: 0, losses: 0, win_rate_pct: 0, pnl_abs: 0, avg_pct: 0, pf: 0, pf_infinite: false };
    const sSt = st.short || { count: 0, wins: 0, losses: 0, win_rate_pct: 0, pnl_abs: 0, avg_pct: 0, pf: 0, pf_infinite: false };
    const sideTot = lSt.count + sSt.count;
    const longShare = sideTot > 0 ? (lSt.count / sideTot * 100) : 50;
    const shortShare = sideTot > 0 ? (100 - longShare) : 50;

    // Recent form dots (last 12 closed trades)
    const form = st.recent_form || [];
    const formHTML = form.length ? `
      <div class="ts-form-row">
        <span class="ts-sub-lbl">LAST ${form.length}</span>
        <div class="ts-form-dots">
          ${form.map(item => {
            const tip = `${item.symbol} ${item.side} #${item.id}: ${_fmtSignedPct(item.pct, 2)} (${_fmtPlainUsd(item.abs)}) — click to inspect`;
            return `<button class="ts-dot ${item.win ? 'win' : 'loss'}" title="${esc(tip)}" onclick="window.FleetApp.selectTrade('${esc(item.uid)}')"></button>`;
          }).join('')}
        </div>
      </div>` : '';

    // Attribution section content (Pairs | Exits | Tags)
    const aTab = state.statsAttribTab || 'pairs';
    let attribBodyHTML = '';
    if (!hasClosed) {
      attribBodyHTML = '<div class="t-dim mono" style="padding:12px 4px;text-align:center;font-size:10.5px;">Awaiting closed trades for attribution</div>';
    } else if (aTab === 'pairs') {
      const topP = st.top_pairs || [];
      const worstP = (st.worst_pairs || []).filter(w => !topP.some(t => t.pair === w.pair));
      const combinedPairs = [...topP, ...worstP];
      const maxAbsP = Math.max(1, ...combinedPairs.map(r => Math.abs(r.pnl_abs || 0)));
      attribBodyHTML = combinedPairs.length ? combinedPairs.map(r => {
        const wPct = Math.max(6, Math.round(Math.abs(r.pnl_abs || 0) / maxAbsP * 100));
        const pos = r.pnl_abs >= 0;
        const clickFn = `window.FleetApp.inspectStatsPair('${esc(activeTab)}','${esc(r.pair)}')`;
        return `
          <div class="ts-attr-row ts-attr-click" onclick="${clickFn}" title="Click to chart ${esc(r.pair)} · ${r.count} trades · ${r.wr_pct.toFixed(0)}% WR · Avg ${_fmtSignedPct(r.avg_pct, 1)}">
            <div class="ts-attr-top">
              <span class="t-pri" style="font-weight:600;">${esc(r.symbol)} <span class="t-dim" style="font-weight:400;">${r.count}t · ${r.wr_pct.toFixed(0)}%</span></span>
              <span class="${pos ? 't-teal' : 't-neg'}" style="font-weight:600;">${dUsd(r.pnl_abs)}</span>
            </div>
            <div class="ts-attr-bar"><div class="${pos ? 'pos' : 'neg'}" style="width:${wPct}%;"></div></div>
          </div>`;
      }).join('') : '<div class="t-dim" style="padding:8px 0;text-align:center;">No pair history</div>';
    } else if (aTab === 'exits') {
      const exits = st.exit_reasons || [];
      attribBodyHTML = exits.length ? exits.map(r => {
        const pos = r.pnl_abs >= 0;
        const lbl = dTag(r.reason);
        return `
          <div class="ts-attr-row" title="${esc(lbl)}: ${r.count} trades (${r.share_pct}%) · ${r.wr_pct.toFixed(0)}% WR · Avg ${_fmtSignedPct(r.avg_pct, 1)}">
            <div class="ts-attr-top">
              <span class="t-pri ts-trunc">${esc(lbl)}</span>
              <span class="t-dim" style="flex:none;">${r.count} <span style="opacity:0.7;">(${r.share_pct.toFixed(0)}%)</span></span>
              <span class="${pos ? 't-teal' : 't-neg'}" style="font-weight:600;flex:none;">${dUsd(r.pnl_abs)}</span>
            </div>
            <div class="ts-attr-bar"><div class="${pos ? 'pos' : 'neg'}" style="width:${Math.max(4, Math.round(r.share_pct))}%;"></div></div>
          </div>`;
      }).join('') : '<div class="t-dim" style="padding:8px 0;text-align:center;">No exit reasons recorded</div>';
    } else {
      const tags = st.enter_tags || [];
      attribBodyHTML = tags.length ? tags.map(r => {
        const pos = r.pnl_abs >= 0;
        const lbl = dTag(r.tag);
        return `
          <div class="ts-attr-row" title="${esc(lbl)}: ${r.count} trades · ${r.wr_pct.toFixed(0)}% WR · Avg ${_fmtSignedPct(r.avg_pct, 1)}">
            <div class="ts-attr-top">
              <span class="t-pri ts-trunc">${esc(lbl)}</span>
              <span class="t-dim" style="flex:none;">${r.count}t · ${r.wr_pct.toFixed(0)}%</span>
              <span class="${pos ? 't-teal' : 't-neg'}" style="font-weight:600;flex:none;">${dUsd(r.pnl_abs)}</span>
            </div>
            <div class="ts-attr-bar"><div class="${pos ? 'pos' : 'neg'}" style="width:${Math.max(4, Math.round(r.share_pct))}%;"></div></div>
          </div>`;
      }).join('') : '<div class="t-dim" style="padding:8px 0;text-align:center;">No entry tags recorded</div>';
    }

    const best = st.best_trade;
    const worst = st.worst_trade;
    const hasScaling = (st.scale_ins + st.scale_outs) > 0;

    return `
      <aside class="n-panel ts-panel tabular">
        <div class="ts-head">
          <div>
            <div class="eyebrow">Quant Telemetry</div>
            <div class="ts-title">Trade Statistics</div>
          </div>
          ${scopePillHTML}
        </div>

        ${tabsHTML}

        <!-- 1. Headline Realized Summary + W/L Bar + Recent Form -->
        <div class="n-well ts-hero-well mono">
          <div class="ts-hero-top">
            <div>
              <div class="ts-sub-lbl">CLOSED P&amp;L · ${st.closed_count} TRADES</div>
              <div class="ts-hero-val ${st.closed_pnl > 0 ? 't-teal' : (st.closed_pnl < 0 ? 't-neg' : 't-dim')}">${dUsd(st.closed_pnl)}</div>
            </div>
            <div style="text-align:right;">
              <div class="ts-sub-lbl">WIN RATE</div>
              <div class="ts-hero-wr ${st.win_rate_pct >= 55 ? 't-teal' : (st.win_rate_pct >= 45 ? 't-pri' : 't-neg')}">${st.win_rate_pct.toFixed(1)}%</div>
            </div>
          </div>
          <div class="ts-wl-track" title="${st.wins} wins / ${st.losses} losses${st.breakeven ? ` / ${st.breakeven} flat` : ''}">
            <div class="ts-wl-win" style="width:${hasClosed ? st.win_rate_pct.toFixed(1) : 0}%;"></div>
          </div>
          <div class="ts-wl-meta">
            <span><span class="t-teal">${st.wins}W</span> / <span class="t-neg">${st.losses}L</span>${st.open_count ? ` <span class="t-dim">· ${st.open_count} open</span>` : ''}</span>
            <span class="${st.roi_pct >= 0 ? 't-teal' : 't-neg'}">${_fmtSignedPct(st.roi_pct, 1)} ROI</span>
          </div>
          ${formHTML}
        </div>

        <!-- 2. Risk-Adjusted & Expectancy Matrix (3x2) -->
        <div class="ts-kpi-grid mono">
          <div class="ts-tile" title="Annualized Sharpe Ratio from closed daily returns">
            <span class="ts-sub-lbl">SHARPE</span>
            <span class="ts-tile-v ${srCls}">${hasClosed ? st.sharpe.toFixed(2) : '—'}</span>
          </div>
          <div class="ts-tile" title="Annualized Sortino Ratio (downside deviation only)">
            <span class="ts-sub-lbl">SORTINO</span>
            <span class="ts-tile-v ${soCls}">${hasClosed ? st.sortino.toFixed(2) : '—'}</span>
          </div>
          <div class="ts-tile" title="Profit Factor (Gross Wins ÷ Gross Losses)">
            <span class="ts-sub-lbl">PROFIT FAC</span>
            <span class="ts-tile-v ${pfCls}">${hasClosed ? pfTxt : '—'}</span>
          </div>
          <div class="ts-tile" title="Average realized return per closed trade (${_fmtPlainUsd(st.expectancy_abs)} · ${_fmtSignedPct(st.expectancy_pct, 2)} · ${st.expectancy_r >= 0 ? '+' : ''}${st.expectancy_r.toFixed(2)}R)">
            <span class="ts-sub-lbl">EXPECTANCY</span>
            <span class="ts-tile-v ${expCls}">${hasClosed ? dUsd(st.expectancy_abs) : '—'}</span>
            <span class="ts-tile-s">${hasClosed ? `${_fmtSignedPct(st.expectancy_pct, 1)} · ${st.expectancy_r >= 0 ? '+' : ''}${st.expectancy_r.toFixed(2)}R` : '—'}</span>
          </div>
          <div class="ts-tile" title="Avg Win % ÷ |Avg Loss %| (Dollar payoff: ${st.payoff_abs_ratio.toFixed(2)}x)">
            <span class="ts-sub-lbl">PAYOFF</span>
            <span class="ts-tile-v ${st.payoff_ratio >= 1.2 ? 't-teal' : (st.payoff_ratio >= 0.8 ? 't-gold' : 't-neg')}">${hasClosed ? `${st.payoff_ratio.toFixed(2)}x` : '—'}</span>
            <span class="ts-tile-s">${hasClosed ? `Med ${_fmtSignedPct(st.median_pct, 1)}` : '—'}</span>
          </div>
          <div class="ts-tile" title="Max Peak-to-Trough Drawdown (${_fmtPlainUsd(st.max_dd_abs)}) · Calmar ${st.calmar.toFixed(2)} · Recov ${st.recovery_factor.toFixed(2)}x">
            <span class="ts-sub-lbl">MAX DD</span>
            <span class="ts-tile-v ${ddCls}">${hasClosed ? `${st.max_dd_pct.toFixed(1)}%` : '—'}</span>
            <span class="ts-tile-s">${hasClosed ? `Cal ${st.calmar.toFixed(1)}` : '—'}</span>
          </div>
        </div>

        <!-- 3. Win / Loss Profile & Extremes -->
        <div class="n-well ts-kv-box mono">
          <div class="ts-sec-lbl">WIN / LOSS PROFILE</div>
          <div class="ts-kv-row">
            <span class="t-mut">Avg Win</span>
            <span class="t-teal">${dUsd(st.avg_win_abs)} <span class="t-dim">(${_fmtSignedPct(st.avg_win_pct, 1)})</span></span>
          </div>
          <div class="ts-kv-row">
            <span class="t-mut">Avg Loss</span>
            <span class="t-neg">${dUsd(st.avg_loss_abs)} <span class="t-dim">(${_fmtSignedPct(st.avg_loss_pct, 1)})</span></span>
          </div>
          <div class="ts-kv-row">
            <span class="t-mut">Gross W / L</span>
            <span><span class="t-teal">${dUsd(st.gross_win)}</span> <span class="t-dim">/</span> <span class="t-neg">-${dUsdPlain(st.gross_loss, 2)}</span></span>
          </div>
          ${best ? `
            <div class="ts-kv-row ts-attr-click" onclick="window.FleetApp.selectTrade('${esc(best.uid)}')" title="Click to inspect best trade">
              <span class="t-mut">Best Trade</span>
              <span class="t-teal">${esc(best.symbol)} ${_fmtSignedPct(best.pct, 1)} <span class="t-dim">(${dUsd(best.abs)})</span></span>
            </div>` : ''}
          ${worst ? `
            <div class="ts-kv-row ts-attr-click" onclick="window.FleetApp.selectTrade('${esc(worst.uid)}')" title="Click to inspect worst trade">
              <span class="t-mut">Worst Trade</span>
              <span class="t-neg">${esc(worst.symbol)} ${_fmtSignedPct(worst.pct, 1)} <span class="t-dim">(${dUsd(worst.abs)})</span></span>
            </div>` : ''}
          ${Math.abs(st.funding_fees || 0) >= 0.01 ? `
            <div class="ts-kv-row">
              <span class="t-mut">Funding Fees</span>
              <span class="${st.funding_fees >= 0 ? 't-teal' : 't-neg'}">${dUsd(st.funding_fees)}</span>
            </div>` : ''}
        </div>

        <!-- 4. Long vs Short Breakdown -->
        <div class="n-well ts-kv-box mono">
          <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:4px;">
            <span class="ts-sec-lbl" style="margin:0;">LONG VS SHORT</span>
            <span class="t-dim" style="font-size:9.5px;">${lSt.count}L · ${sSt.count}S</span>
          </div>
          <div class="ts-side-bar">
            <div class="ts-side-l" style="width:${sideTot > 0 ? longShare.toFixed(1) : 50}%;"></div>
            <div class="ts-side-s" style="width:${sideTot > 0 ? shortShare.toFixed(1) : 50}%;"></div>
          </div>
          <div class="ts-side-grid">
            <div class="ts-side-card">
              <div style="display:flex;justify-content:space-between;">
                <span class="t-teal" style="font-weight:700;">LONG</span>
                <span class="t-dim">${lSt.count}t</span>
              </div>
              <div class="${lSt.pnl_abs > 0 ? 't-teal' : (lSt.pnl_abs < 0 ? 't-neg' : 't-dim')}" style="font-weight:600;margin-top:2px;">${lSt.count ? dUsd(lSt.pnl_abs) : '—'}</div>
              <div class="t-dim" style="font-size:9.5px;margin-top:2px;">${lSt.count ? `WR ${lSt.win_rate_pct.toFixed(0)}% · PF ${lSt.pf_infinite ? '∞' : lSt.pf.toFixed(1)}` : 'No closed'}</div>
            </div>
            <div class="ts-side-card">
              <div style="display:flex;justify-content:space-between;">
                <span class="t-neg" style="font-weight:700;">SHORT</span>
                <span class="t-dim">${sSt.count}t</span>
              </div>
              <div class="${sSt.pnl_abs > 0 ? 't-teal' : (sSt.pnl_abs < 0 ? 't-neg' : 't-dim')}" style="font-weight:600;margin-top:2px;">${sSt.count ? dUsd(sSt.pnl_abs) : '—'}</div>
              <div class="t-dim" style="font-size:9.5px;margin-top:2px;">${sSt.count ? `WR ${sSt.win_rate_pct.toFixed(0)}% · PF ${sSt.pf_infinite ? '∞' : sSt.pf.toFixed(1)}` : 'No closed'}</div>
            </div>
          </div>
        </div>

        <!-- 5. Streaks, Timing & Capital Efficiency -->
        <div class="n-well ts-kv-box mono">
          <div class="ts-sec-lbl">STREAKS, TIMING &amp; SIZING</div>
          <div class="ts-kv-row">
            <span class="t-mut">Streaks (Cur / W / L)</span>
            <span><span class="${curStrCls}" style="font-weight:600;">${curStrTxt}</span> <span class="t-dim">·</span> <span class="t-teal">${st.max_win_streak}W</span> <span class="t-dim">/</span> <span class="t-neg">${st.max_loss_streak}L</span></span>
          </div>
          <div class="ts-kv-row">
            <span class="t-mut">Hold (Avg / Med)</span>
            <span class="t-pri">${esc(st.avg_duration)} <span class="t-dim">/ ${esc(st.median_duration)}</span></span>
          </div>
          <div class="ts-kv-row">
            <span class="t-mut">Hold (Win vs Loss)</span>
            <span><span class="t-teal">${esc(st.avg_win_duration)}</span> <span class="t-dim">/</span> <span class="t-neg">${esc(st.avg_loss_duration)}</span></span>
          </div>
          <div class="ts-kv-row">
            <span class="t-mut">Avg Stake / Lev</span>
            <span class="t-pri">${dUsdPlain(st.avg_stake, 0)} <span class="t-dim">·</span> <span class="t-gold">${st.avg_leverage.toFixed(1)}x</span></span>
          </div>
          <div class="ts-kv-row">
            <span class="t-mut">Cadence · Recov</span>
            <span class="t-pri">${st.trades_per_day.toFixed(1)}/d <span class="t-dim">·</span> <span class="${st.recovery_factor >= 1 ? 't-teal' : 't-mut'}">${st.recovery_factor.toFixed(2)}x</span></span>
          </div>
          <div class="ts-kv-row">
            <span class="t-mut">7D / 30D Closed</span>
            <span><span class="${st.pnl_7d_closed >= 0 ? 't-teal' : 't-neg'}">${dUsd(st.pnl_7d_closed)}</span> <span class="t-dim">/</span> <span class="${st.pnl_30d_closed >= 0 ? 't-teal' : 't-neg'}">${dUsd(st.pnl_30d_closed)}</span></span>
          </div>
        </div>

        <!-- 6. Scaling Attribution -->
        ${hasScaling ? `
          <div class="n-well ts-kv-box mono">
            <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:3px;">
              <span class="ts-sec-lbl" style="margin:0;">SCALING EFFICIENCY</span>
              <span style="font-size:10px;"><span class="t-cyan">+${st.scale_ins}</span>/<span class="t-gold">-${st.scale_outs}</span> <span class="t-dim">(${st.avg_fills.toFixed(1)}f)</span></span>
            </div>
            <div class="ts-kv-row">
              <span class="t-mut">Scaled (${st.scaled_count}t)</span>
              <span><span class="t-teal">${st.scaled_wr_pct.toFixed(0)}% WR</span> <span class="t-dim">·</span> <span class="${st.scaled_pnl_abs >= 0 ? 't-teal' : 't-neg'}">${dUsd(st.scaled_pnl_abs)}</span></span>
            </div>
            <div class="ts-kv-row">
              <span class="t-mut">1-Fill (${st.unscaled_count}t)</span>
              <span><span class="t-pri">${st.unscaled_wr_pct.toFixed(0)}% WR</span> <span class="t-dim">·</span> <span class="${st.unscaled_pnl_abs >= 0 ? 't-teal' : 't-neg'}">${dUsd(st.unscaled_pnl_abs)}</span></span>
            </div>
          </div>` : ''}

        <!-- 7. Attribution Breakdown (Pairs | Exits | Entry Tags) -->
        <div class="n-well ts-kv-box mono">
          <div style="display:flex;justify-content:space-between;align-items:center;gap:6px;margin-bottom:6px;">
            <span class="ts-sec-lbl" style="margin:0;">ATTRIBUTION</span>
            <div style="display:flex;gap:3px;">
              <button class="ts-sub-pill" data-active="${aTab === 'pairs'}" onclick="window.FleetApp.setStatsAttribTab('pairs')">Pairs</button>
              <button class="ts-sub-pill" data-active="${aTab === 'exits'}" onclick="window.FleetApp.setStatsAttribTab('exits')">Exits</button>
              <button class="ts-sub-pill" data-active="${aTab === 'tags'}" onclick="window.FleetApp.setStatsAttribTab('tags')">Tags</button>
            </div>
          </div>
          <div class="ts-attr-list">${attribBodyHTML}</div>
        </div>
      </aside>`;
  }

  function patchChartInspector(force = false) {
    const host = document.getElementById('chart-inspector-host');
    if (!host) return;
    const html = renderInspectorHTML();
    if (!force && html === state.lastInspectorSig && host.firstChild) return;
    state.lastInspectorSig = html;
    morphHTML(host, html);
  }

  function patchChartStats(force = false) {
    const host = document.getElementById('chart-stats-host');
    if (!host) return;
    const html = renderTradeStatsWidgetHTML();
    if (!force && html === state.lastStatsSig && host.firstChild) return;
    state.lastStatsSig = html;
    morphHTML(host, html);
  }

  function renderScalingEfficiencyWidget(s) {
    const scaledWr = Number(s.scaled_wr_pct || 0);
    const singleWr = Number(s.single_wr_pct || 0);
    const totalAdjusts = (s.scale_ins || 0) + (s.scale_outs || 0);
    return `
      <article class="n-panel" style="display:flex;flex-direction:column;gap:10px;">
        <div style="display:flex;justify-content:space-between;align-items:center;font-size:12px;">
          <span class="t-mut">Scaling &amp; Partial-Exit Efficiency</span>
          <span class="mono t-dim" style="font-size:10.5px;">${totalAdjusts} fills</span>
        </div>
        <div style="display:grid;grid-template-columns:repeat(3,1fr);gap:7px;" class="tabular">
          <div class="n-well" style="padding:6px 8px;"><div class="t-dim" style="font-size:9.5px;">SCALE-INS</div><div class="mono t-cyan" style="font-size:15px;font-weight:600;">+${s.scale_ins || 0}</div></div>
          <div class="n-well" style="padding:6px 8px;"><div class="t-dim" style="font-size:9.5px;">SCALE-OUTS</div><div class="mono t-gold" style="font-size:15px;font-weight:600;">-${s.scale_outs || 0}</div></div>
          <div class="n-well" style="padding:6px 8px;"><div class="t-dim" style="font-size:9.5px;">SCALED WR</div><div class="mono t-teal" style="font-size:15px;font-weight:600;">${scaledWr.toFixed(0)}%</div></div>
        </div>
        <div class="n-well mono" style="display:flex;flex-direction:column;gap:5px;font-size:10.5px;padding:7px 9px;">
          <div style="display:flex;justify-content:space-between;"><span class="t-dim">LOCKED PARTIAL P&amp;L</span><span class="${(s.locked_partial_pnl || 0) >= 0 ? 't-gold' : 't-neg'}">${dUsd(s.locked_partial_pnl || 0)}</span></div>
          <div class="bar-track"><div class="bar-fill-teal" style="width:${Math.max(0, Math.min(100, Math.round(scaledWr)))}%;"></div></div>
          <div style="display:flex;justify-content:space-between;" class="t-dim"><span>Scaled WR ${scaledWr.toFixed(0)}% vs 1-Fill ${singleWr.toFixed(0)}%</span><span class="t-teal">Avg ${Number(s.avg_fills_per_trade || 1).toFixed(1)}× fills</span></div>
        </div>
      </article>`;
  }

  function renderTradeFeedWidget(f, isCompact = false) {
    const rawFeed = f.trade_feed || [];
    const items = rawFeed.filter(ev => {
      if (state.feedFilter === 'scale') return ev.kind === 'SCALE_IN' || ev.kind === 'SCALE_OUT';
      if (state.feedFilter === 'openclose') return ev.kind === 'ENTRY' || ev.kind === 'EXIT';
      return true;
    });
    const scaleCount = rawFeed.filter(ev => ev.kind === 'SCALE_IN' || ev.kind === 'SCALE_OUT').length;

    return `
      <article class="n-panel${isCompact ? ' cmp-card' : ''}" style="display:flex;flex-direction:column;gap:${isCompact ? '7px' : '9px'};min-height:0;height:100%;">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:6px;min-height:22px;">
          <div style="display:flex;align-items:center;gap:5px;min-width:0;">
            <span class="t-mut" style="font-size:12px;font-weight:500;white-space:nowrap;">Live Trade Feed</span>
            <span class="mono t-dim" style="font-size:10.5px;">${items.length}</span>
          </div>
          <div style="display:flex;align-items:center;gap:3px;flex:none;">
            <button class="f-pill feed-pill" data-active="${state.feedFilter === 'all'}" onclick="window.FleetApp.setFeedFilter('all')">All</button>
            <button class="f-pill feed-pill" data-active="${state.feedFilter === 'openclose'}" onclick="window.FleetApp.setFeedFilter('openclose')">Open</button>
            <button class="f-pill feed-pill" data-active="${state.feedFilter === 'scale'}" onclick="window.FleetApp.setFeedFilter('scale')">Scale${scaleCount ? ` (${scaleCount})` : ''}</button>
            <button class="f-pill feed-pill mono" title="Test trade notification &amp; audio cue" onclick="window.FleetApp.testTradeNotif()">${ico('bell', true)}</button>
            <span class="mono t-dim" style="font-size:11px;margin-left:3px;">03</span>
          </div>
        </div>
        <div id="trade-feed-scroll" class="n-well ${isCompact ? 'feed-scroll-compact' : 'feed-scroll'} tabular">
          ${items.length ? items.slice(0, 35).map(ev => {
            const m = feedKindMeta(ev);
            const sel = state.selectedUid === ev.uid;
            const pnlBadge = (ev.pnl_abs !== null && ev.pnl_abs !== undefined)
              ? `<span class="${ev.pnl_abs >= 0 ? (ev.kind === 'SCALE_OUT' ? 't-gold' : 't-teal') : 't-neg'}" style="font-weight:600;">${ev.kind === 'SCALE_OUT' ? 'L:' : ''}${dUsd(ev.pnl_abs)}${ev.profit_pct !== null && ev.profit_pct !== undefined ? ` (${ev.profit_pct >= 0 ? '+' : ''}${ev.profit_pct.toFixed(0)}%)` : ''}</span>`
              : '';
            const deltaSpan = ev.stake_delta
              ? `<span class="${ev.stake_delta >= 0 ? 't-cyan' : 't-mut'}">${dDeltaInt(ev.stake_delta)}${state.privacy ? '' : '$'}</span>`
              : '';
            const tagClean = ev.tag ? dTag(ev.tag) : '';
            if (isCompact) {
              return `
                <div class="feed-item-cmp mono" data-key="${esc(ev.event_id)}" data-tier="${m.tier}" data-selected="${sel}" style="--feed-accent:${m.accent};" title="${esc(`${dBot(ev.bot_id)} #${ev.trade_id} · @${fmtPx(ev.price)}${tagClean ? ' · ' + tagClean : ''}`)}" onclick="window.FleetApp.selectTrade('${esc(ev.uid)}')">
                  <div style="display:flex;align-items:center;gap:5px;min-width:0;overflow:hidden;">
                    <span class="f-badge ${m.badgeCls}">${m.dirHtml}${m.shortLbl}</span>
                    <strong class="t-pri" style="font-size:11px;">${esc(ev.symbol)}</strong>
                    <span class="${ev.is_short ? 't-neg' : 't-teal'}" style="font-size:10px;">${ev.side[0]}${ev.leverage}x</span>
                    <span class="t-mut" style="font-size:10px;">@${fmtPx(ev.price)}</span>
                    ${pnlBadge || deltaSpan}
                  </div>
                  <span class="t-dim" style="font-size:10px;flex:none;">${esc(fmtRelativeTs(ev.ts, ev.ts_label))}</span>
                </div>`;
            }
            return `
              <div class="feed-item" data-key="${esc(ev.event_id)}" data-tier="${m.tier}" data-selected="${sel}" style="--feed-accent:${m.accent};" onclick="window.FleetApp.selectTrade('${esc(ev.uid)}')">
                <div class="feed-top">
                  <div style="display:flex;align-items:center;gap:5px;min-width:0;overflow:hidden;">
                    <span class="f-badge mono ${m.badgeCls}">${m.dirHtml}${m.shortLbl}</span>
                    <strong class="mono t-pri" style="font-size:11.5px;">${esc(ev.symbol)}</strong>
                    <span class="mono ${ev.is_short ? 't-neg' : 't-teal'}" style="font-size:10px;opacity:0.9;">${ev.side[0]}${ev.leverage}x</span>
                    <span class="mono t-mut" style="font-size:10.5px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${esc(dBot(ev.bot_id))} <span class="t-dim">#${ev.trade_id}</span></span>
                  </div>
                  <span class="mono t-dim" style="font-size:10px;flex:none;" title="${esc(ev.ts_label)}">${esc(fmtRelativeTs(ev.ts, ev.ts_label))}</span>
                </div>
                <div class="feed-meta mono">
                  <div style="display:flex;align-items:center;gap:7px;min-width:0;">
                    <span class="t-pri">@${fmtPx(ev.price)}</span>
                    ${deltaSpan}
                    ${pnlBadge}
                  </div>
                  ${tagClean ? `<span class="t-dim feed-tag" title="${esc(tagClean)}">${esc(tagClean)}</span>` : ''}
                </div>
              </div>`;
          }).join('') : `<div class="t-dim mono" style="padding:${isCompact ? '22px' : '26px'} 0;text-align:center;font-size:11px;">No trade events in this filter</div>`}
        </div>
      </article>`;
  }

  const ALLOC_STOPS = [
    [0.00, [39, 223, 173]],  // emerald-teal
    [0.35, [76, 230, 142]],  // vivid green
    [0.55, [216, 220, 91]],  // lime-yellow
    [0.72, [240, 186, 90]],  // warm yellow-amber
    [0.86, [240, 128, 76]],  // orange
    [1.00, [232, 84, 104]],  // crimson-coral
  ];

  function allocSpectrumRgb(t) {
    const x = Math.max(0, Math.min(1, Number(t) || 0));
    for (let i = 1; i < ALLOC_STOPS.length; i++) {
      const [t0, c0] = ALLOC_STOPS[i - 1];
      const [t1, c1] = ALLOC_STOPS[i];
      if (x <= t1) {
        const f = t1 > t0 ? (x - t0) / (t1 - t0) : 0;
        return [
          Math.round(c0[0] + (c1[0] - c0[0]) * f),
          Math.round(c0[1] + (c1[1] - c0[1]) * f),
          Math.round(c0[2] + (c1[2] - c0[2]) * f),
        ];
      }
    }
    return ALLOC_STOPS[ALLOC_STOPS.length - 1][1];
  }

  function allocBarHTML(pctRaw, marginUsed, balance, isSummary = false) {
    const pct = Math.max(0, Math.min(100, Number(pctRaw) || 0));
    const segs = 20;
    const step = 100 / segs;
    const [tr, tg, tb] = allocSpectrumRgb(pct / 100);
    const lblColor = pct <= 0.05 ? 'var(--text-mut)' : `rgb(${tr}, ${tg}, ${tb})`;
    const cells = [];
    for (let i = 0; i < segs; i++) {
      const segStart = i * step;
      const segMid = (i + 0.5) / segs;
      const fillRatio = Math.max(0, Math.min(1, (pct - segStart) / step));
      if (fillRatio <= 0.001) {
        cells.push('<span class="alloc-seg"></span>');
      } else {
        const [r, g, b] = allocSpectrumRgb(segMid);
        const isTip = pct > segStart && pct <= segStart + step;
        const glow = isTip ? `box-shadow:0 0 6px rgba(${r},${g},${b},0.65);` : '';
        cells.push(
          `<span class="alloc-seg"><span class="alloc-seg-fill" style="width:${(fillRatio * 100).toFixed(1)}%;background:rgb(${r},${g},${b});${glow}"></span></span>`
        );
      }
    }
    const freeUsd = Math.max(0, (Number(balance) || 0) - (Number(marginUsed) || 0));
    const tip = state.privacy
      ? `Capital allocated: ${pct.toFixed(1)}%`
      : `Allocated ${dUsdPlain(marginUsed, 2)} / ${dUsdPlain(balance, 2)} (${pct.toFixed(1)}%) · Free ${dUsdPlain(freeUsd, 2)}`;
    return `
      <div class="alloc-wrap${isSummary ? ' alloc-wrap-sum' : ''}" title="${esc(tip)}">
        <div class="alloc-track" aria-label="Capital allocation ${pct.toFixed(1)}%">${cells.join('')}</div>
        <span class="alloc-pct" style="color:${lblColor};">${pct.toFixed(1)}%</span>
      </div>`;
  }

  /* ==================== POLISHED FLEET MATRIX COLUMN RENDERERS ==================== */
  function levHeatColor(lev) {
    const v = Math.max(0, Number(lev) || 0);
    if (v <= 0.01) return 'var(--text-dim)';
    if (v <= 1.5) return '#35e6c0';
    if (v <= 3.0) return '#edc178';
    if (v <= 5.0) return '#f08650';
    return '#e86f7c';
  }

  function ddHeatColor(ddAbs) {
    const v = Math.abs(Number(ddAbs) || 0);
    if (v < 0.05) return 'var(--text-dim)';
    if (v < 8) return '#8aaabd';
    if (v < 15) return '#edc178';
    return '#e86f7c';
  }

  function renderClosedCell(closedPnl, wins, losses, wrPct, online = true, closedPct = null) {
    if (!online) return '<div class="t-dim">—</div><div class="t-dim" style="font-size:10px;">Offline</div>';
    const tot = (Number(wins) || 0) + (Number(losses) || 0);
    const pnlCls = Math.abs(closedPnl) < 0.005 ? 't-dim' : (closedPnl > 0 ? 't-teal' : 't-neg');
    const wr = tot > 0 ? Math.max(0, Math.min(100, Number(wrPct ?? (wins / tot * 100)))) : 0;
    const wrCls = wr >= 55 ? 't-teal' : (wr >= 45 ? 't-pri' : 't-neg');
    const roiSub = (closedPct !== null && closedPct !== undefined && Math.abs(closedPct) >= 0.05)
      ? ` · Realized ROI ${closedPct >= 0 ? '+' : ''}${Number(closedPct).toFixed(1)}%`
      : '';
    const tip = tot > 0
      ? `Closed trades: ${wins} wins / ${losses} losses (${wr.toFixed(1)}% WR)${roiSub}`
      : 'No closed trades yet';
    return `
      <div class="mx-cell" title="${esc(tip)}">
        <div class="${pnlCls}" style="font-weight:600;">${dUsd(closedPnl)}</div>
        ${tot > 0 ? `
          <div class="mx-sub-row">
            <span class="wl-mini-bar"><span class="wl-mini-win" style="width:${wr.toFixed(1)}%;"></span></span>
            <span><span class="t-teal">${wins}</span><span class="t-dim">/</span><span class="t-neg">${losses}</span></span>
            <span class="${wrCls}" style="font-weight:600;">${wr.toFixed(0)}%</span>
          </div>` : '<div class="t-dim" style="font-size:10.5px;">No closed</div>'}
      </div>`;
  }

  function renderRiskCell(sharpe, maxDdPct, pf, wins, losses, online = true) {
    const tot = (Number(wins) || 0) + (Number(losses) || 0);
    if (!online || tot === 0) {
      return '<div class="t-dim">—</div><div class="t-dim" style="font-size:10px;">—</div>';
    }
    const srVal = Number(sharpe || 0);
    const hasSr = Math.abs(srVal) > 0.001;
    const srCls = !hasSr ? 't-dim' : (srVal >= 1.5 ? 't-teal' : (srVal >= 0 ? 't-pri' : 't-neg'));
    const srTxt = hasSr ? srVal.toFixed(2) : '—';

    const isInfPf = (Number(wins) > 0 && Number(losses) === 0 && Number(pf) >= 9.9);
    const pfVal = Number(pf || 0);
    const pfCls = isInfPf || pfVal >= 1.5 ? 't-teal' : (pfVal >= 1.0 ? 't-gold' : 't-neg');
    const pfTxt = isInfPf ? '∞' : pfVal.toFixed(2);

    const ddVal = Number(maxDdPct || 0);
    const ddAbs = Math.abs(ddVal);
    const ddCol = ddHeatColor(ddAbs);
    const ddFill = Math.min(100, Math.round((ddAbs / 30) * 100));
    const tip = `Sharpe ${srTxt} · Profit Factor ${pfTxt} · Max Drawdown ${ddVal.toFixed(1)}%`;

    return `
      <div class="mx-cell" title="${esc(tip)}">
        <div class="mx-risk-top">
          <span class="mx-k">SR</span><span class="${srCls}" style="font-weight:600;">${srTxt}</span>
          <span class="t-dim">·</span>
          <span class="mx-k">PF</span><span class="${pfCls}" style="font-weight:600;">${pfTxt}</span>
        </div>
        <div class="mx-sub-row">
          <span class="dd-track"><span class="dd-fill" style="width:${ddFill}%;background:${ddCol};"></span></span>
          <span class="mx-k">DD</span>
          <span style="color:${ddCol};font-weight:${ddAbs >= 10 ? 600 : 500};">${ddVal.toFixed(1)}%</span>
        </div>
      </div>`;
  }

  function renderScaleCell(scaleIns, scaleOuts, avgAdj, lockedPnl, online = true, isSummary = false) {
    if (!online) return '<div class="t-dim">—</div><div class="t-dim" style="font-size:10px;">—</div>';
    const ins = Number(scaleIns || 0);
    const outs = Number(scaleOuts || 0);
    const locked = Number(lockedPnl || 0);
    if (ins === 0 && outs === 0 && Math.abs(locked) < 0.005) {
      return `
        <div class="mx-cell" title="Single-fill execution (no scale-in / scale-out adjustments)">
          <div><span class="mx-quiet-pill">1-fill</span></div>
          <div class="t-dim" style="font-size:10px;">No scaling</div>
        </div>`;
    }
    const tip = `Scale-ins: +${ins} · Scale-outs: -${outs}${!isSummary ? ` (${Number(avgAdj || 0).toFixed(1)} avg fills/trade)` : ''}`;
    return `
      <div class="mx-cell" title="${esc(tip)}">
        <div class="mx-sub-row" style="gap:4px;">
          <span class="sc-chip sc-in">+${ins}</span>
          <span class="sc-chip sc-out">-${outs}</span>
          ${(!isSummary && Number(avgAdj) > 0) ? `<span class="t-dim" style="font-size:10px;">${Number(avgAdj).toFixed(1)}x</span>` : ''}
        </div>
        ${Math.abs(locked) >= 0.005
          ? `<div class="sc-locked-row"><span class="sc-lock-dot"></span><span class="${locked > 0 ? 't-gold' : 't-neg'}">Locked ${dUsd(locked)}</span></div>`
          : '<div class="t-dim" style="font-size:10px;">No locked P&amp;L</div>'}
      </div>`;
  }

  function renderDeltaCell(netDelta, grossLev, grossNotional, online = true) {
    if (!online) return '<div class="t-dim">—</div><div class="t-dim" style="font-size:10px;">—</div>';
    const nd = Number(netDelta || 0);
    const lev = Number(grossLev || 0);
    const isFlat = Math.abs(nd) < 0.01 && lev < 0.01;
    if (isFlat) {
      return `
        <div class="mx-cell" title="No open directional exposure">
          <div><span class="dir-tag dir-flat">FLAT</span></div>
          <div class="t-dim" style="font-size:10.5px;">0.00x</div>
        </div>`;
    }
    const isShort = nd < -0.01;
    const isLong = nd > 0.01;
    const dirTag = isShort
      ? '<span class="dir-tag dir-short">S</span>'
      : (isLong ? '<span class="dir-tag dir-long">L</span>' : '<span class="dir-tag dir-flat">N</span>');
    const ndCls = isShort ? 't-neg' : (isLong ? 't-teal' : 't-dim');
    const lCol = levHeatColor(lev);
    const lFill = Math.min(100, Math.round((lev / 5.0) * 100));
    const tip = state.privacy
      ? `Directional exposure · ${lev.toFixed(2)}x gross leverage`
      : `Net Delta ${nd >= 0 ? '+' : '-'}$${Math.abs(nd).toFixed(2)} · Gross Notional $${Number(grossNotional || 0).toLocaleString('en-US', { maximumFractionDigits: 0 })} (${lev.toFixed(2)}x)`;
    return `
      <div class="mx-cell" title="${esc(tip)}">
        <div class="mx-sub-row" style="gap:5px;">
          ${dirTag}
          <span class="${ndCls}" style="font-weight:600;">${dUsd(nd)}</span>
        </div>
        <div class="mx-sub-row">
          <span class="lev-track"><span class="lev-fill" style="width:${lFill}%;background:${lCol};"></span></span>
          <span style="color:${lCol};font-weight:${lev >= 1.5 ? 600 : 500};">${lev.toFixed(2)}x</span>
        </div>
      </div>`;
  }

  function renderOverview(forceRender = false) {
    chartDesk.destroy();
    state.logsShellMounted = false;
    const f = state.fleet;
    const stage = document.getElementById('stage');
    if (!f || !stage) return;

    // Optimization: true value-based diffing (ignore generated_at tick so unchanged polls skip DOM rebuilds)
    const sig = JSON.stringify([
      state.activeBot, state.privacy, state.telemetryCompact, state.tradeFilter, state.feedFilter,
      state.tradeSearch, state.selectedUid, state.profitPeriod, state.profitMode, state.walletMode,
      [...state.hiddenWalletBots].sort().join(','), state.histBins,
      f.summary?.total_balance, f.summary?.margin_used, f.summary?.open_pnl, f.summary?.closed_pnl, f.summary?.open_slots,
      f.summary?.scale_ins, f.summary?.scale_outs, f.summary?.locked_partial_pnl,
      f.trade_feed?.[0]?.event_id || '', (f.trade_feed || []).length,
      (f.bots || []).map(b => [b.id, b.online, b.open_pnl, b.balance, b.margin_used, b.open_slots, b.alerts?.errors, b.alerts?.warnings]),
      (f.open_trades || []).map(t => [t.uid, t.current_rate, t.profit_abs, t.total_fills, t.locked_partial_pnl]),
      [...state._busyActions].sort().join(','),
    ]);
    if (!forceRender && sig === state.lastOverviewSig && stage.dataset.view === 'overview' && stage.children.length > 0) {
      recordRenderPerf(0, true);
      return;
    }
    const _renderT0 = performance.now();
    state.lastOverviewSig = sig;

    const s = f.summary;
    const bots = f.bots || [];
    const activeBotObj = bots.find(b => b.id === state.activeBot);

    const allScoped = [...(f.open_trades || []), ...(f.closed_trades || [])];
    const q = state.tradeSearch.trim().toLowerCase();
    const trades = allScoped.filter(t => {
      if (state.tradeFilter === 'open' && !t.is_open) return false;
      if (state.tradeFilter === 'closed' && t.is_open) return false;
      if (state.tradeFilter === 'scaled' && (t.scale_ins + t.scale_outs) === 0) return false;
      if (state.tradeFilter === 'winners' && t.profit_abs <= 0) return false;
      if (state.tradeFilter === 'losers' && t.profit_abs >= 0) return false;
      if (q && !t.pair.toLowerCase().includes(q) && !dBot(t.bot_id).toLowerCase().includes(q) && !(t.enter_tag || '').toLowerCase().includes(q) && !(t.exit_reason || '').toLowerCase().includes(q)) return false;
      return true;
    });

    const expList = f.exposure || [];
    const maxAbsExp = Math.max(1, ...expList.map(e => Math.abs(e.net_notional)));

    const ptItems = (f.profit_over_time && f.profit_over_time[state.profitPeriod]) || [];
    const ptVals = ptItems.map(d => Number(state.profitMode === 'abs' ? d.abs_profit : d.rel_profit_pct) || 0);
    const ptMaxPos = Math.max(0, ...ptVals.filter(v => v > 0));
    const ptMaxNeg = Math.max(0, ...ptVals.filter(v => v < 0).map(v => Math.abs(v)));
    const ptPlotH = 98;
    let ptPosH = 56, ptNegH = 42;
    if (ptMaxPos > 0 && ptMaxNeg > 0) {
      ptPosH = Math.max(28, Math.min(72, Math.round(ptPlotH * (ptMaxPos / (ptMaxPos + ptMaxNeg)))));
      ptNegH = ptPlotH - ptPosH;
    } else if (ptMaxPos > 0) {
      ptPosH = 86; ptNegH = 12;
    } else if (ptMaxNeg > 0) {
      ptPosH = 12; ptNegH = 86;
    }
    const ptNet = ptVals.reduce((a, b) => a + b, 0);
    const ptPosDays = ptVals.filter(v => v > 0).length;
    const ptNegDays = ptVals.filter(v => v < 0).length;

    const wlList = f.wallet_history || [];
    const tlog = f.trades_log || [];
    const tlogMaxAbs = Math.max(5, ...tlog.map(item => Math.abs(Number(item.profit_pct || 0))));
    const tlogWins = tlog.filter(item => Number(item.profit_pct || 0) > 0).length;
    const tlogLosses = tlog.filter(item => Number(item.profit_pct || 0) < 0).length;
    const tlogAvg = tlog.length ? (tlog.reduce((a, b) => a + Number(b.profit_pct || 0), 0) / tlog.length) : 0;

    const hist = f.profit_distribution || [];
    const maxBin = Math.max(1, ...hist.map(b => b.count));
    const histTotal = hist.reduce((a, b) => a + (b.count || 0), 0);
    const histPos = hist.filter(b => b.positive).reduce((a, b) => a + (b.count || 0), 0);
    const histPosPct = histTotal > 0 ? (histPos / histTotal * 100) : 0;
    const histFirstPosIdx = hist.findIndex(b => b.positive);
    const histHasNeg = hist.some(b => !b.positive);

    // Preserve scroll positions if switching back from another page
    const isSameView = stage.dataset.view === 'overview' && stage.children.length > 0;
    const prevFeedScroll = document.getElementById('trade-feed-scroll')?.scrollTop || 0;
    const prevLadderScroll = document.getElementById('inspector-ladder-scroll')?.scrollTop || 0;

    const overviewHtml = `
      <div style="display:flex;flex-direction:column;gap:14px;">
        <!-- 1. HERO BANNER + EXTENDED BOT MATRIX -->
        <section class="n-hero">
          <div class="n-hero-banner">
            <div class="hero-banner-inner">
              <div class="n-hero-plate">
                <div style="display:flex;flex-wrap:wrap;align-items:center;gap:8px;">
                  <div class="eyebrow">${activeBotObj ? `Active Bot Focus · ${esc(dBot(activeBotObj.id))} (${esc(dStrat(activeBotObj.id, activeBotObj.strategy))})` : `Combined Fleet Portfolio · ${s.online_bots} / ${s.total_bots} Online`}</div>
                  ${activeBotObj ? alertBadgesHTML(activeBotObj) : ''}
                </div>
                <div style="display:flex;flex-wrap:wrap;align-items:baseline;gap:12px;margin-top:4px;">
                  <span class="hero-equity tabular t-pri">${dUsdPlain(s.total_balance, 2)}</span>
                  <span class="mono tabular ${s.total_pnl >= 0 ? 't-teal' : 't-neg'}" style="font-size:15px;font-weight:600;">${dUsd(s.total_pnl)} <span style="font-size:12px;">(${s.roi_pct >= 0 ? '+' : ''}${s.roi_pct.toFixed(1)}%)</span></span>
                </div>
                <div class="tabular t-mut" style="display:flex;flex-wrap:wrap;gap:6px 16px;margin-top:5px;font-size:12px;">
                  <span>Open <strong class="mono ${s.open_pnl >= 0 ? 't-teal' : 't-neg'}">${dUsd(s.open_pnl)}</strong></span>
                  <span>Closed <strong class="mono t-pri">${dUsd(s.closed_pnl)}</strong></span>
                  <span>Locked Scale-Outs <strong class="mono t-gold">${dUsd(s.locked_partial_pnl)}</strong></span>
                  <span>Free Margin <strong class="mono t-pri">${dUsdPlain(s.free_margin, 0)}</strong></span>
                </div>
              </div>

              <div class="hero-stat-grid tabular">
                <div class="n-hero-stat"><div class="t-mut" style="font-size:11px;">W / L</div><div class="mono t-pri" style="font-size:14px;font-weight:600;margin-top:2px;">${s.wins} / ${s.losses}</div></div>
                <div class="n-hero-stat"><div class="t-mut" style="font-size:11px;">Sharpe</div><div class="mono t-teal" style="font-size:14px;font-weight:600;margin-top:2px;">${s.sharpe.toFixed(2)}</div></div>
                <div class="n-hero-stat"><div class="t-mut" style="font-size:11px;">Max DD</div><div class="mono t-neg" style="font-size:14px;font-weight:600;margin-top:2px;">${s.max_dd_pct.toFixed(1)}%</div></div>
                <div class="n-hero-stat"><div class="t-mut" style="font-size:11px;">Scale + / -</div><div class="mono" style="font-size:14px;font-weight:600;margin-top:2px;"><span class="t-cyan">+${s.scale_ins}</span> <span class="t-dim">/</span> <span class="t-gold">-${s.scale_outs}</span></div></div>
              </div>
            </div>
          </div>

          <div class="table-wrap" style="padding:10px 16px 12px;">
            <table class="n-table tabular">
              <thead>
                <tr>
                  ${thHelp('bot', 'Bot / Strategy')}
                  ${thHelp('state', 'State / Trades')}
                  ${thHelp('curve', 'Curve (21d)')}
                  ${thHelp('balance', 'Balance / Margin', 'num')}
                  ${thHelp('open', 'Open Profit', 'num')}
                  ${thHelp('closed', 'Closed / W·L', 'num')}
                  ${thHelp('risk', 'Sharpe / DD / PF', 'num')}
                  ${thHelp('scaling', 'Scale + / - · Locked', 'num')}
                  ${thHelp('delta', 'Net Δ / Lev', 'num')}
                  ${thHelp('controls', 'Controls', 'num')}
                </tr>
              </thead>
              <tbody>
                ${bots.map(b => {
                  const isAct = state.activeBot === b.id;
                  const mPct = b.balance > 0 ? (b.margin_used / b.balance * 100) : 0;
                  const busyStop = state._busyActions.has(`${b.id}:stopbuy:`);
                  const busyRel = state._busyActions.has(`${b.id}:reload_config:`);
                  const offTip = b.retry_in_sec ? `Offline · next probe in ~${Math.round(b.retry_in_sec)}s` : 'Bot offline';
                  return `
                    <tr class="m-row" data-key="bot-${esc(b.id)}" data-selected="${isAct}" data-offline="${!b.online}" onclick="window.FleetApp.selectBot('${isAct ? 'ALL' : esc(b.id)}')">
                      <td>
                        <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
                          <span style="width:7px;height:7px;border-radius:50%;background:${b.online ? b.color : '#e86f7c'};display:inline-block;"></span>
                          <strong class="t-pri">${esc(dBot(b.id))}</strong>
                          ${isAct ? '<span class="pill p-teal mono" style="font-size:10px;padding:1px 5px;">ACTIVE</span>' : ''}
                          ${alertBadgesHTML(b)}
                        </div>
                        <div class="mono t-mut" style="font-size:11px;padding-left:13px;">${esc(dStrat(b.id, b.strategy))} · ${esc(b.timeframe)}</div>
                      </td>
                      <td>
                        <span class="pill mono ${!b.online ? 'p-neg' : (b.open_slots > 0 ? 'p-teal' : 'p-dim')}" title="${b.online ? '' : esc(offTip)}">${b.online ? `${esc(b.mode)} · ${b.open_slots}/${b.max_slots}` : 'OFFLINE'}</span>
                      </td>
                      <td style="width:86px;">${b.online ? C.miniSparkSVG(b.wallet_series, b.color) : '<span class="t-dim mono">—</span>'}</td>
                      <td class="num mono">
                        <div class="t-pri" style="font-weight:600;">${dUsdPlain(b.balance, 2)}</div>
                        ${allocBarHTML(mPct, b.margin_used, b.balance, false)}
                      </td>
                      <td class="num mono">
                        <div class="${Math.abs(b.open_pnl) < 0.005 ? 't-dim' : (b.open_pnl > 0 ? 't-teal' : 't-neg')}" style="font-weight:600;">${dUsd(b.open_pnl)}</div>
                        <div class="${Math.abs(b.open_pnl) < 0.005 ? 't-dim' : (b.open_pct >= 0 ? 't-teal' : 't-neg')}" style="font-size:11px;">${b.open_pct >= 0 ? '+' : ''}${b.open_pct.toFixed(2)}%</div>
                      </td>
                      <td class="num mono">${renderClosedCell(b.closed_pnl, b.wins, b.losses, b.win_rate_pct, b.online, b.closed_pct)}</td>
                      <td class="num mono">${renderRiskCell(b.sharpe, b.max_dd_pct, b.profit_factor, b.wins, b.losses, b.online)}</td>
                      <td class="num mono">${renderScaleCell(b.scale_ins, b.scale_outs, b.avg_adj_per_trade, b.locked_partial_pnl, b.online, false)}</td>
                      <td class="num mono">${renderDeltaCell(b.net_delta, b.gross_leverage, b.gross_notional, b.online)}</td>
                      <td class="num" onclick="event.stopPropagation()">
                        <div class="ctrl-group">
                          <button class="n-btn n-btn-ctrl n-btn-warn" ${(!b.online || busyStop) ? 'disabled' : ''} title="${b.online ? 'Pause new entries (StopBuy)' : 'Bot offline — unavailable'}" onclick="window.FleetApp.botAction('${esc(b.id)}','stopbuy')">${busyStop ? '…' : `${ico('pause', true)}<span>StopBuy</span>`}</button>
                          <button class="n-btn n-btn-ctrl n-btn-sync" ${(!b.online || busyRel) ? 'disabled' : ''} title="${b.online ? 'Reload bot configuration' : 'Bot offline — unavailable'}" onclick="window.FleetApp.botAction('${esc(b.id)}','reload_config')">${busyRel ? '…' : `${ico('refresh', true)}<span>Reload</span>`}</button>
                        </div>
                      </td>
                    </tr>`;
                }).join('')}
                ${(() => {
                  const sumLev = s.gross_leverage !== undefined ? s.gross_leverage : (s.total_balance > 0 ? (s.gross_notional / s.total_balance) : 0);
                  return `
                <tr class="summary-row">
                  <td class="t-pri" style="font-size:11px;letter-spacing:0.07em;text-transform:uppercase;">Summary <span class="t-dim" style="font-weight:500;">(${state.activeBot === 'ALL' ? `${s.online_bots}/${s.total_bots} Online` : esc(dBot(activeBotObj?.id || ''))})</span></td>
                  <td class="mono t-pri">${s.open_slots}/${s.max_slots}</td>
                  <td></td>
                  <td class="num mono t-pri">
                    <div>${dUsdPlain(s.total_balance, 2)}</div>
                    ${allocBarHTML(s.margin_util_pct ?? (s.total_balance > 0 ? (s.margin_used / s.total_balance * 100) : 0), s.margin_used, s.total_balance, true)}
                  </td>
                  <td class="num mono">
                    <div class="${Math.abs(s.open_pnl) < 0.005 ? 't-dim' : (s.open_pnl > 0 ? 't-teal' : 't-neg')}">${dUsd(s.open_pnl)}</div>
                    <div class="t-dim" style="font-size:10px;">${s.open_slots} active</div>
                  </td>
                  <td class="num mono">${renderClosedCell(s.closed_pnl, s.wins, s.losses, s.win_rate_pct, true, null)}</td>
                  <td class="num mono">${renderRiskCell(s.sharpe, s.max_dd_pct, s.profit_factor, s.wins, s.losses, true)}</td>
                  <td class="num mono">${renderScaleCell(s.scale_ins, s.scale_outs, s.avg_adj_per_trade, s.locked_partial_pnl, true, true)}</td>
                  <td class="num mono">${renderDeltaCell(s.net_delta, sumLev, s.gross_notional, true)}</td>
                  <td class="num t-dim" style="font-size:10.5px;font-weight:400;">Click row to focus</td>
                </tr>`;
                })()}
              </tbody>
            </table>
          </div>
        </section>

        <!-- 2. 01 / 02 / 03 TELEMETRY + INTEGRATED EXPOSURE & SCALING -->
        <section class="grid-3${state.telemetryCompact ? ' grid-3-compact' : ''}">
          ${(() => {
            const isCmp = state.telemetryCompact;
            const totClosed = s.closed_count ?? (s.wins + s.losses);
            const wrPct = totClosed > 0 ? (s.wins / totClosed * 100) : 0;
            const bestP = Math.max(0, Number(s.best_trade_pct ?? 0));
            const worstP = Math.abs(Number(s.worst_trade_pct ?? 0));
            const payoffSum = bestP + worstP;
            const bestShare = payoffSum > 0 ? Math.round((bestP / payoffSum) * 100) : 50;
            const openZero = Math.abs(s.open_pnl || 0) < 0.005;
            const cmpBtn = `<button class="f-pill feed-pill mono cmp-toggle-btn" data-active="${isCmp}" title="${isCmp ? 'Expand all 3 telemetry widgets (01–03)' : 'Compact all 3 telemetry widgets (01–03)'}" onclick="window.FleetApp.toggleTelemetryCompact()">${ico(isCmp ? 'maximize' : 'minimize', true)}<span>${isCmp ? 'Expand' : 'Compact'}</span></button>`;
            if (isCmp) {
              const miniPts = (f.cumulative_profit || []).map(p => ({ t: p.t, v: p.pnl ?? p.v ?? 0 }));
              return `
          <article class="n-panel-teal cmp-card" style="display:flex;flex-direction:column;justify-content:space-between;gap:7px;height:100%;">
            <div style="display:flex;justify-content:space-between;align-items:center;font-size:12px;min-height:22px;gap:6px;">
              <span class="t-mut" style="font-weight:500;">Cumulative Profit</span>
              <div style="display:flex;align-items:center;gap:6px;">
                <span class="pill mono ${s.roi_pct >= 0 ? 'p-teal' : 'p-neg'}" style="padding:1px 6px;font-size:10px;">${s.roi_pct >= 0 ? '+' : ''}${s.roi_pct.toFixed(1)}%</span>
                ${cmpBtn}
                <span class="mono t-dim">01</span>
              </div>
            </div>
            <div style="display:flex;align-items:center;justify-content:space-between;gap:10px;">
              <div class="mono tabular ${s.total_pnl >= 0 ? 't-teal kpi-glow-pos' : 't-neg kpi-glow-neg'}" style="font-size:21px;font-weight:600;line-height:1.1;letter-spacing:-0.02em;">${dUsd(s.total_pnl)}</div>
              <div style="width:124px;flex:none;">${C.miniSparkSVG(miniPts, s.total_pnl >= 0 ? '#45dba8' : '#f28590', 124, 28)}</div>
            </div>
            <div class="cmp-chip-strip mono tabular">
              <span class="cmp-kv"><span class="t-dim">Open</span> <strong class="${openZero ? 't-dim' : (s.open_pnl > 0 ? 't-teal' : 't-neg')}">${dUsd(s.open_pnl)}</strong></span>
              <span class="cmp-kv"><span class="t-dim">Clsd</span> <strong class="${s.closed_pnl >= 0 ? 't-pri' : 't-neg'}">${dUsd(s.closed_pnl)}</strong></span>
              <span class="cmp-kv"><span class="t-dim">Lock</span> <strong class="${s.locked_partial_pnl > 0 ? 't-gold' : 't-dim'}">${dUsd(s.locked_partial_pnl)}</strong></span>
              <span class="cmp-kv"><span class="t-dim">7D</span> <strong class="${(s.pnl_7d ?? 0) >= 0 ? 't-teal' : 't-neg'}">${dUsd(s.pnl_7d ?? 0)}</strong></span>
              <span class="cmp-kv"><span class="t-dim">WR</span> <strong class="t-pri">${wrPct.toFixed(0)}%</strong></span>
              <span class="cmp-kv"><span class="t-dim">PF</span> <strong class="t-teal">${s.profit_factor.toFixed(2)}</strong></span>
            </div>
          </article>`;
            }
            return `
          <article class="n-panel-teal" style="display:flex;flex-direction:column;gap:10px;height:100%;">
            <div style="display:flex;justify-content:space-between;align-items:center;font-size:12px;min-height:22px;gap:6px;">
              <span class="t-mut" style="font-weight:500;">Cumulative Profit</span>
              <div style="display:flex;align-items:center;gap:6px;">
                <span class="pill mono ${s.roi_pct >= 0 ? 'p-teal' : 'p-neg'}" style="padding:2px 7px;font-size:10.5px;">${s.roi_pct >= 0 ? '+' : ''}${s.roi_pct.toFixed(1)}% ROI</span>
                ${cmpBtn}
                <span class="mono t-dim">01</span>
              </div>
            </div>
            <div>
              <div class="kpi-big mono tabular ${s.total_pnl >= 0 ? 't-teal kpi-glow-pos' : 't-neg kpi-glow-neg'}">${dUsd(s.total_pnl)}</div>
              <div class="pnl-chip-row mono tabular">
                <span class="pnl-chip">
                  <span class="live-pulse-dot" style="background:${openZero ? '#567789' : (s.open_pnl > 0 ? '#35e6c0' : '#e86f7c')};"></span>
                  <span class="pnl-chip-lbl">Open</span>
                  <span class="${openZero ? 't-dim' : (s.open_pnl > 0 ? 't-teal' : 't-neg')}" style="font-weight:600;">${dUsd(s.open_pnl)}</span>
                </span>
                <span class="pnl-chip">
                  <span class="pnl-chip-lbl">Closed</span>
                  <span class="${s.closed_pnl >= 0 ? 't-pri' : 't-neg'}" style="font-weight:600;">${dUsd(s.closed_pnl)}</span>
                </span>
                <span class="pnl-chip">
                  <span class="pnl-chip-lbl">Locked</span>
                  <span class="${s.locked_partial_pnl > 0 ? 't-gold' : 't-dim'}" style="font-weight:600;">${dUsd(s.locked_partial_pnl)}</span>
                </span>
              </div>
            </div>
            <div style="display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:6px;" class="tabular">
              <div class="kpi-tile" style="--tile-accent:${(s.pnl_7d ?? 0) >= 0 ? 'var(--status-positive)' : 'var(--status-negative)'};">
                <div class="kpi-tile-lbl">7D Net</div>
                <div class="mono ${(s.pnl_7d ?? 0) >= 0 ? 't-teal' : 't-neg'}" style="font-size:13px;font-weight:600;">${dUsd(s.pnl_7d ?? 0)}</div>
                <div class="kpi-tile-sub">Clsd ${dUsd(s.pnl_7d_closed ?? 0)}</div>
              </div>
              <div class="kpi-tile" style="--tile-accent:var(--status-info);">
                <div class="kpi-tile-lbl">Avg / Trade</div>
                <div class="mono ${(s.avg_trade_abs ?? 0) >= 0 ? 't-pri' : 't-neg'}" style="font-size:13px;font-weight:600;">${dUsd(s.avg_trade_abs ?? 0)}</div>
                <div class="kpi-tile-sub">${(s.avg_trade_pct ?? 0) >= 0 ? '+' : ''}${(s.avg_trade_pct ?? 0).toFixed(1)}% / trade</div>
              </div>
              <div class="kpi-tile" style="--tile-accent:var(--status-warning);">
                <div class="kpi-tile-lbl">Best / Worst</div>
                <div class="mono" style="font-size:12px;font-weight:600;"><span class="t-teal">+${bestP.toFixed(0)}%</span> <span class="t-dim">/</span> <span class="t-neg">-${worstP.toFixed(0)}%</span></div>
                <div class="payoff-bar" title="Best vs worst trade magnitude ratio">
                  <div style="width:${bestShare}%;background:#35e6c0;"></div>
                  <div style="width:${100 - bestShare}%;background:#e86f7c;"></div>
                </div>
              </div>
            </div>
            <div class="n-well" style="padding:9px 10px 7px;flex:1;display:flex;flex-direction:column;gap:4px;">
              <div style="display:flex;justify-content:space-between;align-items:center;font-size:10px;" class="mono">
                <span class="t-dim" style="letter-spacing:0.08em;">CUMULATIVE CURVE</span>
                <span style="display:inline-flex;align-items:center;gap:6px;">
                  <span class="t-mut">WR <strong class="t-pri">${wrPct.toFixed(0)}%</strong></span>
                  <span class="wr-mini-track" title="Win rate ${wrPct.toFixed(1)}% (${s.wins}W / ${s.losses}L)"><span class="wr-mini-fill" style="width:${wrPct.toFixed(1)}%;"></span></span>
                  <span class="t-dim">·</span>
                  <span class="t-mut">PF <strong class="t-teal">${s.profit_factor.toFixed(2)}</strong> · ${totClosed} clsd</span>
                </span>
              </div>
              ${C.areaCurveSVG(f.cumulative_profit, s.total_pnl >= 0 ? '#35e6c0' : '#e86f7c', { privacy: state.privacy })}
            </div>
          </article>`;
          })()}

          ${(() => {
            const totalLong = expList.reduce((acc, e) => acc + Math.max(0, Number(e.long_notional || 0)), 0);
            const totalShort = expList.reduce((acc, e) => acc + Math.max(0, Number(e.short_notional || 0)), 0);
            const totalGross = totalLong + totalShort;
            const longPct = totalGross > 0 ? (totalLong / totalGross * 100) : 0;
            const shortPct = totalGross > 0 ? (totalShort / totalGross * 100) : 0;
            const effLev = s.total_balance > 0 ? (s.gross_notional / s.total_balance) : 0;
            const slotPct = s.max_slots > 0 ? Math.min(100, (s.open_slots / s.max_slots) * 100) : 0;
            const biasCls = s.net_delta < -1 ? 'p-neg' : (s.net_delta > 1 ? 'p-teal' : 'p-dim');
            const biasLbl = s.net_delta < -1 ? 'NET SHORT' : (s.net_delta > 1 ? 'NET LONG' : 'FLAT');
            const curSearch = state.tradeSearch.trim().toUpperCase();
            if (state.telemetryCompact) {
              const topAssets = expList.slice(0, 4);
              const extraAssets = Math.max(0, expList.length - topAssets.length);
              return `
          <article class="n-panel cmp-card" style="display:flex;flex-direction:column;justify-content:space-between;gap:7px;height:100%;">
            <div style="display:flex;justify-content:space-between;align-items:center;font-size:12px;min-height:22px;">
              <span class="t-mut" style="font-weight:500;">Net Exposure</span>
              <div style="display:flex;align-items:center;gap:8px;">
                <span class="pill mono ${biasCls}" style="padding:1px 6px;font-size:10px;">${biasLbl}</span>
                <span class="mono t-dim">02</span>
              </div>
            </div>
            <div class="cmp-chip-strip mono tabular" style="justify-content:space-between;">
              <span class="cmp-kv"><span class="t-dim">Slots</span> <strong class="t-pri">${s.open_slots}/${s.max_slots}</strong></span>
              <span class="cmp-kv"><span class="t-dim">Gross</span> <strong class="t-pri">${dUsdPlain(s.gross_notional, 0)}</strong> <span class="t-gold">${effLev.toFixed(2)}x</span></span>
              <span class="cmp-kv"><span class="t-dim">Net</span> <strong class="${s.net_delta < 0 ? 't-neg' : (s.net_delta > 0 ? 't-teal' : 't-dim')}">${dUsd(s.net_delta)}</strong></span>
            </div>
            <div class="exp-tug-wrap mono tabular" style="padding:5px 8px;">
              <div class="exp-tug-labels" style="margin-bottom:4px;">
                <span class="${totalLong > 0 ? 't-teal' : 't-dim'}">L ${dUsdPlain(totalLong, 0)} <span class="t-dim">(${longPct.toFixed(0)}%)</span></span>
                <span class="${totalShort > 0 ? 't-neg' : 't-dim'}"><span class="t-dim">(${shortPct.toFixed(0)}%)</span> ${dUsdPlain(totalShort, 0)} S</span>
              </div>
              <div class="exp-tug-track">
                ${longPct > 0 ? `<div class="exp-tug-long" style="width:${longPct.toFixed(1)}%;"></div>` : ''}
                ${shortPct > 0 ? `<div class="exp-tug-short" style="width:${shortPct.toFixed(1)}%;"></div>` : ''}
              </div>
            </div>
            <div class="cmp-exp-chips mono tabular">
              ${topAssets.length ? topAssets.map(e => {
                const isActSym = curSearch && curSearch === String(e.symbol || '').toUpperCase();
                const absN = Math.abs(Number(e.net_notional || 0));
                const shortAmt = state.privacy ? '$••' : `${e.net_notional >= 0 ? '+' : '-'}$${absN >= 1000 ? (absN / 1000).toFixed(1) + 'k' : Math.round(absN)}`;
                return `<button class="cmp-exp-chip" data-active="${isActSym}" title="Filter blotter by ${esc(e.symbol)}" onclick="window.FleetApp.toggleExposureFilter('${esc(e.symbol)}')"><strong class="t-pri">${esc(e.symbol)}</strong> <span class="${e.net_notional >= 0 ? 't-teal' : 't-neg'}">${shortAmt}</span></button>`;
              }).join('') + (extraAssets > 0 ? `<span class="t-dim" style="font-size:10px;padding:0 3px;">+${extraAssets}</span>` : '') : '<span class="t-dim" style="font-size:10.5px;">No active exposure</span>'}
            </div>
          </article>`;
            }
            return `
          <article class="n-panel" style="display:flex;flex-direction:column;gap:9px;height:100%;">
            <div style="display:flex;justify-content:space-between;align-items:center;font-size:12px;min-height:22px;">
              <span class="t-mut" style="font-weight:500;">Net Exposure &amp; Cross-Bot Overlap</span>
              <div style="display:flex;align-items:center;gap:8px;">
                <span class="pill mono ${biasCls}" style="padding:1px 6px;font-size:10px;">${biasLbl}</span>
                <span class="mono t-dim">02</span>
              </div>
            </div>

            <div class="exp-stat-strip tabular">
              <div class="kpi-tile" style="--tile-accent:var(--status-info);">
                <div class="kpi-tile-lbl">Active Slots</div>
                <div class="mono t-pri" style="font-size:13px;font-weight:600;">${s.open_slots}<span class="t-dim" style="font-weight:400;">/${s.max_slots}</span></div>
                <div class="bar-track" style="height:3px;margin-top:4px;"><div class="bar-fill-teal" style="width:${slotPct.toFixed(1)}%;"></div></div>
              </div>
              <div class="kpi-tile" style="--tile-accent:var(--status-warning);">
                <div class="kpi-tile-lbl">Gross / Lev</div>
                <div class="mono t-pri" style="font-size:13px;font-weight:600;">${dUsdPlain(s.gross_notional, 0)}</div>
                <div class="kpi-tile-sub"><span class="t-gold">${effLev.toFixed(2)}x</span> eff. lev</div>
              </div>
              <div class="kpi-tile" style="--tile-accent:${s.net_delta < 0 ? 'var(--status-negative)' : (s.net_delta > 0 ? 'var(--status-positive)' : 'var(--text-tertiary)')};">
                <div class="kpi-tile-lbl">Net Delta</div>
                <div class="mono ${s.net_delta < 0 ? 't-neg' : (s.net_delta > 0 ? 't-teal' : 't-dim')}" style="font-size:13px;font-weight:600;">${dUsd(s.net_delta)}</div>
                <div class="kpi-tile-sub">${expList.length} active asset${expList.length === 1 ? '' : 's'}</div>
              </div>
            </div>

            <div class="exp-tug-wrap mono tabular">
              <div class="exp-tug-labels">
                <span class="${totalLong > 0 ? 't-teal' : 't-dim'}">LONG ${dUsdPlain(totalLong, 0)} <span class="t-dim">(${longPct.toFixed(0)}%)</span></span>
                <span class="${totalShort > 0 ? 't-neg' : 't-dim'}"><span class="t-dim">(${shortPct.toFixed(0)}%)</span> ${dUsdPlain(totalShort, 0)} SHORT</span>
              </div>
              <div class="exp-tug-track">
                ${longPct > 0 ? `<div class="exp-tug-long" style="width:${longPct.toFixed(1)}%;"></div>` : ''}
                ${shortPct > 0 ? `<div class="exp-tug-short" style="width:${shortPct.toFixed(1)}%;"></div>` : ''}
              </div>
            </div>

            <div class="n-well mono" style="padding:7px 8px;display:flex;flex-direction:column;gap:2px;flex:1;">
              <div class="exp-axis-head">
                <span>Asset</span>
                <span class="exp-axis-mid"><span>◄ Short</span><span>0</span><span>Long ►</span></span>
                <span style="text-align:right;">Net / Share</span>
              </div>
              <div class="exp-scroll">
                ${expList.length ? expList.map(e => {
                  const w = Math.max(8, Math.round(Math.abs(e.net_notional) / maxAbsExp * 100));
                  const share = totalGross > 0 ? Math.round((Math.abs(e.net_notional) / totalGross) * 100) : 0;
                  const isActSym = curSearch && curSearch === String(e.symbol || '').toUpperCase();
                  const botNames = (e.bots || []).map(bn => dBot(bn)).join(', ');
                  const netTipVal = state.privacy ? '$••••' : `${e.net_notional >= 0 ? '+' : '-'}$${Math.abs(e.net_notional).toFixed(2)}`;
                  const rowTip = `${e.symbol}: Net ${netTipVal} (${share}% of gross)${e.overlap ? ` · Overlap: ${botNames}` : (botNames ? ` · ${botNames}` : '')} — Click to filter blotter`;
                  return `
                    <div class="exp-row" data-key="exp-${esc(e.symbol)}" data-active="${isActSym}" title="${esc(rowTip)}" onclick="window.FleetApp.toggleExposureFilter('${esc(e.symbol)}')">
                      <span class="t-pri" style="overflow:hidden;text-overflow:ellipsis;font-weight:600;">${esc(e.symbol)}${e.overlap ? ' <span class="t-gold" title="Stacked across 2+ bots">★</span>' : ''}</span>
                      <div class="exp-mid">
                        <div class="exp-half left">${e.net_notional < 0 ? `<div class="exp-fill-neg" style="width:${w}%;"></div>` : ''}</div>
                        <div class="exp-half right">${e.net_notional > 0 ? `<div class="exp-fill-pos" style="width:${w}%;"></div>` : ''}</div>
                      </div>
                      <span class="exp-val-cell ${e.net_notional >= 0 ? 't-teal' : 't-neg'}"><span>${dUsd(e.net_notional)}</span><span class="exp-share">${share}%</span></span>
                    </div>`;
                }).join('') : '<div class="t-dim" style="padding:18px 0;text-align:center;">No active exposure in scope</div>'}
              </div>
              ${expList.some(e => e.overlap) ? '<div class="t-gold" style="font-size:10px;padding-top:5px;margin-top:auto;border-top:1px solid var(--rule);">★ Stacked across 2+ bots · Click any row to filter blotter</div>' : (expList.length ? '<div class="t-dim" style="font-size:9.5px;padding-top:5px;margin-top:auto;border-top:1px solid rgba(43,84,100,0.24);">Click any asset to filter Live Blotter</div>' : '')}
            </div>
          </article>`;
          })()}

          ${renderTradeFeedWidget(f, state.telemetryCompact)}
        </section>

        <!-- 3. UNIFIED OPEN & CLOSED MATRIX (9) + FILL LADDER INSPECTOR (3) -->
        <section class="grid-main-rail">
          <div class="n-panel" style="display:flex;flex-direction:column;gap:12px;">
            <div style="display:flex;flex-wrap:wrap;justify-content:space-between;align-items:center;gap:10px;">
              <div>
                <div class="eyebrow">All Open &amp; Closed Trades · Unified Blotter</div>
                <h2 class="section-title">Live Position &amp; Scaling Matrix</h2>
              </div>
              <div style="display:flex;flex-wrap:wrap;align-items:center;gap:6px;">
                ${[['open',`Open (${(f.open_trades||[]).length})`],['closed',`Closed (${(f.closed_trades||[]).length})`],['all','All'],['scaled','Scaled'],['winners','Winners'],['losers','Losers']].map(([k, lbl]) => `
                  <button class="f-pill" data-active="${state.tradeFilter === k}" onclick="window.FleetApp.setTradeFilter('${k}')">${lbl}</button>
                `).join('')}
                <input id="blotter-search-input" class="n-input" style="width:154px;" value="${esc(state.tradeSearch)}" placeholder="Filter pair/tag/reason..."
                  oninput="window.FleetApp.setTradeSearch(this.value)" />
              </div>
            </div>

            <div class="table-wrap">
              <table class="n-table tabular">
                <thead>
                  <tr>
                    <th>Bot / ID</th>
                    <th>Pair / Side</th>
                    <th class="num">Amount</th>
                    <th>Stake (Curr / Peak)</th>
                    <th>Open → Curr/Close</th>
                    <th>Scale + / -</th>
                    <th class="num">Locked</th>
                    <th class="num">Profit % ($)</th>
                    <th>Tags / Opened</th>
                    <th class="num">Act</th>
                  </tr>
                </thead>
                <tbody>
                  ${trades.length ? trades.map(t => {
                    const pctBar = Math.min(100, Math.round((t.stake_amount / Math.max(t.peak_stake, 1e-6)) * 100));
                    const sel = state.selectedUid === t.uid;
                    const inTag = t.enter_tag ? dTag(t.enter_tag) : '';
                    const outTag = t.exit_reason ? dTag(t.exit_reason) : '';
                    const isLocked = Boolean(findPairLock(t.bot_id, t.pair));
                    return `
                      <tr class="m-row" data-key="tr-${esc(t.uid)}" data-selected="${sel}" onclick="window.FleetApp.selectTrade('${esc(t.uid)}')">
                        <td><strong class="t-pri">${esc(dBot(t.bot_id))}</strong> <span class="mono t-dim">#${t.id}</span><div class="mono t-dim" style="font-size:10.5px;">${esc(t.duration)}</div></td>
                        <td>
                          <span class="mono t-pri" style="font-weight:600;">${esc(t.pair.replace('/USDC:USDC', ''))}</span>
                          <span class="pill mono ${t.is_short ? 'p-neg' : 'p-teal'}" style="margin-left:4px;padding:1px 5px;font-size:10.5px;">${t.side[0]} ${t.leverage}x</span>
                          ${!t.is_open ? '<span class="pill p-dim mono" style="margin-left:4px;padding:1px 4px;font-size:10px;">CLSD</span>' : ''}
                          ${isLocked ? `<span class="t-gold" style="margin-left:4px;display:inline-flex;vertical-align:middle;" title="Pair is locked">${ico('lock', true)}</span>` : ''}
                          ${t.has_open_orders ? `<span class="t-cyan" style="margin-left:3px;display:inline-flex;vertical-align:middle;" title="Has open exchange order">${ico('clock', true)}</span>` : ''}
                        </td>
                        <td class="num mono t-mut">${dQty(t.amount)}</td>
                        <td class="mono">
                          <div style="display:flex;align-items:center;gap:6px;">
                            <div class="bar-track" style="width:46px;"><div class="bar-fill-teal" style="width:${pctBar}%;"></div></div>
                            <span class="t-pri">${dUsdPlain(t.stake_amount, 0)}</span>
                            ${t.peak_stake > t.stake_amount ? `<span class="t-dim" style="font-size:10.5px;">/${dUsdPlain(t.peak_stake, 0)}</span>` : ''}
                          </div>
                        </td>
                        <td class="mono"><span class="t-mut">${fmtPx(t.open_rate)}</span> <span class="t-dim">→</span> <span class="t-pri">${fmtPx(t.current_rate)}</span></td>
                        <td class="mono">${(t.scale_ins + t.scale_outs) > 0 ? `<span class="pill p-cyan" style="padding:1px 5px;">+${t.scale_ins}</span> <span class="pill p-gold" style="padding:1px 5px;">-${t.scale_outs}</span>` : '<span class="t-dim">1</span>'}</td>
                        <td class="num mono ${t.locked_partial_pnl > 0 ? 't-gold' : 't-dim'}">${t.locked_partial_pnl > 0 ? dUsd(t.locked_partial_pnl) : '—'}</td>
                        <td class="num mono"><span class="pill ${t.profit_abs >= 0 ? 'p-teal' : 'p-neg'}" style="font-weight:600;">${t.profit_pct >= 0 ? '+' : ''}${t.profit_pct.toFixed(2)}% (${dUsd(t.profit_abs)})</span></td>
                        <td class="mono" style="font-size:11px;">
                          <div class="tag-cell">
                            ${(inTag || outTag) ? `
                              <div class="tag-pill-row">
                                ${inTag ? `<span class="tag-chip tag-in" title="Entry tag: ${esc(inTag)}">${esc(inTag)}</span>` : ''}
                                ${outTag ? `<span class="tag-chip tag-out" title="Exit reason: ${esc(outTag)}">→ ${esc(outTag)}</span>` : ''}
                              </div>` : ''}
                            <span class="t-dim" style="font-size:10px;">${esc(t.open_date)}</span>
                          </div>
                        </td>
                        <td class="num" onclick="event.stopPropagation()">
                          <div class="act-cell-grp">
                            ${t.is_open ? `<button class="n-btn n-btn-danger" style="padding:3px 6px;" title="Force Exit (Limit / Market / Partial)" onclick="window.FleetApp.openForceExitModal('${esc(t.bot_id)}','${esc(t.uid)}')">${ico('x', true)}</button>` : ''}
                            <button class="n-btn" style="padding:3px 6px;" title="All Freqtrade asset &amp; trade actions" onclick="window.FleetApp.openTradeActionMenu(event,'${esc(t.uid)}')">${ico('more', true)}</button>
                          </div>
                        </td>
                      </tr>`;
                  }).join('') : '<tr><td colspan="10" class="t-dim mono" style="text-align:center;padding:24px;">No trades match current filter.</td></tr>'}
                </tbody>
              </table>
            </div>
          </div>

          <div class="rail-stack">
            ${renderScalingEfficiencyWidget(s)}
            ${renderInspectorHTML()}
          </div>
        </section>

        <!-- 4. COMPLETE ORIGINAL FREQUI ANALYTICS SUITE -->
        <section class="grid-2">
          <!-- 4A. Period Returns (Diverging Zero-Baseline) -->
          <article class="n-panel" style="display:flex;flex-direction:column;gap:10px;">
            <div class="an-head">
              <div>
                <div class="eyebrow">Period Returns</div>
                <div class="an-title-row">
                  <h3 class="section-title">Profit Over Time Combined</h3>
                  ${ptItems.length ? `
                    <span class="an-meta-chip ${ptNet >= 0 ? 'pos' : 'neg'}">
                      ${state.profitMode === 'abs'
                        ? (state.privacy ? '$••' : `${ptNet >= 0 ? '+' : '-'}$${Math.abs(Math.round(ptNet)).toLocaleString('en-US')}`)
                        : `${ptNet >= 0 ? '+' : ''}${ptNet.toFixed(1)}%`}
                    </span>
                    <span class="an-meta-chip">${ptPosDays}G · ${ptNegDays}R</span>` : ''}
                </div>
              </div>
              <div style="display:flex;align-items:center;gap:5px;flex-wrap:wrap;">
                ${['days','weeks','months'].map(p => `<button class="f-pill" data-active="${state.profitPeriod === p}" onclick="window.FleetApp.setProfitPeriod('${p}')">${p[0].toUpperCase() + p.slice(1)}</button>`).join('')}
                <span class="t-dim">|</span>
                <button class="f-pill" data-active="${state.profitMode === 'abs'}" onclick="window.FleetApp.setProfitMode('abs')">Abs $</button>
                <button class="f-pill" data-active="${state.profitMode === 'rel'}" onclick="window.FleetApp.setProfitMode('rel')">Rel %</button>
              </div>
            </div>
            <div class="n-well pt-well">
              ${ptItems.length ? `<div class="pt-chart">${ptItems.map((d, idx) => {
                const val = ptVals[idx];
                const isPos = val >= 0;
                const availPos = Math.max(10, ptPosH - 16);
                const availNeg = Math.max(10, ptNegH - 16);
                const barH = isPos
                  ? (ptMaxPos > 0 ? Math.max(5, Math.round((Math.abs(val) / ptMaxPos) * availPos)) : 4)
                  : (ptMaxNeg > 0 ? Math.max(5, Math.round((Math.abs(val) / ptMaxNeg) * availNeg)) : 4);
                const valLbl = state.profitMode === 'abs'
                  ? (state.privacy ? '$••' : `${val >= 0 ? '+' : '-'}$${Math.abs(Math.round(val))}`)
                  : `${val >= 0 ? '+' : ''}${val.toFixed(1)}%`;
                const tipUsd = state.privacy ? '$••' : `${d.abs_profit >= 0 ? '+' : '-'}$${Math.abs(Number(d.abs_profit || 0)).toFixed(2)}`;
                const tipRel = `${Number(d.rel_profit_pct || 0) >= 0 ? '+' : ''}${Number(d.rel_profit_pct || 0).toFixed(2)}%`;
                return `
                  <div class="pt-col" title="${esc(d.label)} · ${tipUsd} (${tipRel}) · ${d.trade_count} trade${d.trade_count === 1 ? '' : 's'}">
                    <div class="pt-top" style="height:${ptPosH}px;">
                      ${isPos ? `<span class="pt-val t-teal">${valLbl}</span><div class="pt-bar-pos" style="height:${barH}px;"></div>` : ''}
                    </div>
                    <div class="pt-zero"></div>
                    <div class="pt-bot" style="height:${ptNegH}px;">
                      ${!isPos ? `<div class="pt-bar-neg" style="height:${barH}px;"></div><span class="pt-val t-neg">${valLbl}</span>` : ''}
                    </div>
                    <div class="pt-foot">
                      <span class="pt-date">${esc(d.label)}</span>
                      <span class="pt-cnt">${d.trade_count}t</span>
                    </div>
                  </div>`;
              }).join('')}</div>` : '<div class="t-dim mono" style="padding:48px 0;text-align:center;">No closed trades in period</div>'}
            </div>
          </article>

          <!-- 4B. Wallet History (Abs $ / Rel % Toggle + Interactive Bot Chips) -->
          <article class="n-panel" style="display:flex;flex-direction:column;gap:8px;">
            <div class="an-head">
              <div>
                <div class="eyebrow">Per-Instance Capital</div>
                <div class="an-title-row">
                  <h3 class="section-title">Wallet History</h3>
                  <span class="an-meta-chip">${state.walletMode === 'pct' ? 'Normalized %' : 'Absolute USD'}</span>
                </div>
              </div>
              <div style="display:flex;align-items:center;gap:5px;">
                ${state.hiddenWalletBots.size > 0 ? `<button class="f-pill mono" onclick="window.FleetApp.resetWalletBots()" title="Show all bots">Show all</button>` : ''}
                <button class="f-pill" data-active="${state.walletMode === 'abs'}" onclick="window.FleetApp.setWalletMode('abs')" title="Show absolute wallet balances in USD">Abs $</button>
                <button class="f-pill" data-active="${state.walletMode === 'pct'}" onclick="window.FleetApp.setWalletMode('pct')" title="Show percentage change normalized to 0% at start">Rel %</button>
              </div>
            </div>
            ${wlList.length ? `
              <div class="wl-legend-row">
                ${wlList.map(w => {
                  const isOff = state.hiddenWalletBots.has(w.id);
                  const ser = w.series || [];
                  const baseV = Number(ser.find(p => Number(p.v) > 0)?.v || ser[0]?.v || 0);
                  const lastV = Number(ser[ser.length - 1]?.v || 0);
                  const pctChg = baseV > 0 ? ((lastV / baseV) - 1) * 100 : 0;
                  const chipVal = state.walletMode === 'pct'
                    ? `${pctChg >= 0 ? '+' : ''}${pctChg.toFixed(1)}%`
                    : (state.privacy ? '$••' : `$${Math.round(lastV).toLocaleString('en-US')}`);
                  const valCls = state.walletMode === 'pct' ? (pctChg > 0.04 ? 't-teal' : (pctChg < -0.04 ? 't-neg' : 't-mut')) : 't-mut';
                  return `
                    <button class="wl-chip" data-off="${isOff}" onclick="window.FleetApp.toggleWalletBot('${esc(w.id)}')" title="Click to ${isOff ? 'show' : 'hide'} ${esc(dBot(w.id))}">
                      <span class="wl-chip-dot" style="background:${esc(w.color)};"></span>
                      <span>${esc(dBot(w.id))}</span>
                      <span class="wl-chip-val ${valCls}">${chipVal}</span>
                    </button>`;
                }).join('')}
              </div>` : ''}
            <div class="n-well" style="padding:8px 8px 6px;">${C.multiWalletSVG(wlList, { privacy: state.privacy, mode: state.walletMode, hiddenIds: state.hiddenWalletBots })}</div>
          </article>

          <!-- 4C. Trades Log (% per Trade) — Auto-Scaled & Clickable -->
          <article class="n-panel" style="display:flex;flex-direction:column;gap:10px;">
            <div class="an-head">
              <div>
                <div class="eyebrow">Chronological Returns</div>
                <h3 class="section-title">Trades Log (% per Trade)</h3>
              </div>
              <div style="display:flex;align-items:center;gap:5px;flex-wrap:wrap;">
                <span class="an-meta-chip">${tlog.length} trades</span>
                ${tlog.length ? `
                  <span class="an-meta-chip">${tlogWins}W / ${tlogLosses}L</span>
                  <span class="an-meta-chip ${tlogAvg >= 0 ? 'pos' : 'neg'}">Avg ${tlogAvg >= 0 ? '+' : ''}${tlogAvg.toFixed(1)}%</span>` : ''}
              </div>
            </div>
            <div class="n-well tl-well">
              ${tlog.length ? `
                <div class="tl-axis">
                  <span>+${Math.round(tlogMaxAbs)}%</span>
                  <span style="color:#88adc0;">0%</span>
                  <span>-${Math.round(tlogMaxAbs)}%</span>
                </div>
                <div class="tl-bars">
                  ${tlog.map(item => {
                    const v = Number(item.profit_pct || 0);
                    const h = Math.max(3, Math.round((Math.abs(v) / tlogMaxAbs) * 56));
                    const isSel = state.selectedUid && state.selectedUid === item.uid;
                    const tipUsd = state.privacy ? '' : ` (${Number(item.profit_abs || 0) >= 0 ? '+' : '-'}$${Math.abs(Number(item.profit_abs || 0)).toFixed(2)})`;
                    const tip = `${dBot(item.bot_name)} · ${item.pair} · ${v >= 0 ? '+' : ''}${v.toFixed(2)}%${tipUsd} · ${item.is_open ? 'OPEN' : 'CLOSED'}${item.date ? ' · ' + item.date : ''}`;
                    return `
                      <div class="tl-col" data-selected="${Boolean(isSel)}" onclick="window.FleetApp.selectTrade('${esc(item.uid)}')" title="${esc(tip)}">
                        <div class="tl-half-top">${v >= 0 ? `<div class="tl-bar-pos" data-open="${Boolean(item.is_open)}" style="height:${h}px;"></div>` : ''}</div>
                        <div class="tl-zero"></div>
                        <div class="tl-half-bot">${v < 0 ? `<div class="tl-bar-neg" data-open="${Boolean(item.is_open)}" style="height:${h}px;"></div>` : ''}</div>
                      </div>`;
                  }).join('')}
                </div>` : '<div class="t-dim mono" style="width:100%;text-align:center;align-self:center;">No trades yet</div>'}
            </div>
          </article>

          <!-- 4D. Profit Distribution — Return Skewness + Zero Boundary -->
          <article class="n-panel" style="display:flex;flex-direction:column;gap:10px;">
            <div class="an-head">
              <div>
                <div class="eyebrow">Return Skewness</div>
                <div class="an-title-row">
                  <h3 class="section-title">Profit Distribution</h3>
                  ${histTotal > 0 ? `<span class="an-meta-chip ${histPosPct >= 50 ? 'pos' : 'neg'}">${histPosPct.toFixed(0)}% positive</span>` : ''}
                </div>
              </div>
              <div style="display:flex;align-items:center;gap:5px;">
                <span class="t-mut" style="font-size:11px;">Bins:</span>
                ${[10, 20, 30].map(n => `<button class="f-pill mono" data-active="${state.histBins === n}" onclick="window.FleetApp.setHistBins(${n})">${n}</button>`).join('')}
              </div>
            </div>
            <div class="n-well hd-well">
              ${hist.length ? hist.map((b, i) => {
                const h = Math.max(8, Math.round((b.count / maxBin) * 84));
                const share = histTotal > 0 ? ((b.count / histTotal) * 100).toFixed(1) : '0.0';
                const zeroDiv = (histHasNeg && i === histFirstPosIdx)
                  ? '<div class="hd-zero-div" title="0% return boundary"><span class="hd-zero-tag">0%</span></div>'
                  : '';
                return `${zeroDiv}
                  <div class="hd-col" title="Bin center ${b.center >= 0 ? '+' : ''}${b.center}% · ${b.count} trade${b.count === 1 ? '' : 's'} (${share}%)">
                    <span class="hd-cnt">${b.count}</span>
                    <div class="${b.positive ? 'hd-bar-pos' : 'hd-bar-neg'}" style="height:${h}px;"></div>
                    <span class="hd-lbl">${b.center >= 0 ? '+' : ''}${b.center}%</span>
                  </div>`;
              }).join('') : '<div class="t-dim mono" style="width:100%;text-align:center;align-self:center;">No distribution data yet</div>'}
            </div>
          </article>
        </section>
      </div>`;

    if (isSameView) {
      morphHTML(stage, overviewHtml);
    } else {
      stage.innerHTML = overviewHtml;
      stage.dataset.view = 'overview';
    }

    const nextFeed = document.getElementById('trade-feed-scroll');
    if (nextFeed) {
      if (state._resetFeedScroll) nextFeed.scrollTop = 0;
      else if (!isSameView && prevFeedScroll > 0) nextFeed.scrollTop = prevFeedScroll;
    }
    state._resetFeedScroll = false;

    const nextLadder = document.getElementById('inspector-ladder-scroll');
    if (nextLadder) {
      if (state._resetLadderScroll) nextLadder.scrollTop = 0;
      else if (!isSameView && prevLadderScroll > 0) nextLadder.scrollTop = prevLadderScroll;
    }
    state._resetLadderScroll = false;
    recordRenderPerf(performance.now() - _renderT0, false);
  }

  function renderAssetItemHTML(bot, pair, openTrade, closedForPair) {
    const isAct = (state.chartBotId === bot.id && state.chartPair === pair);
    const shortPair = pair.replace('/USDC:USDC', '');
    if (openTrade) {
      const lockedTag = openTrade.locked_partial_pnl > 0
        ? `<span class="t-gold">L:${dUsd(openTrade.locked_partial_pnl)}</span>`
        : '';
      const scaleTag = (openTrade.scale_ins + openTrade.scale_outs) > 0
        ? `<span class="t-cyan">+${openTrade.scale_ins}</span>/<span class="t-gold">-${openTrade.scale_outs}</span>`
        : '<span class="t-dim">1f</span>';
      return `
        <button class="wl-item" data-active="${isAct}" onclick="window.FleetApp.selectChartAsset('${esc(bot.id)}','${esc(pair)}','${esc(openTrade.uid)}')">
          <div class="wl-row-top">
            <div style="display:flex;align-items:center;gap:5px;min-width:0;">
              <span class="mono" style="font-weight:600;font-size:12px;overflow:hidden;text-overflow:ellipsis;">${esc(shortPair)}</span>
              <span class="pill mono ${openTrade.is_short ? 'p-neg' : 'p-teal'}" style="padding:0 4px;font-size:9.5px;">${openTrade.side[0]} ${openTrade.leverage}x</span>
            </div>
            <span class="mono ${openTrade.profit_pct >= 0 ? 't-teal' : 't-neg'}" style="font-weight:600;font-size:11.5px;">${openTrade.profit_pct >= 0 ? '+' : ''}${openTrade.profit_pct.toFixed(1)}%</span>
          </div>
          <div class="wl-row-stats">
            <span>${dUsdPlain(openTrade.stake_amount, 0)} · @${fmtPx(openTrade.current_rate)}</span>
            <span>${scaleTag} ${lockedTag} · ${esc(openTrade.duration)}</span>
          </div>
        </button>`;
    }

    // Flat / Watchlist asset with compact historical stats if previously traded on this bot
    const nClosed = closedForPair.length;
    const wins = closedForPair.filter(x => x.profit_abs > 0).length;
    const netClosed = closedForPair.reduce((acc, x) => acc + x.profit_abs, 0);
    return `
      <button class="wl-item" data-active="${isAct}" onclick="window.FleetApp.selectChartAsset('${esc(bot.id)}','${esc(pair)}',null)">
        <div class="wl-row-top">
          <div style="display:flex;align-items:center;gap:5px;min-width:0;">
            <span class="mono" style="font-weight:600;font-size:12px;overflow:hidden;text-overflow:ellipsis;">${esc(shortPair)}</span>
            <span class="pill p-dim mono" style="padding:0 4px;font-size:9.5px;">FLAT</span>
          </div>
          <span class="mono ${nClosed ? (netClosed >= 0 ? 't-teal' : 't-neg') : 't-dim'}" style="font-size:11px;">${nClosed ? dUsd(netClosed) : '—'}</span>
        </div>
        <div class="wl-row-stats">
          <span>${nClosed ? `${nClosed} closed · ${wins}W/${nClosed - wins}L` : 'Watchlist · Ready'}</span>
          <span class="t-dim">${esc(bot.timeframe)}</span>
        </div>
      </button>`;
  }

  function renderChartPage() {
    state.logsShellMounted = false;
    const f = state.fleet;
    const stage = document.getElementById('stage');
    if (!f || !stage) return;

    const bots = f.bots || [];
    const isAllScope = state.activeBot === 'ALL';
    const activeChartBot = bots.find(b => b.id === state.chartBotId) || bots.find(b => b.online) || bots[0];
    if (!activeChartBot) {
      stage.innerHTML = '<div class="n-panel t-dim mono">No bots configured.</div>';
      return;
    }

    const q = state.pairSearch.trim().toLowerCase();
    const botsForRail = isAllScope ? bots : bots.filter(b => b.id === state.activeBot);

    // Pairs for header dropdown (for the currently charted bot)
    const openForChartBot = (f.open_trades || []).filter(t => t.bot_id === activeChartBot.id);
    const headerPairs = [...new Set([...openForChartBot.map(t => t.pair), ...(activeChartBot.whitelist || [])])];

    const pairTrades = [...(f.open_trades || []), ...(f.closed_trades || [])].filter(
      t => t.bot_id === activeChartBot.id && t.pair === state.chartPair
    );
    const hiddenCount = state.candlesData?.hidden_empty_columns?.length || 0;

    // Build left rail asset sections (per-instance sections when ALL is selected; flat list when single bot selected)
    let totalVisiblePairs = 0;
    const railSectionsHTML = botsForRail.map(b => {
      const botOpens = (f.open_trades || []).filter(t => t.bot_id === b.id);
      const botClosed = (f.closed_trades || []).filter(t => t.bot_id === b.id);
      const openMap = new Map(botOpens.map(t => [t.pair, t]));
      const pairs = [...new Set([...botOpens.map(t => t.pair), ...(b.whitelist || [])])]
        .filter(p => !q || p.toLowerCase().includes(q) || dBot(b.id).toLowerCase().includes(q));
      totalVisiblePairs += pairs.length;

      const itemsHTML = !b.online
        ? '<div class="t-dim mono" style="font-size:10.5px;padding:4px 6px;">Instance offline</div>'
        : (pairs.length
            ? pairs.map(pair => renderAssetItemHTML(b, pair, openMap.get(pair), botClosed.filter(c => c.pair === pair))).join('')
            : '<div class="t-dim mono" style="font-size:10.5px;padding:4px 6px;">No matching pairs</div>');

      if (!isAllScope) return itemsHTML;

      return `
        <div class="wl-group">
          <div class="wl-group-head" onclick="window.FleetApp.selectBot('${esc(b.id)}')" title="Click to focus ${esc(dBot(b.id))}">
            <div style="display:flex;align-items:center;gap:6px;min-width:0;">
              <span style="width:6px;height:6px;border-radius:50%;background:${b.online ? b.color : '#e86f7c'};flex:none;"></span>
              <strong class="t-pri" style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${esc(dBot(b.id))}</strong>
            </div>
            <span class="mono ${b.online ? (b.open_pnl >= 0 ? 't-teal' : 't-neg') : 't-dim'}" style="font-size:10.5px;">${b.online ? `${b.open_slots}/${b.max_slots} · ${b.open_pct >= 0 ? '+' : ''}${b.open_pct.toFixed(1)}%` : 'OFF'}</span>
          </div>
          ${itemsHTML}
        </div>`;
    }).join('');

    stage.dataset.view = 'chart';
    state.lastInspectorSig = '';
    state.lastStatsSig = '';
    stage.innerHTML = `
      <div class="grid-chart-desk">
        <aside class="n-panel" style="display:flex;flex-direction:column;gap:12px;">
          <div class="controls-box">
            <div style="display:flex;justify-content:space-between;align-items:center;">
              <span class="eyebrow">Bot Controls</span>
              <span class="mono ${isAllScope ? 't-dim' : 't-teal'}" style="font-size:11px;">${isAllScope ? 'All Fleet' : esc(dBot(activeChartBot.id))}</span>
            </div>
            <div style="display:grid;grid-template-columns:repeat(4,1fr);gap:5px;" class="mono">
              <button class="n-btn" ${isAllScope ? 'disabled' : ''} onclick="window.FleetApp.botAction('${esc(activeChartBot.id)}','start')" title="Start">${ico('play')}</button>
              <button class="n-btn n-btn-danger" ${isAllScope ? 'disabled' : ''} onclick="window.FleetApp.botAction('${esc(activeChartBot.id)}','stop')" title="Stop">${ico('stop')}</button>
              <button class="n-btn n-btn-warn" ${isAllScope ? 'disabled' : ''} onclick="window.FleetApp.botAction('${esc(activeChartBot.id)}','stopbuy')" title="Pause Entries">${ico('pause')}</button>
              <button class="n-btn n-btn-sync" ${isAllScope ? 'disabled' : ''} onclick="window.FleetApp.botAction('${esc(activeChartBot.id)}','reload_config')" title="Reload Config">${ico('refresh')}</button>
            </div>
            ${isAllScope ? '<div class="controls-shade"><span>Please select an instance</span></div>' : ''}
          </div>

          <div style="display:flex;flex-direction:column;gap:7px;">
            <div style="display:flex;justify-content:space-between;align-items:center;">
              <span class="eyebrow">${isAllScope ? `Fleet Assets (${totalVisiblePairs})` : `Select Asset (${totalVisiblePairs})`}</span>
              <span class="t-dim" style="font-size:10.5px;">Open first</span>
            </div>
            <input class="n-input" value="${esc(state.pairSearch)}" placeholder="Search asset..."
              oninput="window.FleetApp.setPairSearch(this.value)" />
          </div>

          <div class="wl-scroll">${railSectionsHTML}</div>
        </aside>

        <div style="display:flex;flex-direction:column;gap:14px;min-width:0;">
          <section class="n-panel" style="display:flex;flex-direction:column;gap:10px;">
            <div style="display:flex;flex-wrap:wrap;justify-content:space-between;align-items:center;gap:8px;">
              <div style="display:flex;flex-wrap:wrap;align-items:center;gap:7px;">
                <select class="n-select" onchange="window.FleetApp.selectChartBot(this.value)">
                  ${bots.map(b => `<option value="${esc(b.id)}" ${b.id === activeChartBot.id ? 'selected' : ''}>${esc(dBot(b.id))}</option>`).join('')}
                </select>
                <select class="n-select" style="border-color:rgba(53,230,192,0.48);" onchange="window.FleetApp.selectChartPair(this.value)">
                  ${headerPairs.map(p => `<option value="${esc(p)}" ${p === state.chartPair ? 'selected' : ''}>${esc(p)}</option>`).join('')}
                </select>
                <div style="display:flex;gap:4px;">
                  ${['5m','15m','1h','4h','1d'].map(tf => `<button class="f-pill mono" data-active="${state.chartTf === tf}" onclick="window.FleetApp.selectChartTf('${tf}')">${tf}</button>`).join('')}
                </div>
                <span class="t-dim">|</span>
                <div style="display:flex;gap:3px;" title="Historical candle bars loaded (cached 60s)">
                  ${[[250,'250'],[500,'500'],[1000,'1K'],[1500,'1.5K']].map(([n, lbl]) => `<button class="f-pill mono" data-active="${state.chartLimit === n}" onclick="window.FleetApp.selectChartLimit(${n})">${lbl}</button>`).join('')}
                </div>
                ${(activeChartBot.online && state.chartPair) ? `
                  <button class="n-btn mono" style="padding:4px 9px;" title="Freqtrade actions for ${esc(state.chartPair)} (Force Enter, Lock, Blacklist, Exit)"
                    onclick="window.FleetApp.openPairActionMenu(event,'${esc(activeChartBot.id)}','${esc(state.chartPair)}')">${ico('sliders')}<span>Pair Actions</span>${ico('chevron', true)}</button>` : ''}
              </div>
              <div style="display:flex;flex-wrap:wrap;gap:5px;">
                <button class="f-pill" data-active="${state.showEntryLines}" onclick="window.FleetApp.toggleEntryLines()" title="Toggle Avg Entry price line">Entry Line</button>
                <button class="f-pill" data-active="${state.showStoplossLines}" onclick="window.FleetApp.toggleStoplossLines()" title="Toggle active trade Stoploss price line">Stoploss</button>
                <button class="f-pill" data-active="${state.showOverlays}" onclick="window.FleetApp.toggleOverlays()" title="Toggle main-chart price overlays &amp; signal dots">Overlays</button>
                <button class="f-pill" data-active="${state.showScaleMarkers}" onclick="window.FleetApp.toggleMarkers()" title="Green = Buy / Cover · Red = Sell / Short">Markers <span class="t-teal">●</span><span class="t-neg">●</span></button>
                <button class="f-pill" data-active="${state.showVolume}" onclick="window.FleetApp.toggleVolume()">Vol</button>
                <button class="f-pill" data-active="${state.showIndicators}" onclick="window.FleetApp.toggleIndicators()" title="Toggle lower indicator subplots">Indicators</button>
              </div>
            </div>

            ${(state.candlesData?.overlay_indicators?.length && state.showOverlays) ? `
              <div class="ov-chip-bar">
                <span class="t-dim mono" style="font-size:10.5px;">Overlays:</span>
                ${state.candlesData.overlay_indicators.map((ind, idx) => {
                  const col = ind.color || C.IND_COLORS[(idx + 2) % C.IND_COLORS.length];
                  const isOff = state.hiddenSeries.has(ind.name);
                  const isScatter = ind.plot_type === 'scatter';
                  const lbl = ind.label || ind.name;
                  const swatch = isScatter
                    ? `<span class="ind-dot" style="background:${col};box-shadow:0 0 6px ${col}66;"></span>`
                    : `<span class="ov-line-swatch" style="background:${col};"></span>`;
                  const countBadge = isScatter && ind.count ? `<span class="t-dim" style="font-size:9.5px;">(${ind.count})</span>` : '';
                  const tip = `${lbl} (${ind.name}) · ${isScatter ? `Scatter (${ind.count || 0} pts)` : `Line (${Math.round((ind.coverage || 0) * 100)}% cov)`} · Click to toggle`;
                  return `<button class="ind-chip" data-off="${isOff}" title="${esc(tip)}" onclick="window.FleetApp.toggleSeries('${esc(ind.name)}')">
                    ${swatch}
                    <span>${esc(lbl)}</span>
                    ${countBadge}
                    <span class="t-mut" data-overlay-val="${esc(ind.name)}">${fmtPx(ind.latest)}</span>
                  </button>`;
                }).join('')}
              </div>` : ''}

            <div class="n-well mono tabular" id="ohlc-bar" style="display:flex;flex-wrap:wrap;justify-content:space-between;gap:8px;font-size:11.5px;padding:7px 10px;">
              <span>${state.candlesLoading ? 'Loading candles…' : (state.candlesError ? `<span class="t-gold">Timeframe ${esc(state.chartTf)} not cached by ${esc(dBot(activeChartBot.id))} (native: ${esc(activeChartBot.timeframe)})</span>` : `${esc(state.chartPair || '—')} (${esc(state.chartTf)}) · Hover chart for OHLC`)}</span>
              <span class="t-dim">${hiddenCount > 0 ? `${hiddenCount} empty subplots hidden` : 'Active indicators only'}</span>
            </div>

            <div class="n-well" style="padding:8px;">
              <div id="lc-price" class="lc-price-box"></div>
              <div id="lc-panes"></div>
            </div>
          </section>

          <section class="n-panel" style="display:flex;flex-direction:column;gap:8px;">
            <div style="display:flex;justify-content:space-between;font-size:12px;">
              <strong class="t-pri">Trades on ${esc(state.chartPair || '—')} (${pairTrades.length})</strong>
              <span class="t-dim">Click any trade to inspect fill ladder →</span>
            </div>
            ${pairTrades.length ? pairTrades.map(t => {
              const inTag = t.enter_tag ? dTag(t.enter_tag) : '';
              const outTag = t.exit_reason ? dTag(t.exit_reason) : '';
              return `
              <div class="m-row n-well mono tabular" data-selected="${state.selectedUid === t.uid}"
                onclick="window.FleetApp.selectTrade('${esc(t.uid)}')"
                style="display:flex;flex-wrap:wrap;justify-content:space-between;align-items:center;gap:8px;padding:8px 10px;">
                <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
                  <strong class="t-pri">${esc(dBot(t.bot_id))} #${t.id}</strong>
                  <span class="${t.is_short ? 't-neg' : 't-teal'}">${t.side} ${t.leverage}x</span>
                  <span class="t-dim">${t.is_open ? 'OPEN' : 'CLOSED'}</span>
                  ${inTag ? `<span class="tag-chip tag-in" title="Entry tag: ${esc(inTag)}">${esc(inTag)}</span>` : ''}
                  ${outTag ? `<span class="tag-chip tag-out" title="Exit reason: ${esc(outTag)}">→ ${esc(outTag)}</span>` : ''}
                </div>
                <div><span class="t-mut">${fmtPx(t.open_rate)} → ${fmtPx(t.current_rate)}</span> · <span class="t-cyan">+${t.scale_ins}</span>/<span class="t-gold">-${t.scale_outs}</span></div>
                <div style="display:flex;align-items:center;gap:8px;">
                  <span class="${t.profit_abs >= 0 ? 't-teal' : 't-neg'}" style="font-weight:600;">${t.profit_pct >= 0 ? '+' : ''}${t.profit_pct.toFixed(2)}% (${dUsd(t.profit_abs)})</span>
                  <button class="n-btn" style="padding:3px 6px;" title="Trade &amp; pair actions" onclick="window.FleetApp.openTradeActionMenu(event,'${esc(t.uid)}')">${ico('more', true)}</button>
                </div>
              </div>`;
            }).join('') : '<div class="n-well t-dim mono" style="font-size:11.5px;">No open or recent closed trades on this pair.</div>'}
          </section>
        </div>

        <div class="rail-stack">
          <div id="chart-inspector-host">${renderInspectorHTML()}</div>
          <div id="chart-stats-host">${renderTradeStatsWidgetHTML()}</div>
        </div>
      </div>`;

    if (state.candlesData && !state.candlesLoading) {
      chartDesk.render(
        document.getElementById('lc-price'),
        document.getElementById('lc-panes'),
        state.candlesData,
        {
          showScaleMarkers: state.showScaleMarkers,
          showOverlays: state.showOverlays,
          showIndicators: state.showIndicators,
          showEntryLines: state.showEntryLines,
          showStoplossLines: state.showStoplossLines,
          showVolume: state.showVolume,
          hiddenSeries: state.hiddenSeries,
          onToggleSeries: (name) => window.FleetApp.toggleSeries(name),
          onHover: bar => {
            const el = document.getElementById('ohlc-bar');
            if (!el) return;
            const dStr = new Date(bar.time * 1000).toISOString().slice(0, 16).replace('T', ' ');
            el.innerHTML = `<span><span class="t-mut">${dStr} UTC</span> · O ${fmtPx(bar.open)} · H ${fmtPx(bar.high)} · L ${fmtPx(bar.low)} · C <strong class="${bar.close >= bar.open ? 't-teal' : 't-neg'}">${fmtPx(bar.close)}</strong></span><span class="t-dim">${hiddenCount} empty subplots hidden</span>`;
          },
        }
      );
    }
  }

  /* ==================== SCROLL-SAFE LIVE LOGS VIEW ==================== */
  function fleetHealthInnerHTML() {
    const f = state.fleet || {};
    const s = f.summary || {};
    const bots = f.bots || [];
    const onlinePct = s.total_bots ? Math.round(((s.online_bots || 0) / s.total_bots) * 100) : 0;
    const pollSec = Math.max(2, Math.round((f.poll_interval_seconds || state.pollIntervalMs / 1000) || 5));

    const allLocks = [];
    const allBlacklists = [];
    bots.forEach(b => {
      (b.locks || []).forEach(lk => allLocks.push({ botId: b.id, ...lk }));
      (b.blacklist || []).forEach(pair => allBlacklists.push({ botId: b.id, pair }));
    });

    const lockRows = allLocks.length
      ? allLocks.slice(0, 10).map(lk => `
          <div style="display:flex;justify-content:space-between;align-items:center;gap:6px;padding:5px 0;border-bottom:1px solid var(--rule);">
            <div style="min-width:0;">
              <div class="mono t-pri" style="font-size:11.5px;font-weight:600;">${esc(lk.pair)} <span class="t-gold">(${esc(lk.side || '*')})</span></div>
              <div class="t-dim" style="font-size:10.5px;">${esc(dBot(lk.botId))} · until ${esc(lk.until || '—')}</div>
            </div>
            <button class="n-btn" style="padding:2px 7px;font-size:10.5px;" onclick="window.FleetApp.botAction('${esc(lk.botId)}','unlock_pair',{lockid:${Number(lk.id)},pair:'${esc(lk.pair)}'})">Unlock</button>
          </div>`).join('')
      : '<div class="t-dim" style="font-size:11.5px;padding:4px 0;">No active pair locks across the fleet.</div>';

    const blRows = allBlacklists.length
      ? allBlacklists.slice(0, 10).map(bl => `
          <div style="display:flex;justify-content:space-between;align-items:center;gap:6px;padding:4px 0;border-bottom:1px solid var(--rule);">
            <span class="mono t-pri" style="font-size:11.5px;">${esc(bl.pair)} <span class="t-dim">· ${esc(dBot(bl.botId))}</span></span>
            <button class="n-btn" style="padding:2px 7px;font-size:10.5px;" onclick="window.FleetApp.botAction('${esc(bl.botId)}','blacklist_remove',{pair:'${esc(bl.pair)}'})">Remove</button>
          </div>`).join('')
      : '<div class="t-dim" style="font-size:11.5px;padding:4px 0;">No runtime blacklisted pairs.</div>';

    return `
      <div style="display:flex;justify-content:space-between;align-items:center;">
        <div><div class="eyebrow">Instance Status</div><h2 class="section-title">Fleet Health &amp; Locks</h2></div>
        <span class="pill mono ${(s.online_bots || 0) === (s.total_bots || 0) && s.total_bots ? 'p-teal' : 'p-gold'}">${s.online_bots ?? 0}/${s.total_bots ?? 0} ONLINE</span>
      </div>
      <div class="n-well mono" style="display:flex;flex-direction:column;gap:6px;font-size:11.5px;">
        <div style="display:flex;justify-content:space-between;"><span class="t-mut">Fleet Availability</span><span class="t-teal" style="font-weight:600;">${onlinePct}%</span></div>
        <div class="bar-track"><div class="bar-fill-teal" style="width:${onlinePct}%;"></div></div>
        <div style="display:flex;justify-content:space-between;font-size:10.5px;" class="t-dim"><span>Refresh: ${pollSec}s</span><span>API RTT: ${Math.round(state.perf.avgApiMs || 0)}ms</span></div>
      </div>
      <div class="tabular" style="font-size:12px;">
        ${bots.map(b => `
          <div style="display:flex;justify-content:space-between;align-items:center;padding:5px 0;border-bottom:1px solid var(--rule);">
            <span class="mono" style="display:inline-flex;align-items:center;gap:6px;">
              <span style="width:7px;height:7px;border-radius:50%;background:${b.online ? '#35e6c0' : '#e86f7c'};"></span>
              <span class="t-pri">${esc(dBot(b.id))}</span>
            </span>
            <span class="mono ${b.online ? 't-mut' : 't-neg'}" style="font-size:11px;">${b.online ? `${esc(b.state)} · ${b.open_slots}/${b.max_slots}` : 'OFFLINE'}</span>
          </div>`).join('')}
      </div>
      <div style="display:flex;flex-direction:column;gap:4px;">
        <div class="eyebrow">Active Pair Locks (${allLocks.length})</div>
        <div class="n-well" style="padding:6px 10px;max-height:170px;overflow-y:auto;">${lockRows}</div>
      </div>
      <div style="display:flex;flex-direction:column;gap:4px;">
        <div class="eyebrow">Runtime Blacklist (${allBlacklists.length})</div>
        <div class="n-well" style="padding:6px 10px;max-height:140px;overflow-y:auto;">${blRows}</div>
      </div>`;
  }

  function patchFleetHealthCard() {
    const el = document.getElementById('fleet-health-card');
    if (el) morphHTML(el, fleetHealthInnerHTML());
  }

  function getFilteredLogs() {
    const q = state.logQuery.trim().toLowerCase();
    return (state.logsData || []).filter(l =>
      (state.logSrc === 'ALL' || l.source === state.logSrc) &&
      (state.logLvl === 'ALL' || l.level === state.logLvl) &&
      (!q || l.message.toLowerCase().includes(q) || dBot(l.source).toLowerCase().includes(q))
    );
  }

  function patchLogsPauseBanner() {
    const el = document.getElementById('logs-pause-banner');
    const btn = document.getElementById('logs-pause-btn');
    if (btn) {
      btn.dataset.active = String(state.logsPaused);
      btn.innerHTML = state.logsPaused
        ? `${ico('play', true)}<span>Resume Stream</span>`
        : `${ico('pause', true)}<span>Pause Stream</span>`;
    }
    if (!el) return;
    const box = document.getElementById('logs-scroll-box');
    const scrolled = Boolean(box && box.scrollTop > 24);
    if (state.logsPendingCount > 0 || (scrolled && !state.logsPaused)) {
      el.style.display = 'flex';
      el.innerHTML = `<span class="t-gold mono">${state.logsPendingCount > 0 ? `${state.logsPendingCount} newer log lines buffered while scrolled` : 'Auto-refresh paused while scrolled down'}</span>
        <button class="link-btn" onclick="window.FleetApp.resumeLogsToTop()">Jump to latest ↑</button>`;
    } else {
      el.style.display = 'none';
    }
  }

  function patchLogsListOnly() {
    const box = document.getElementById('logs-scroll-box');
    const cntEl = document.getElementById('logs-count-lbl');
    if (!box) return;
    const prevScrollTop = box.scrollTop;
    const filtered = getFilteredLogs();
    if (cntEl) cntEl.textContent = `(${filtered.length})`;

    morphHTML(box, filtered.length ? filtered.map((l, idx) => {
      const cls = l.level === 'ERROR' ? 'p-neg' : (l.level === 'WARNING' ? 'p-gold' : 'p-cyan');
      const txt = l.level === 'ERROR' ? 't-neg' : (l.level === 'WARNING' ? 't-gold' : 't-pri');
      return `<div data-key="log-${l.ts_ms || 0}-${idx}-${esc(l.source)}" style="display:flex;gap:8px;align-items:flex-start;">
        <span class="t-dim" style="flex:none;">${esc(l.ts)}</span>
        <span class="pill ${cls}" style="flex:none;padding:0 6px;font-size:10.5px;">${esc(dBot(l.source))}</span>
        <span class="${txt}" style="word-break:break-word;">${esc(scrubLogText(l.message))}</span>
      </div>`;
    }).join('') : '<div class="t-dim" style="text-align:center;padding:24px;">No log entries match filter.</div>');

    // Restore exact scrollTop so the viewport NEVER jumps!
    box.scrollTop = prevScrollTop;
  }

  function renderLogsPage() {
    chartDesk.destroy();
    const f = state.fleet;
    const stage = document.getElementById('stage');
    if (!stage) return;
    const bots = f?.bots || [];
    const srcs = ['ALL', ...bots.map(b => b.id)];

    stage.dataset.view = 'logs';
    stage.innerHTML = `
      <div class="grid-logs">
        <section id="fleet-health-card" class="n-panel" style="display:flex;flex-direction:column;gap:12px;">
          ${fleetHealthInnerHTML()}
        </section>

        <section class="n-panel" style="display:flex;flex-direction:column;gap:10px;">
          <div style="display:flex;flex-wrap:wrap;justify-content:space-between;align-items:center;gap:8px;">
            <div><div class="eyebrow">Centralized Stream</div><h2 class="section-title">Unified Multi-Bot Logs <span id="logs-count-lbl" class="t-mut mono"></span></h2></div>
            <div style="display:flex;flex-wrap:wrap;align-items:center;gap:6px;">
              <button class="f-pill mono" id="logs-pause-btn" style="display:inline-flex;align-items:center;gap:5px;" data-active="${state.logsPaused}" onclick="window.FleetApp.toggleLogsPause()">${state.logsPaused ? `${ico('play', true)}<span>Resume Stream</span>` : `${ico('pause', true)}<span>Pause Stream</span>`}</button>
              ${['ALL','INFO','WARNING','ERROR'].map(lv => `<button class="f-pill mono" data-active="${state.logLvl === lv}" onclick="window.FleetApp.setLogLvl('${lv}')">${lv}</button>`).join('')}
              <input class="n-input" id="log-search-input" style="width:150px;" value="${esc(state.logQuery)}" placeholder="Search logs..."
                oninput="window.FleetApp.setLogQuery(this.value)" />
            </div>
          </div>

          <div style="display:flex;flex-wrap:wrap;gap:6px;">
            ${srcs.map(s => `<button class="f-pill mono" data-active="${state.logSrc === s}" onclick="window.FleetApp.setLogSrc('${esc(s)}')">${s === 'ALL' ? 'ALL' : esc(dBot(s))}</button>`).join('')}
          </div>

          <div id="logs-pause-banner" class="n-well" style="display:none;justify-content:space-between;align-items:center;padding:6px 10px;font-size:11.5px;border-color:rgba(237,193,120,0.45);"></div>

          <div id="logs-scroll-box" class="n-well mono" style="max-height:540px;overflow-y:auto;display:flex;flex-direction:column;gap:7px;font-size:11.5px;"></div>
        </section>
      </div>`;

    const box = document.getElementById('logs-scroll-box');
    if (box) {
      box.addEventListener('scroll', () => {
        if (box.scrollTop <= 16 && state._bufferedLogs && !state.logsPaused) {
          state.logsData = state._bufferedLogs;
          state._bufferedLogs = null;
          state.logsPendingCount = 0;
          patchLogsListOnly();
        }
        patchLogsPauseBanner();
      }, { passive: true });
    }
    state.logsShellMounted = true;
    patchLogsListOnly();
    patchLogsPauseBanner();
  }

  root.FleetApp = {
    setPage(p) {
      state.page = p;
      ['overview', 'chart', 'logs'].forEach(k => {
        const el = document.getElementById('pg-' + k);
        if (el) el.dataset.active = String(k === p);
      });
      if (p === 'overview') renderOverview(true);
      else if (p === 'chart') loadCandles();
      else if (p === 'logs') {
        state.logsShellMounted = false;
        renderLogsPage();
        loadLogs(false);
      }
    },
    togglePrivacy() {
      state.privacy = !state.privacy;
      localStorage.setItem('fleet_privacy_mode', state.privacy ? '1' : '0');
      syncPrivacyButton();
      renderHeader();
      renderSwitcher();
      if (state.page === 'overview') renderOverview(true);
      else if (state.page === 'chart') renderChartPage();
      else if (state.page === 'logs') {
        state.logsShellMounted = false;
        renderLogsPage();
      }
      showToast(state.privacy ? 'Privacy Mode ON — sensitive values redacted' : 'Privacy Mode OFF');
    },
    openBotAlerts(botId, level) {
      state.logSrc = botId;
      state.logLvl = level || 'ALL';
      state.logsPaused = false;
      this.setPage('logs');
    },
    selectBot(id) {
      state.activeBot = id;
      state.statsTab = id;
      state._resetFeedScroll = true;
      state._resetLadderScroll = true;
      if (id !== 'ALL') {
        state.chartBotId = id;
        state._tfManual = false;
      }
      fetchFleet(false).then(() => {
        if (state.page === 'overview') renderOverview(true);
        else if (state.page === 'chart') loadCandles();
      });
    },
    setStatsTab(tabId) {
      state.statsTab = tabId || 'ALL';
      patchChartStats();
    },
    setStatsAttribTab(tab) {
      state.statsAttribTab = tab || 'pairs';
      patchChartStats();
    },
    inspectStatsPair(botIdOrAll, pair) {
      if (botIdOrAll && botIdOrAll !== 'ALL') {
        this.selectChartAsset(botIdOrAll, pair, null);
        return;
      }
      const bots = state.fleet?.bots || [];
      const curBot = bots.find(b => b.id === state.chartBotId && b.online);
      const curHas = curBot && ((curBot.whitelist || []).includes(pair) || (state.fleet?.open_trades || []).some(t => t.bot_id === curBot.id && t.pair === pair));
      if (curHas) {
        this.selectChartPair(pair);
        return;
      }
      const matchTrade = [...(state.fleet?.open_trades || []), ...(state.fleet?.closed_trades || [])].find(t => t.pair === pair);
      const targetBot = (matchTrade && bots.find(b => b.id === matchTrade.bot_id && b.online))
        || bots.find(b => b.online && (b.whitelist || []).includes(pair))
        || curBot;
      if (targetBot) this.selectChartAsset(targetBot.id, pair, matchTrade?.uid || null);
      else this.selectChartPair(pair);
    },
    selectTrade(uid) {
      if (state.selectedUid !== uid) state._resetLadderScroll = true;
      state.selectedUid = uid;
      if (state.page === 'overview') renderOverview(true);
      else if (state.page === 'chart') patchChartInspector(true);
    },
    inspectOnChart(botId, pair) {
      state.chartBotId = botId;
      state.chartPair = pair;
      this.setPage('chart');
    },
    selectChartBot(botId) {
      state.chartBotId = botId;
      state._tfManual = false;
      const b = (state.fleet?.bots || []).find(x => x.id === botId);
      if (b && b.whitelist?.length && !b.whitelist.includes(state.chartPair)) state.chartPair = b.whitelist[0];
      loadCandles();
    },
    selectChartAsset(botId, pair, tradeUid) {
      state.chartBotId = botId;
      state.chartPair = pair;
      if (tradeUid) state.selectedUid = tradeUid;
      loadCandles(false);
    },
    selectChartPair(pair) { state.chartPair = pair; loadCandles(false); },
    showTip,
    hideTip,
    selectChartTf(tf) { state.chartTf = tf; state._tfManual = true; loadCandles(false); },
    selectChartLimit(n) { state.chartLimit = Number(n); loadCandles(false); },
    setPairSearch(v) { state.pairSearch = v; renderChartPage(); },
    toggleMarkers() { state.showScaleMarkers = !state.showScaleMarkers; renderChartPage(); },
    toggleOverlays() { state.showOverlays = !state.showOverlays; renderChartPage(); },
    toggleIndicators() { state.showIndicators = !state.showIndicators; renderChartPage(); },
    toggleEntryLines() { state.showEntryLines = !state.showEntryLines; renderChartPage(); },
    toggleStoplossLines() { state.showStoplossLines = !state.showStoplossLines; renderChartPage(); },
    toggleVolume() { state.showVolume = !state.showVolume; renderChartPage(); },
    toggleSeries(name) {
      if (state.hiddenSeries.has(name)) state.hiddenSeries.delete(name);
      else state.hiddenSeries.add(name);
      renderChartPage();
    },
    setTradeFilter(k) { state.tradeFilter = k; renderOverview(true); },
    setFeedFilter(k) { state.feedFilter = k; state._resetFeedScroll = true; renderOverview(true); },
    toggleTelemetryCompact() {
      state.telemetryCompact = !state.telemetryCompact;
      localStorage.setItem('fleet_telemetry_compact', state.telemetryCompact ? '1' : '0');
      renderOverview(true);
    },
    toggleSound() {
      state.soundEnabled = !state.soundEnabled;
      localStorage.setItem('fleet_sound_enabled', state.soundEnabled ? '1' : '0');
      syncSoundButton();
      if (state.soundEnabled) {
        playTradeCue('ENTRY', null, true);
        showToast('Trade audio alerts ON');
      } else {
        showToast('Trade audio alerts muted');
      }
    },
    testTradeNotif() {
      const sample = (state.fleet?.trade_feed && state.fleet.trade_feed[0]) || {
        event_id: 'preview',
        uid: state.selectedUid || '',
        trade_id: 11,
        bot_id: state.fleet?.bots?.[0]?.id || 'bot-1',
        bot_name: state.fleet?.bots?.[0]?.name || 'Bot',
        pair: 'BTC/USDC:USDC',
        symbol: 'BTC',
        side: 'SHORT',
        is_short: true,
        leverage: 3,
        kind: 'SCALE_OUT',
        action: 'BUY',
        ts: Math.floor(Date.now() / 1000),
        ts_label: 'Now',
        price: 61310.0,
        stake_delta: -45,
        pnl_abs: 34.80,
        profit_pct: null,
        tag: 'partial_take_profit',
      };
      pushTradeNotif(sample, { playAudio: true, durationMs: 9000, isPreview: true });
    },
    dismissNotif,
    pauseNotif,
    resumeNotif,
    clickNotif(nid, uid) {
      dismissNotif(nid);
      if (uid) {
        state.selectedUid = uid;
        if (state.page !== 'overview' && state.page !== 'chart') {
          this.setPage('overview');
        } else if (state.page === 'overview') {
          renderOverview(true);
        } else {
          patchChartInspector(true);
        }
      }
    },
    setTradeSearch(v) {
      state.tradeSearch = v;
      const ae = document.activeElement;
      const selStart = (ae && ae.id === 'blotter-search-input') ? ae.selectionStart : null;
      const selEnd = (ae && ae.id === 'blotter-search-input') ? ae.selectionEnd : null;
      renderOverview(true);
      if (selStart !== null) {
        const inp = document.getElementById('blotter-search-input');
        if (inp) {
          inp.focus({ preventScroll: true });
          try { inp.setSelectionRange(selStart, selEnd); } catch (_e) {}
        }
      }
    },
    toggleExposureFilter(sym) {
      const s = String(sym || '').trim();
      state.tradeSearch = state.tradeSearch.trim().toUpperCase() === s.toUpperCase() ? '' : s;
      if (state.tradeSearch) state.tradeFilter = 'open';
      renderOverview(true);
    },
    setProfitPeriod(p) { state.profitPeriod = p; renderOverview(true); },
    setProfitMode(m) { state.profitMode = m; renderOverview(true); },
    setWalletMode(m) {
      state.walletMode = m === 'pct' ? 'pct' : 'abs';
      localStorage.setItem('fleet_wallet_mode', state.walletMode);
      renderOverview(true);
    },
    toggleWalletBot(id) {
      if (state.hiddenWalletBots.has(id)) state.hiddenWalletBots.delete(id);
      else state.hiddenWalletBots.add(id);
      renderOverview(true);
    },
    resetWalletBots() {
      state.hiddenWalletBots.clear();
      renderOverview(true);
    },
    setHistBins(n) { state.histBins = n; fetchFleet(false); },
    setLogSrc(s) { state.logSrc = s; state.logsShellMounted = false; renderLogsPage(); },
    setLogLvl(l) { state.logLvl = l; state.logsShellMounted = false; renderLogsPage(); },
    setLogQuery(q) { state.logQuery = q; patchLogsListOnly(); },
    toggleLogsPause() {
      state.logsPaused = !state.logsPaused;
      if (!state.logsPaused && state._bufferedLogs) {
        state.logsData = state._bufferedLogs;
        state._bufferedLogs = null;
        state.logsPendingCount = 0;
        patchLogsListOnly();
      }
      patchLogsPauseBanner();
    },
    resumeLogsToTop() {
      state.logsPaused = false;
      if (state._bufferedLogs) {
        state.logsData = state._bufferedLogs;
        state._bufferedLogs = null;
      }
      state.logsPendingCount = 0;
      const box = document.getElementById('logs-scroll-box');
      if (box) box.scrollTop = 0;
      patchLogsListOnly();
      patchLogsPauseBanner();
    },
    botAction: runBotAction,
    openForceExitModal,
    openForceEnterModal,
    openLockPairModal,
    openTradeActionMenu,
    openPairActionMenu,
    closeModal,
    closeActionMenu,
    toggleSkipConfirm() {
      setSkipConfirm(!state.skipConfirm);
      showToast(state.skipConfirm ? 'Action confirmations skipped' : 'Action confirmations re-enabled');
    },
    _confirmModal() {
      if (state._activeModal && typeof state._activeModal.onConfirm === 'function') {
        state._activeModal.onConfirm();
      }
    },
    _syncSkipFromChk(v) {
      setSkipConfirm(Boolean(v));
      const m = state._activeModal;
      if (m && m.feRender) m.feRender();
      else if (m && m.fenRender) m.fenRender();
      else if (m && m.lkRender) m.lkRender();
    },
    _feSet(k, v) {
      const m = state._activeModal;
      if (!m || !m.feState) return;
      m.feState[k] = v;
      if (k === 'pct' && m.feTrade) {
        m.feState.amount = v >= 100 ? m.feTrade.amount : Number((m.feTrade.amount * (v / 100)).toPrecision(6));
      }
      if (m.feRender) m.feRender();
    },
    _feAmt(val) {
      const m = state._activeModal;
      if (!m || !m.feState) return;
      m.feState.amount = val;
      const num = parseFloat(val);
      if (m.feTrade && m.feTrade.amount > 0 && Number.isFinite(num) && num > 0) {
        m.feState.pct = num >= m.feTrade.amount * 0.999 ? 100 : Math.max(1, Math.min(99, Math.round((num / m.feTrade.amount) * 100)));
      }
    },
    _feSubmit() {
      const m = state._activeModal;
      if (m && typeof m.feSubmit === 'function') m.feSubmit();
    },
    _fenSet(k, v) {
      const m = state._activeModal;
      if (!m || !m.fenState) return;
      m.fenState[k] = v;
      if (m.fenRender) m.fenRender();
    },
    _fenField(k, v) {
      const m = state._activeModal;
      if (m && m.fenState) m.fenState[k] = v;
    },
    _fenSubmit() {
      const m = state._activeModal;
      if (m && typeof m.fenSubmit === 'function') m.fenSubmit();
    },
    _lkSet(k, v) {
      const m = state._activeModal;
      if (!m || !m.lkState) return;
      m.lkState[k] = v;
      if (m.lkRender) m.lkRender();
    },
    _lkField(k, v) {
      const m = state._activeModal;
      if (m && m.lkState) m.lkState[k] = v;
    },
    _lkSubmit() {
      const m = state._activeModal;
      if (m && typeof m.lkSubmit === 'function') m.lkSubmit();
    },
    async logout() {
      try {
        await fetch('/api/auth/logout', { method: 'POST' });
      } catch (_e) {}
      window.location.href = '/login';
    },
    refreshNow() {
      state.summaryEtag = null;
      fetchFleet(true).then(() => {
        scheduleNextPoll();
        if (state.page === 'chart') loadCandles(true);
        else if (state.page === 'logs') loadLogs(false);
        showToast('Fleet telemetry synced');
      });
    },
  };

  // Global keyboard shortcuts: Escape closes modal/menu; Shift+P toggles Privacy Mode
  document.addEventListener('keydown', e => {
    if (e.key === 'Escape') {
      if (state._activeModal) { closeModal(); return; }
      if (state._actionMenu) { closeActionMenu(); return; }
    }
    if (e.shiftKey && e.key.toLowerCase() === 'p' && !['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement?.tagName)) {
      e.preventDefault();
      root.FleetApp.togglePrivacy();
    }
  });

  // Dismiss floating action menu on outside click/scroll and modal on backdrop click
  document.addEventListener('click', () => {
    if (state._actionMenu) closeActionMenu();
  });
  window.addEventListener('scroll', () => {
    if (state._actionMenu) closeActionMenu();
  }, { passive: true });
  const _modalRoot = document.getElementById('fleet-modal-root');
  if (_modalRoot) {
    _modalRoot.addEventListener('click', (ev) => {
      if (ev.target === _modalRoot) closeModal();
    });
  }

  // Unlock Web Audio Context on first user interaction so live trade alerts chime reliably
  const unlockAudioOnce = () => {
    ensureAudioCtx();
    window.removeEventListener('pointerdown', unlockAudioOnce);
    window.removeEventListener('keydown', unlockAudioOnce);
  };
  window.addEventListener('pointerdown', unlockAudioOnce, { passive: true });
  window.addEventListener('keydown', unlockAudioOnce, { passive: true });

  // Lightweight smoothed FPS sampler + 1Hz footer sync ticker (resets cleanly across tab visibility changes)
  let _fpsFrames = 0;
  let _fpsLast = performance.now();
  function _fpsLoop(now) {
    if (document.visibilityState === 'visible') {
      _fpsFrames += 1;
      const elapsed = now - _fpsLast;
      if (elapsed >= 1000) {
        state.perf.fps = Math.min(240, (_fpsFrames * 1000) / elapsed);
        _fpsFrames = 0;
        _fpsLast = now;
        renderPerfFooter();
      }
    } else {
      _fpsFrames = 0;
      _fpsLast = now;
    }
    requestAnimationFrame(_fpsLoop);
  }
  requestAnimationFrame(_fpsLoop);

  /* ==================== BACKGROUND-RESILIENT POLL SCHEDULER ====================
     Uses an inline Blob Web Worker timer (far less aggressively throttled than
     main-thread setInterval in background/minimized windows) + strict adherence
     to configured poll_interval_seconds + exponential backoff on errors +
     BroadcastChannel cross-tab deduplication.
  */
  function createPollWorker() {
    if (typeof Worker !== 'function' || typeof Blob !== 'function' || !URL || typeof URL.createObjectURL !== 'function') {
      return null;
    }
    try {
      const src = `
        let t = null;
        self.onmessage = (e) => {
          const d = e.data || {};
          if (d.cmd === 'schedule') {
            if (t) clearTimeout(t);
            t = setTimeout(() => { t = null; self.postMessage('tick'); }, Math.max(500, d.delayMs || 5000));
          } else if (d.cmd === 'cancel') {
            if (t) { clearTimeout(t); t = null; }
          }
        };`;
      const blob = new Blob([src], { type: 'application/javascript' });
      const blobUrl = URL.createObjectURL(blob);
      const w = new Worker(blobUrl);
      w._blobUrl = blobUrl;
      w.onmessage = () => onPollTick();
      w.onerror = () => {
        try { w.terminate(); } catch (_e) {}
        state.pollWorker = null;
        scheduleNextPoll();
      };
      return w;
    } catch (_err) {
      return null;
    }
  }

  function computeNextDelayMs() {
    const base = Math.max(2000, state.pollIntervalMs || 5000);
    if (state.consecutiveErrors > 0) {
      const mult = Math.pow(2, Math.min(state.consecutiveErrors, 4));
      return Math.min(60000, Math.round(base * mult));
    }
    return base;
  }

  function scheduleNextPoll(overrideMs = null) {
    const delayMs = Math.max(1000, overrideMs !== null ? overrideMs : computeNextDelayMs());
    state.nextPollAt = Date.now() + delayMs;
    if (state.pollTimer) {
      clearTimeout(state.pollTimer);
      state.pollTimer = null;
    }
    if (state.pollWorker) {
      try {
        state.pollWorker.postMessage({ cmd: 'schedule', delayMs });
        return;
      } catch (_e) {
        state.pollWorker = null;
      }
    }
    state.pollTimer = setTimeout(() => {
      state.pollTimer = null;
      onPollTick();
    }, delayMs);
  }

  async function onPollTick() {
    // Respect configured refresh time: if a sibling tab just synced fresh data, defer without hitting server
    const sinceSync = state.perf.lastSyncAt ? (Date.now() - state.perf.lastSyncAt) : Infinity;
    const minGap = Math.max(1500, state.pollIntervalMs * 0.8);
    if (sinceSync < minGap && state.consecutiveErrors === 0) {
      scheduleNextPoll(Math.max(1000, state.pollIntervalMs - sinceSync));
      return;
    }
    await fetchFleet(false);
    // Only poll unified logs when actively viewing the Logs page and visible
    if (state.page === 'logs' && document.visibilityState === 'visible') {
      loadLogs(true);
    }
    scheduleNextPoll();
  }

  // Cross-tab BroadcastChannel listener: share fresh snapshots across tabs to avoid duplicate API load
  if (fleetBC) {
    fleetBC.onmessage = (ev) => {
      const msg = ev && ev.data;
      if (!msg || msg.tabId === TAB_ID || !msg.data) return;
      if (msg.scope !== state.activeBot || msg.histBins !== state.histBins) return;
      if (msg.ts && state.perf.lastSyncAt && msg.ts <= state.perf.lastSyncAt) return;
      state.perf.lastSyncAt = msg.ts || Date.now();
      applyFleetData(msg.data, {
        fromBroadcast: true,
        etag: msg.etag || null,
        etagKey: `${msg.scope}|${msg.histBins}`,
      });
      scheduleNextPoll(state.pollIntervalMs);
    };
  }

  // Instant visual flush + staleness-gated resync when returning to an inactive window
  function handleWake() {
    _fpsFrames = 0;
    _fpsLast = performance.now();
    if (state._dirtyWhileHidden && state.fleet) {
      state._dirtyWhileHidden = false;
      paintActivePage(true);
    } else {
      renderPerfFooter();
    }
    const elapsed = state.perf.lastSyncAt ? (Date.now() - state.perf.lastSyncAt) : Infinity;
    if (elapsed >= state.pollIntervalMs * 0.92 && !state._fleetInFlight) {
      fetchFleet(false).then(() => scheduleNextPoll());
    }
  }

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') handleWake();
  });
  window.addEventListener('focus', () => {
    if (document.visibilityState === 'visible') handleWake();
  });
  window.addEventListener('online', () => {
    state.consecutiveErrors = 0;
    fetchFleet(false).then(() => scheduleNextPoll());
  });
  window.addEventListener('beforeunload', () => {
    if (state.pollWorker) {
      try {
        state.pollWorker.terminate();
        if (state.pollWorker._blobUrl) URL.revokeObjectURL(state.pollWorker._blobUrl);
      } catch (_e) {}
    }
    if (fleetBC) {
      try { fleetBC.close(); } catch (_e) {}
    }
  });

  state.pollWorker = createPollWorker();
  syncPrivacyButton();
  syncSoundButton();
  syncSkipConfirmButton();
  renderPerfFooter();
  fetchFleet(false).finally(() => scheduleNextPoll());
})(window);
