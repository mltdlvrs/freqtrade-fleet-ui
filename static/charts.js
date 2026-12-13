'use strict';

/* Charts & Sparklines for Freqtrade Fleet UI:
   - Lightweight SVG sparklines, cumulative curve, multi-bot wallet overlay
   - Polished TradingView Lightweight Charts v5.0.8 candlestick + clean volume +
     Avg Entry / Liq price lines + multi-scale stacked indicator panes with
     interactive legend chips and zero colliding axis labels.
*/
(function (root) {
  const IND_COLORS = ['#35e6c0', '#66c7e8', '#edc178', '#e86f7c', '#9c8cf5', '#7dd3fc'];
  const _svgCache = new Map();
  function _memoSvg(key, buildFn) {
    const hit = _svgCache.get(key);
    if (hit !== undefined) return hit;
    const html = buildFn();
    if (_svgCache.size >= 96) {
      const oldest = _svgCache.keys().next().value;
      _svgCache.delete(oldest);
    }
    _svgCache.set(key, html);
    return html;
  }

  function fmtVal(v) {
    const n = Number(v);
    if (!Number.isFinite(n)) return '—';
    const a = Math.abs(n);
    if (a >= 1000) return n.toFixed(1);
    if (a >= 10) return n.toFixed(2);
    if (a >= 0.1) return n.toFixed(3);
    return n.toFixed(4);
  }

  function sliceRecentWindow(points, windowDays = 21, minPoints = 12) {
    if (!points || points.length <= 2) return points || [];
    const last = points[points.length - 1];
    const lastT = Number(last?.t || 0);
    if (lastT > 0) {
      const cutoff = lastT - windowDays * 86400;
      const recent = points.filter(p => Number(p?.t || 0) >= cutoff);
      if (recent.length >= 3) {
        // Prepend the boundary anchor just before cutoff for smooth entry into the window
        const firstIdx = points.indexOf(recent[0]);
        return firstIdx > 0 ? [points[firstIdx - 1], ...recent] : recent;
      }
    }
    return points.slice(-Math.max(minPoints, 4));
  }

  function miniSparkSVG(points, color, w = 84, h = 26) {
    const windowed = sliceRecentWindow(points, 21, 14);
    if (!windowed || windowed.length < 2) return '<span class="t-dim mono">—</span>';
    const lastP = windowed[windowed.length - 1];
    const firstP = windowed[0];
    const mKey = `sp|${color}|${w}x${h}|${windowed.length}|${firstP?.t || 0}:${firstP?.v ?? firstP}|${lastP?.t || 0}:${lastP?.v ?? lastP}`;
    return _memoSvg(mKey, () => {
      const vals = windowed.map(p => Number(p.v ?? p));
      const times = windowed.map(p => Number(p.t || 0));
      const rawMin = Math.min(...vals), rawMax = Math.max(...vals);
      const rawSpan = rawMax - rawMin;
      // Dynamic Y padding anchored strictly to recent window min/max so curves never flatten out!
      const pad = rawSpan > 1e-6 ? rawSpan * 0.14 : Math.max(Math.abs(rawMax) * 0.005, 1);
      const yMin = rawMin - pad;
      const yMax = rawMax + pad;
      const ySpan = (yMax - yMin) || 1;

      const tMin = Math.min(...times), tMax = Math.max(...times);
      const hasTime = tMax > tMin && tMin > 0;

      const coords = vals.map((v, i) => {
        const idxFrac = i / (vals.length - 1);
        // Blend 55% index progression + 45% real time so recent weeks stay prominent without empty gaps crushing points
        const tFrac = hasTime ? ((times[i] - tMin) / (tMax - tMin)) : idxFrac;
        const xFrac = 0.55 * idxFrac + 0.45 * tFrac;
        const x = xFrac * (w - 6) + 3;
        const y = h - 3 - ((v - yMin) / ySpan) * (h - 6);
        return [x, y];
      });
      const pts = coords.map(([x, y]) => `${x.toFixed(1)},${y.toFixed(1)}`).join(' ');
      const [lx, ly] = coords[coords.length - 1];
      const [fx] = coords[0];
      return `
        <svg viewBox="0 0 ${w} ${h}" style="width:100%;height:26px;display:block;overflow:visible;">
          <polygon points="${fx.toFixed(1)},${h - 1} ${pts} ${lx.toFixed(1)},${h - 1}" fill="${color}" fill-opacity="0.14" />
          <polyline points="${pts}" fill="none" stroke="${color}" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" />
          <circle cx="${lx.toFixed(1)}" cy="${ly.toFixed(1)}" r="2.3" fill="${color}" />
        </svg>`;
    });
  }

  function areaCurveSVG(points, color, opts = {}, w = 440, h = 152) {
    const redact = Boolean(opts && opts.privacy);
    const windowed = sliceRecentWindow(points, 28, 18);
    if (!windowed || windowed.length < 2) {
      return '<div class="t-dim mono" style="padding:46px 0;text-align:center;">Waiting for trade history</div>';
    }
    const firstP = windowed[0];
    const lastP = windowed[windowed.length - 1];
    const mKey = `ac|${color}|${redact ? 1 : 0}|${w}x${h}|${windowed.length}|${firstP?.t || 0}:${firstP?.pnl ?? firstP?.v ?? 0}|${lastP?.t || 0}:${lastP?.pnl ?? lastP?.v ?? 0}`;
    return _memoSvg(mKey, () => {
      const vals = windowed.map(p => Number(p.pnl ?? p.v ?? 0));
      const rawMin = Math.min(...vals), rawMax = Math.max(...vals);
      const rawSpan = rawMax - rawMin;
      const pad = rawSpan > 1e-6 ? rawSpan * 0.14 : Math.max(Math.abs(rawMax) * 0.02, 1);
      const yMin = rawMin - pad, yMax = rawMax + pad;
      const ySpan = (yMax - yMin) || 1;
      const padL = 8, padR = 10, padT = 16, padB = 18;
      const plotW = w - padL - padR;
      const plotH = h - padT - padB;
      const yOf = v => (padT + ((yMax - v) / ySpan) * plotH);
      const coords = vals.map((v, i) => [(padL + (i / (vals.length - 1)) * plotW), yOf(v)]);
      const pts = coords.map(([x, y]) => `${x.toFixed(1)},${y.toFixed(1)}`).join(' ');
      const [fx] = coords[0];
      const [lx, ly] = coords[coords.length - 1];
      const peakY = yOf(rawMax);
      const midVal = (rawMax + rawMin) / 2;
      const midY = yOf(midVal);
      const zeroY = (yMin <= 0 && yMax >= 0) ? yOf(0) : null;
      const baseFillY = h - padB;
      const gradId = `fleetAreaGrad_${color.replace(/[^a-zA-Z0-9]/g, '')}_${vals.length}`;
      const fmtCap = v => {
        if (redact) return '$••';
        const s = v > 0 ? '+' : (v < 0 ? '-' : '');
        return `${s}$${Math.abs(v).toFixed(0)}`;
      };
      const startLbl = windowed[0]?.d ? String(windowed[0].d).split(' ').slice(0, 2).join(' ') : '';
      const endLbl = windowed[windowed.length - 1]?.d ? String(windowed[windowed.length - 1].d) : 'Now';
      return `
        <svg viewBox="0 0 ${w} ${h}" style="width:100%;height:${h}px;display:block;overflow:visible;">
          <defs>
            <linearGradient id="${gradId}" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stop-color="${color}" stop-opacity="0.32" />
              <stop offset="72%" stop-color="${color}" stop-opacity="0.07" />
              <stop offset="100%" stop-color="${color}" stop-opacity="0.00" />
            </linearGradient>
          </defs>
          <line x1="${padL}" y1="${midY.toFixed(1)}" x2="${w - padR}" y2="${midY.toFixed(1)}" stroke="rgba(138,170,189,0.10)" stroke-dasharray="3 4" />
          ${zeroY !== null ? `<line x1="${padL}" y1="${zeroY.toFixed(1)}" x2="${w - padR}" y2="${zeroY.toFixed(1)}" stroke="rgba(173,206,222,0.24)" stroke-dasharray="3 3" />` : ''}
          <line x1="${padL}" y1="${peakY.toFixed(1)}" x2="${w - padR}" y2="${peakY.toFixed(1)}" stroke="${color}" stroke-opacity="0.22" stroke-dasharray="2 4" />
          <text x="${padL}" y="${Math.max(10, peakY - 4).toFixed(1)}" fill="#9eb7c7" font-size="9.5" font-family="ui-monospace,monospace">PEAK ${fmtCap(rawMax)}</text>
          <text x="${w - padR}" y="${(baseFillY - 3).toFixed(1)}" text-anchor="end" fill="#7c9bad" font-size="9.5" font-family="ui-monospace,monospace">MIN ${fmtCap(rawMin)}</text>
          <polygon points="${fx.toFixed(1)},${baseFillY.toFixed(1)} ${pts} ${lx.toFixed(1)},${baseFillY.toFixed(1)}" fill="url(#${gradId})" />
          <polyline points="${pts}" fill="none" stroke="${color}" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" />
          <circle cx="${lx.toFixed(1)}" cy="${ly.toFixed(1)}" r="6.5" fill="${color}" fill-opacity="0.20" />
          <circle cx="${lx.toFixed(1)}" cy="${ly.toFixed(1)}" r="3.2" fill="${color}" />
          ${startLbl ? `<text x="${padL}" y="${h - 3}" fill="#7c9bad" font-size="9.5" font-family="ui-monospace,monospace">${startLbl}</text>` : ''}
          <text x="${w - padR}" y="${h - 3}" text-anchor="end" fill="#7c9bad" font-size="9.5" font-family="ui-monospace,monospace">${endLbl}</text>
        </svg>`;
    });
  }

  function multiWalletSVG(walletHistory, opts = {}, w = 640, h = 158) {
    const redact = Boolean(opts && opts.privacy);
    const mode = (opts && opts.mode === 'pct') ? 'pct' : 'abs';
    const hidden = (opts && opts.hiddenIds) ? opts.hiddenIds : new Set();

    const valid = (walletHistory || []).filter(
      item => !hidden.has(item.id) && item.series && item.series.length >= 2
    );
    if (!valid.length) {
      return '<div class="t-dim mono" style="padding:48px 0;text-align:center;">No visible wallet history in scope</div>';
    }
    const mKey = `mw|${mode}|${redact ? 1 : 0}|${w}x${h}|` + valid.map(item => {
      const s = item.series;
      const f = s[0], l = s[s.length - 1];
      return `${item.id}:${item.color}:${s.length}:${f?.t || 0}:${f?.v || 0}:${l?.t || 0}:${l?.v || 0}`;
    }).join(',');
    return _memoSvg(mKey, () => {
    // Transform series into either Abs $ or Rel % (normalized to 0.0% at each bot's first point)
    const seriesList = valid.map(item => {
      const raw = item.series;
      const baseV = Number(raw.find(p => Number(p.v) > 0)?.v || raw[0]?.v || 0);
      const pts = raw.map((p, idx) => {
        const vRaw = Number(p.v || 0);
        const val = mode === 'pct'
          ? (baseV > 0 ? ((vRaw / baseV) - 1) * 100 : 0)
          : vRaw;
        return { t: Number(p.t || 0), idx, val, raw: vRaw };
      });
      return { ...item, pts, lastVal: pts[pts.length - 1]?.val ?? 0 };
    });

    const allVals = seriesList.flatMap(s => s.pts.map(p => p.val));
    if (mode === 'pct') allVals.push(0);
    const rawMin = Math.min(...allVals);
    const rawMax = Math.max(...allVals);
    const rawSpan = rawMax - rawMin;
    const pad = rawSpan > 1e-6
      ? rawSpan * 0.14
      : (mode === 'pct' ? 2.0 : Math.max(Math.abs(rawMax) * 0.04, 10));
    const wMin = rawMin - pad;
    const wMax = rawMax + pad;
    const span = (wMax - wMin) || 1;

    const allTimes = seriesList.flatMap(s => s.pts.map(p => p.t)).filter(t => t > 0);
    const tMin = allTimes.length ? Math.min(...allTimes) : 0;
    const tMax = allTimes.length ? Math.max(...allTimes) : 0;
    const hasTime = tMax > tMin && tMin > 0;

    const padL = 54, padR = 62, padT = 14, padB = 22;
    const plotW = w - padL - padR;
    const plotH = h - padT - padB;
    const yOf = v => padT + ((wMax - v) / span) * plotH;

    const fmtAxis = v => {
      if (mode === 'pct') {
        const s = v > 0.04 ? '+' : '';
        return `${s}${Math.abs(v) >= 100 ? v.toFixed(0) : v.toFixed(1)}%`;
      }
      if (redact) return '$•••';
      return `$${Math.round(v).toLocaleString('en-US')}`;
    };
    const fmtEnd = v => {
      if (mode === 'pct') {
        const s = v >= 0 ? '+' : '';
        return `${s}${v.toFixed(1)}%`;
      }
      if (redact) return '$••';
      return `$${Math.round(v).toLocaleString('en-US')}`;
    };

    const gridVals = [wMax, wMin + span * 0.67, wMin + span * 0.33, wMin];
    const grid = gridVals.map(v => {
      const y = yOf(v);
      return `<line x1="${padL}" y1="${y.toFixed(1)}" x2="${w - padR}" y2="${y.toFixed(1)}" stroke="rgba(124,155,173,0.13)" stroke-dasharray="3 4" />
              <text x="${padL - 7}" y="${(y + 3.5).toFixed(1)}" text-anchor="end" fill="#7c9bad" font-size="10" font-family="ui-monospace,monospace">${fmtAxis(v)}</text>`;
    }).join('');

    // Crisp 0% reference baseline in Rel % mode
    const zeroLine = (mode === 'pct' && wMin <= 0 && wMax >= 0)
      ? `<line x1="${padL}" y1="${yOf(0).toFixed(1)}" x2="${w - padR}" y2="${yOf(0).toFixed(1)}" stroke="rgba(228,241,245,0.28)" stroke-width="1" stroke-dasharray="4 3" />`
      : '';

    // Date ticks along bottom
    let dateTicks = '';
    if (hasTime) {
      const fmtD = ts => {
        const d = new Date(ts * 1000);
        return d.toLocaleDateString('en-US', { month: 'short', day: '2-digit' });
      };
      const tMarks = [
        [padL, tMin, 'start'],
        [padL + plotW * 0.5, Math.round((tMin + tMax) / 2), 'middle'],
        [w - padR, tMax, 'end'],
      ];
      dateTicks = tMarks.map(([x, ts, anc]) =>
        `<text x="${x.toFixed(1)}" y="${h - 4}" text-anchor="${anc}" fill="#7c9bad" font-size="9.5" font-family="ui-monospace,monospace">${fmtD(ts)}</text>`
      ).join('');
    }

    // De-collide right-side endpoint labels
    const endpoints = [];
    const defs = [];
    const layers = seriesList.map((item, sIdx) => {
      const col = item.color || IND_COLORS[sIdx % IND_COLORS.length];
      const gradId = `wlGrad_${mode}_${sIdx}_${item.pts.length}`;
      defs.push(
        `<linearGradient id="${gradId}" x1="0" y1="0" x2="0" y2="1">
           <stop offset="0%" stop-color="${col}" stop-opacity="0.18" />
           <stop offset="100%" stop-color="${col}" stop-opacity="0.00" />
         </linearGradient>`
      );
      const coords = item.pts.map((p, i) => {
        const frac = hasTime && p.t > 0
          ? (p.t - tMin) / (tMax - tMin)
          : (i / (item.pts.length - 1));
        const x = padL + frac * plotW;
        const y = yOf(p.val);
        return [x, y];
      });
      const ptsStr = coords.map(([x, y]) => `${x.toFixed(1)},${y.toFixed(1)}`).join(' ');
      const [fx] = coords[0];
      const [lx, ly] = coords[coords.length - 1];
      const baseFillY = (mode === 'pct' && wMin <= 0 && wMax >= 0) ? yOf(0) : (h - padB);
      endpoints.push({ y: ly, col, label: fmtEnd(item.lastVal) });
      return `
        <polygon points="${fx.toFixed(1)},${baseFillY.toFixed(1)} ${ptsStr} ${lx.toFixed(1)},${baseFillY.toFixed(1)}" fill="url(#${gradId})" />
        <polyline points="${ptsStr}" fill="none" stroke="${col}" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" />
        <circle cx="${lx.toFixed(1)}" cy="${ly.toFixed(1)}" r="5" fill="${col}" fill-opacity="0.20" />
        <circle cx="${lx.toFixed(1)}" cy="${ly.toFixed(1)}" r="2.7" fill="${col}" />`;
    }).join('');

    // Separate overlapping endpoint text labels vertically by at least 12px
    endpoints.sort((a, b) => a.y - b.y);
    for (let i = 1; i < endpoints.length; i++) {
      if (endpoints[i].y - endpoints[i - 1].y < 12) {
        endpoints[i].y = Math.min(h - padB, endpoints[i - 1].y + 12);
      }
    }
    const endTags = endpoints.map(ep =>
      `<text x="${(w - padR + 6).toFixed(1)}" y="${(ep.y + 3.5).toFixed(1)}" fill="${ep.col}" font-size="10" font-weight="600" font-family="ui-monospace,monospace">${ep.label}</text>`
    ).join('');

    return `<svg viewBox="0 0 ${w} ${h}" style="width:100%;height:158px;display:block;overflow:visible;"><defs>${defs.join('')}</defs>${grid}${zeroLine}${dateTicks}${layers}${endTags}</svg>`;
    });
  }

  class FleetChartDesk {
    constructor() {
      this.charts = [];
      this._syncing = false;
    }

    destroy() {
      this.charts.forEach(ch => {
        try { ch.remove(); } catch (_) {}
      });
      this.charts = [];
    }

    _baseOpts(height, showTimeAxis) {
      return {
        height,
        autoSize: true,
        layout: {
          background: { type: 'solid', color: 'transparent' },
          textColor: '#9eb7c7',
          fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
          fontSize: 11,
          attributionLogo: false,
        },
        grid: {
          vertLines: { color: 'rgba(43, 84, 100, 0.14)' },
          horzLines: { color: 'rgba(43, 84, 100, 0.14)' },
        },
        crosshair: {
          mode: 0,
          vertLine: { color: 'rgba(53, 230, 192, 0.35)', width: 1, style: 2, labelBackgroundColor: '#123442' },
          horzLine: { color: 'rgba(53, 230, 192, 0.28)', width: 1, style: 2, labelBackgroundColor: '#123442' },
        },
        rightPriceScale: {
          borderColor: 'rgba(43, 84, 100, 0.38)',
          minimumWidth: 68,
        },
        timeScale: {
          borderColor: 'rgba(43, 84, 100, 0.38)',
          timeVisible: true,
          secondsVisible: false,
          visible: showTimeAxis,
        },
      };
    }

    render(priceEl, panesHostEl, payload, opts) {
      this.destroy();
      const LC = root.LightweightCharts;
      if (!LC || !priceEl || !payload || !payload.candles || !payload.candles.length) {
        if (priceEl) {
          priceEl.innerHTML = '<div class="t-dim mono" style="padding:140px 12px;text-align:center;">No candle data available for this pair / timeframe.</div>';
        }
        if (panesHostEl) panesHostEl.innerHTML = '';
        return;
      }

      priceEl.innerHTML = '';
      if (panesHostEl) panesHostEl.innerHTML = '';

      const panes = (opts.showIndicators && payload.panes) ? payload.panes : [];
      const activePanes = panes.filter(p => p.series && p.series.length > 0);
      const hiddenSeries = opts.hiddenSeries || new Set();

      // 1. Price Candlestick Chart
      const priceChart = LC.createChart(priceEl, this._baseOpts(390, activePanes.length === 0));
      this.charts.push(priceChart);

      const candleSeries = priceChart.addSeries(LC.CandlestickSeries, {
        upColor: '#35e6c0',
        downColor: '#e86f7c',
        borderUpColor: '#35e6c0',
        borderDownColor: '#e86f7c',
        wickUpColor: '#35e6c0',
        wickDownColor: '#e86f7c',
      });
      candleSeries.setData(payload.candles);
      priceChart.priceScale('right').applyOptions({ scaleMargins: { top: 0.08, bottom: 0.18 } });

      // Clean volume histogram — no intrusive Y-axis badge
      if (opts.showVolume !== false && payload.volume && payload.volume.length) {
        const volSeries = priceChart.addSeries(LC.HistogramSeries, {
          priceFormat: { type: 'volume' },
          priceScaleId: '',
          lastValueVisible: false,
          priceLineVisible: false,
        });
        volSeries.priceScale().applyOptions({ scaleMargins: { top: 0.85, bottom: 0 } });
        volSeries.setData(payload.volume.map(v => ({
          time: v.time,
          value: v.value,
          color: v.up ? 'rgba(53, 230, 192, 0.22)' : 'rgba(232, 111, 124, 0.22)',
        })));
      }

      // Overlay indicators (independent toggle; scatter dots vs gap-segmented lines — ZERO diagonal chords!)
      const overlaySeriesMap = new Map();
      const splitContiguousRuns = (pts) => {
        const runs = [];
        let cur = [];
        for (const p of (pts || [])) {
          if (p && p.value !== undefined && p.value !== null && Number.isFinite(Number(p.value))) {
            cur.push({ time: p.time, value: Number(p.value) });
          } else if (cur.length) {
            runs.push(cur);
            cur = [];
          }
        }
        if (cur.length) runs.push(cur);
        return runs;
      };

      if (opts.showOverlays !== false && payload.overlay_indicators) {
        payload.overlay_indicators.forEach((ind, idx) => {
          const isHidden = hiddenSeries.has(ind.name);
          if (isHidden) return;
          const color = ind.color || IND_COLORS[(idx + 2) % IND_COLORS.length];
          const runs = splitContiguousRuns(ind.points);
          if (!runs.length) return;

          const allPts = runs.flat();
          const isScatter = ind.plot_type === 'scatter' || runs.length > 24;

          if (isScatter) {
            const s = priceChart.addSeries(LC.LineSeries, {
              color,
              lineVisible: false,
              pointMarkersVisible: true,
              pointMarkersRadius: 4.5,
              priceLineVisible: false,
              lastValueVisible: false,
              crosshairMarkerVisible: true,
              crosshairMarkerRadius: 5,
            });
            s.setData(allPts);
            overlaySeriesMap.set(ind.name, s);
          } else {
            runs.forEach((seg, segIdx) => {
              const isSingle = seg.length === 1;
              const s = priceChart.addSeries(LC.LineSeries, {
                color,
                lineVisible: !isSingle,
                lineWidth: 1.8,
                pointMarkersVisible: isSingle,
                pointMarkersRadius: isSingle ? 3.5 : undefined,
                priceLineVisible: false,
                lastValueVisible: false,
                crosshairMarkerVisible: true,
                crosshairMarkerRadius: 3.5,
              });
              s.setData(seg);
              if (segIdx === 0) overlaySeriesMap.set(ind.name, s);
            });
          }
        });
      }

      // Open trade horizontal price lines (Avg Entry, Stoploss, Liq — independently toggleable!)
      if (payload.price_lines && payload.price_lines.length) {
        payload.price_lines.forEach(pl => {
          if (pl.kind === 'entry' && opts.showEntryLines === false) return;
          if (pl.kind === 'stoploss' && opts.showStoplossLines === false) return;
          if (pl.kind === 'liq' && !opts.showLiqLines) return;
          const isSl = pl.kind === 'stoploss';
          const isLiq = pl.kind === 'liq';
          candleSeries.createPriceLine({
            price: Number(pl.price),
            color: pl.color || (isSl ? '#ff6b7a' : '#edc178'),
            lineWidth: isSl ? 1.5 : 1,
            lineStyle: isLiq ? 3 : 2, // Dashed for Entry & Stoploss, Dotted for Liq
            axisLabelVisible: true,
            title: pl.title || '',
          });
        });
      }

      // Trade ENTRY / SCALE_IN / SCALE_OUT / EXIT markers
      if (opts.showScaleMarkers && payload.markers && payload.markers.length && typeof LC.createSeriesMarkers === 'function') {
        LC.createSeriesMarkers(candleSeries, payload.markers);
      }

      // 2. Cleanly Stacked, Scale-Isolated Indicator Panes with Interactive Legend Chips
      const paneEntries = []; // [{ chart, seriesMap, chipEls }]
      if (panesHostEl && activePanes.length > 0) {
        activePanes.forEach((pane, pIdx) => {
          const isLastPane = pIdx === activePanes.length - 1;
          const wrap = document.createElement('div');
          wrap.className = 'lc-pane-wrap';

          const head = document.createElement('div');
          head.className = 'lc-pane-head';
          const titleEl = document.createElement('span');
          titleEl.className = 'lc-pane-title';
          titleEl.textContent = pane.title || `Indicators ${pIdx + 1}`;
          head.appendChild(titleEl);

          const legend = document.createElement('div');
          legend.className = 'lc-legend';
          head.appendChild(legend);
          wrap.appendChild(head);

          const box = document.createElement('div');
          box.className = 'lc-ind-box';
          wrap.appendChild(box);
          panesHostEl.appendChild(wrap);

          const indChart = LC.createChart(box, this._baseOpts(122, isLastPane));
          this.charts.push(indChart);

          const seriesMap = new Map();
          const chipValEls = new Map();
          let anyVisibleInPane = false;

          pane.series.forEach((ind, sIdx) => {
            const color = ind.color || IND_COLORS[(pIdx * 3 + sIdx) % IND_COLORS.length];
            const isOff = hiddenSeries.has(ind.name);

            const chip = document.createElement('button');
            chip.className = 'ind-chip';
            chip.dataset.off = String(isOff);
            chip.title = 'Click to toggle series';
            chip.innerHTML = `<span class="ind-dot" style="background:${color}"></span><span>${ind.name}</span><span class="t-mut" data-val>${fmtVal(ind.latest)}</span>`;
            chip.onclick = () => {
              if (typeof opts.onToggleSeries === 'function') opts.onToggleSeries(ind.name);
            };
            legend.appendChild(chip);
            chipValEls.set(ind.name, chip.querySelector('[data-val]'));

            if (!isOff) {
              anyVisibleInPane = true;
              const ls = indChart.addSeries(LC.LineSeries, {
                color,
                lineWidth: 1.7,
                title: '',
                lastValueVisible: false,
                priceLineVisible: false,
                crosshairMarkerRadius: 3,
              });
              ls.setData(ind.points);
              seriesMap.set(ind.name, ls);
            }
          });

          if (!anyVisibleInPane) {
            box.style.height = '32px';
            box.innerHTML = '<div class="t-dim mono" style="padding:6px 4px;font-size:11px;">All series hidden — click any chip above to display.</div>';
          }

          paneEntries.push({ chart: indChart, seriesMap, chipValEls });
        });
      }

      // 3. Synchronize Logical Zoom/Scroll Across Price + All Indicator Panes
      const allCharts = [priceChart, ...paneEntries.map(e => e.chart)];
      allCharts.forEach(srcChart => {
        srcChart.timeScale().subscribeVisibleLogicalRangeChange(range => {
          if (this._syncing || !range) return;
          this._syncing = true;
          allCharts.forEach(dst => {
            if (dst !== srcChart) {
              try { dst.timeScale().setVisibleLogicalRange(range); } catch (_) {}
            }
          });
          this._syncing = false;
        });
      });

      // 4. O(1) Pre-indexed Crosshair Readout Sync (updates OHLC bar + overlay chips + indicator chips!)
      const indValueLookup = new Map();
      (payload.pane_indicators || []).forEach(ind => {
        const m = new Map();
        (ind.points || []).forEach(p => {
          if (p.value !== undefined) m.set(p.time, p.value);
        });
        indValueLookup.set(ind.name, m);
      });
      const overlayValueLookup = new Map();
      (payload.overlay_indicators || []).forEach(ind => {
        const m = new Map();
        (ind.points || []).forEach(p => {
          if (p.value !== undefined) m.set(p.time, p.value);
        });
        overlayValueLookup.set(ind.name, m);
      });

      const updateReadoutAtTime = (t, barOpt) => {
        if (barOpt && typeof opts.onHover === 'function') opts.onHover(barOpt);
        overlayValueLookup.forEach((valMap, name) => {
          const valEl = document.querySelector(`[data-overlay-val="${CSS.escape(name)}"]`);
          if (!valEl) return;
          const v = valMap.get(t);
          valEl.textContent = v !== undefined ? fmtVal(v) : '—';
        });
        paneEntries.forEach(entry => {
          entry.seriesMap.forEach((_, name) => {
            const valEl = entry.chipValEls.get(name);
            const valMap = indValueLookup.get(name);
            if (!valEl || !valMap) return;
            const v = valMap.get(t);
            if (v !== undefined) valEl.textContent = fmtVal(v);
          });
        });
      };

      priceChart.subscribeCrosshairMove(param => {
        if (!param || !param.time) return;
        const bar = param.seriesData.get(candleSeries);
        updateReadoutAtTime(param.time, bar);
      });

      allCharts.forEach(ch => ch.timeScale().fitContent());
    }
  }

  root.FleetCharts = {
    miniSparkSVG,
    areaCurveSVG,
    multiWalletSVG,
    FleetChartDesk,
    IND_COLORS,
  };
})(window);
