(function () {
  'use strict';

  const DATA = window.TAIEX_CAPE_DATA;
  if (!DATA || !DATA.series || !DATA.meta) {
    console.error('TAIEX_CAPE_DATA not loaded.');
    return;
  }

  const META = DATA.meta;
  const SERIES = DATA.series;
  const REG = META.regression;

  // Precompute sorted arrays & CAPE mean/std for exact percentile & Z-score
  const PE_SORTED = SERIES.map((d) => d.pe).sort((a, b) => a - b);
  const CAPE_SORTED = SERIES.map((d) => d.capeLag).sort((a, b) => a - b);
  const CAPE_MEAN = CAPE_SORTED.reduce((s, v) => s + v, 0) / CAPE_SORTED.length;
  const CAPE_STD = Math.sqrt(
    CAPE_SORTED.reduce((s, v) => s + Math.pow(v - CAPE_MEAN, 2), 0) / (CAPE_SORTED.length - 1)
  );

  // State
  const state = {
    baseTaiex: META.lastPrice,
    basePe: META.lastPe,
    baseEps: META.lastEps,
    baseCpi: META.lastCpi,
    cpiAnchorRef: META.lastCpi, // CPI of META.cpiLatestMonth in the CURRENT active base year (handles 110->111/112/113/115+ rebase!)
    cpiBaseLabel: META.cpiBaseLabel || '指數基期：民國110年=100',
    taiex: META.lastPrice,
    pe: META.lastPe,
    cpi: META.lastCpi,
    linkPe: true,
    showContours: true,
    dataSourceLabel: `內建基準 (${META.lastMonth})`,
    isLive: false,
    activeTab: 'history'
  };

  // DOM helpers
  const $ = (id) => document.getElementById(id);

  const els = {
    syncStatusPill: $('syncStatusPill'),
    syncStatusText: $('syncStatusText'),
    btnSyncLive: $('btnSyncLive'),
    btnQrModal: $('btnQrModal'),
    btnResetBaseline: $('btnResetBaseline'),
    chkLinkPe: $('chkLinkPe'),
    chkShowContours: $('chkShowContours'),

    inputTaiex: $('inputTaiex'),
    sliderTaiex: $('sliderTaiex'),
    taiexDeltaTag: $('taiexDeltaTag'),

    inputPe: $('inputPe'),
    sliderPe: $('sliderPe'),
    peSourceTag: $('peSourceTag'),
    impliedEpsDisplay: $('impliedEpsDisplay'),

    inputCpi: $('inputCpi'),
    sliderCpi: $('sliderCpi'),
    cpiSourceTag: $('cpiSourceTag'),
    avgEps10yDisplay: $('avgEps10yDisplay'),
    pePrScale: $('pePrScale'),
    capePrScale: $('capePrScale'),
    scatterSubtitle: $('scatterSubtitle'),
    legendHistLabel: $('legendHistLabel'),
    legendRecentLabel: $('legendRecentLabel'),
    footerDataInfo: $('footerDataInfo'),

    kpiPeValue: $('kpiPeValue'),
    kpiPePrBadge: $('kpiPePrBadge'),
    kpiPeBar: $('kpiPeBar'),

    kpiCapeValue: $('kpiCapeValue'),
    kpiCapePrBadge: $('kpiCapePrBadge'),
    kpiCapeBar: $('kpiCapeBar'),
    kpiCapeRatio: $('kpiCapeRatio'),
    kpiCapeZ: $('kpiCapeZ'),

    kpiRetValue: $('kpiRetValue'),
    kpiRetBand: $('kpiRetBand'),
    extrapolationAlert: $('extrapolationAlert'),

    signalCard: $('signalCard'),
    kpiAllocBadge: $('kpiAllocBadge'),
    kpiSignalDot: $('kpiSignalDot'),
    kpiSignalTitle: $('kpiSignalTitle'),
    kpiQuadrantSub: $('kpiQuadrantSub'),
    kpiSignalAction: $('kpiSignalAction'),

    quadrantCanvas: $('quadrantCanvas'),
    scatterTooltip: $('scatterTooltip'),
    historyCanvas: $('historyCanvas'),
    historyTooltip: $('historyTooltip'),

    fTaiex: $('fTaiex'),
    fPe: $('fPe'),
    fCpi: $('fCpi'),
    fAvgEpsEq: $('fAvgEpsEq'),
    fCapeEq: $('fCapeEq'),
    fRegEq: $('fRegEq'),

    qrModal: $('qrModal'),
    btnCloseQr: $('btnCloseQr'),
    qrImage: $('qrImage'),
    qrUrlInput: $('qrUrlInput'),
    btnCopyUrl: $('btnCopyUrl')
  };

  // Math utilities
  function percentileRank(sortedArr, value) {
    let below = 0;
    let equal = 0;
    for (let i = 0; i < sortedArr.length; i++) {
      if (sortedArr[i] < value) below++;
      else if (sortedArr[i] === value) equal++;
    }
    return ((below + 0.5 * equal) / sortedArr.length) * 100;
  }

  function calcMetrics(taiex, pe, cpi) {
    const safeTaiex = Math.max(1000, Number(taiex) || META.lastPrice);
    const safePe = Math.max(3, Number(pe) || META.lastPe);
    const safeCpi = Math.max(50, Number(cpi) || META.lastCpi);

    const impliedEps = safeTaiex / safePe;
    // Use state.cpiAnchorRef (same base year as safeCpi) so any future DGBAS base-year change
    // (110 -> 111, 112, 113, 115, 120...) produces the exact invariant inflation ratio!
    const anchorCpi = state.cpiAnchorRef || META.lastCpi;
    const avgEps10y = META.liveAvgEps10yAtBaseCpi * (safeCpi / anchorCpi);
    const cape = safeTaiex / avgEps10y;

    const pePr = percentileRank(PE_SORTED, safePe);
    const capePr = percentileRank(CAPE_SORTED, cape);
    const capeZ = (cape - CAPE_MEAN) / CAPE_STD;

    // Bivariate log regression: y_hat = 93.91 - 18.42*ln(CAPE) - 10.28*ln(PE)
    const expRet10y =
      REG.intercept + REG.coefLnCape * Math.log(cape) + REG.coefLnPe * Math.log(safePe);
    const isExtrapolated = cape > REG.inSampleCapeMax;

    // 2x2 Quadrant (P50 split)
    const peP50 = META.peQuantiles.p50;
    const peP75 = META.peQuantiles.p75;
    const capeP50 = META.capeQuantiles.p50;
    const capeP75 = META.capeQuantiles.p75;

    let quadrantKey = 'double_high';
    let quadrantName = '雙高估區';
    if (safePe <= peP50 && cape <= capeP50) {
      quadrantKey = 'double_low';
      quadrantName = '雙低估區 (≤ P50)';
    } else if (safePe > peP50 && cape <= capeP50) {
      quadrantKey = 'turnaround';
      quadrantName = '高PE留意 (高PE / 低CAPE)';
    } else if (safePe <= peP50 && cape > capeP50) {
      quadrantKey = 'cycle_peak';
      quadrantName = '高CAPE留意 (低PE / 高CAPE)';
    } else {
      quadrantKey = 'double_high';
      quadrantName = '雙高估區 (> P50)';
    }

    // 5-Tier Dynamic Signal (Slide 19)
    let tier;
    if (safePe <= peP50 && cape <= capeP50) {
      tier = {
        key: 'green',
        emoji: '🟢',
        title: '法則① 雙低估加碼區',
        alloc: '75% / 25%',
        badgeClass: 'badge-green',
        action: '樣本外 3Y 績效居冠 (+15.2%)｜分批積極加碼股票'
      };
    } else if (safePe > peP50 && cape <= capeP50) {
      tier = {
        key: 'blue',
        emoji: '🔵',
        title: '法則② 高PE留意區',
        alloc: '65% / 35%',
        badgeClass: 'badge-blue',
        action: '谷底強彈後 1 年 +30.2%｜克服恐懼逆勢加碼'
      };
    } else if (cape > capeP50 && cape <= capeP75) {
      tier = {
        key: 'neutral',
        emoji: '⚪',
        title: '中性基準區',
        alloc: '60% / 40%',
        badgeClass: 'badge-neutral',
        action: '穩健表現 3Y 年化 +13.9%｜維持基準股債配置續抱'
      };
    } else if (safePe <= peP75 && cape > capeP75) {
      tier = {
        key: 'amber',
        emoji: '🟡',
        title: '法則③ 高CAPE留意區',
        alloc: '50% / 50%',
        badgeClass: 'badge-amber',
        action: '含週期頂與單邊過熱 (1Y +1.9%)｜拒絕追高分批鎖利'
      };
    } else {
      tier = {
        key: 'red',
        emoji: '🔴',
        title: '法則④ 雙高估風控區',
        alloc: '40% / 60%',
        badgeClass: 'badge-danger',
        action: '主升段後 3Y 墊底 (+7.6%)｜不猜頂清倉，每季再平衡轉入債券'
      };
    }

    return {
      taiex: safeTaiex,
      pe: safePe,
      cpi: safeCpi,
      impliedEps,
      avgEps10y,
      cape,
      pePr,
      capePr,
      capeZ,
      expRet10y,
      isExtrapolated,
      quadrantKey,
      quadrantName,
      tier
    };
  }

  function badgeClassForPr(pr) {
    if (pr <= 35) return 'badge-green';
    if (pr <= 50) return 'badge-blue';
    if (pr <= 75) return 'badge-neutral';
    if (pr <= 90) return 'badge-amber';
    return 'badge-danger';
  }

  function barColorForPr(pr) {
    if (pr <= 35) return '#047857';
    if (pr <= 50) return '#0096D6';
    if (pr <= 75) return '#627D98';
    if (pr <= 90) return '#F56E0F';
    return '#E63946';
  }

  function formatNum(n, digits = 2) {
    return Number(n).toLocaleString('en-US', {
      minimumFractionDigits: digits,
      maximumFractionDigits: digits
    });
  }

  function formatSigned(n, digits = 1) {
    const sign = n >= 0 ? '+' : '';
    return `${sign}${n.toFixed(digits)}`;
  }

  // Render everything
  let currentMetrics = null;

  function updateUI() {
    const m = calcMetrics(state.taiex, state.pe, state.cpi);
    currentMetrics = m;

    // Delta vs baseline (show intraday/daily change when at live baseline)
    const deltaPct = ((m.taiex - state.baseTaiex) / state.baseTaiex) * 100;
    if (Math.abs(deltaPct) < 0.05) {
      if (state.liveMarketLabel && state.liveChange !== null && Number.isFinite(state.liveChange)) {
        const chSign = state.liveChange >= 0 ? '+' : '';
        els.taiexDeltaTag.textContent = `${state.liveMarketLabel} (${chSign}${state.liveChange.toFixed(2)})`;
        els.taiexDeltaTag.className = 'delta-tag' + (state.liveChange > 0 ? ' pos' : state.liveChange < 0 ? ' neg' : '');
      } else {
        els.taiexDeltaTag.textContent = '當下基準 0.0%';
        els.taiexDeltaTag.className = 'delta-tag';
      }
    } else {
      els.taiexDeltaTag.textContent = `模擬 ${formatSigned(deltaPct, 1)}%`;
      els.taiexDeltaTag.className = 'delta-tag' + (deltaPct > 0.05 ? ' pos' : ' neg');
    }

    // Micro displays
    els.impliedEpsDisplay.textContent = formatNum(m.impliedEps, 2);
    els.avgEps10yDisplay.textContent = formatNum(m.avgEps10y, 2);

    // KPI 1: P/E
    els.kpiPeValue.textContent = m.pe.toFixed(2);
    els.kpiPePrBadge.textContent = `PR ${m.pePr.toFixed(1)}%`;
    els.kpiPePrBadge.className = `badge ${badgeClassForPr(m.pePr)}`;
    els.kpiPeBar.style.width = `${Math.min(100, Math.max(2, m.pePr))}%`;
    els.kpiPeBar.style.backgroundColor = barColorForPr(m.pePr);

    // KPI 2: CAPE
    els.kpiCapeValue.textContent = m.cape.toFixed(2);
    els.kpiCapePrBadge.textContent = `PR ${m.capePr.toFixed(1)}%`;
    els.kpiCapePrBadge.className = `badge ${badgeClassForPr(m.capePr)}`;
    els.kpiCapeBar.style.width = `${Math.min(100, Math.max(2, m.capePr))}%`;
    els.kpiCapeBar.style.backgroundColor = barColorForPr(m.capePr);
    if (els.kpiCapeRatio) {
      els.kpiCapeRatio.textContent = `比值 ${(m.cape / m.pe).toFixed(2)}x`;
    }
    els.kpiCapeZ.textContent = `Z: ${formatSigned(m.capeZ, 2)}σ`;

    // KPI 3: 10Y Expected Return
    els.kpiRetValue.textContent = formatSigned(m.expRet10y, 2);
    els.kpiRetValue.style.color =
      m.expRet10y >= 10 ? '#047857' : m.expRet10y >= 5 ? '#092435' : '#E63946';
    const lo = m.expRet10y - REG.rmse;
    const hi = m.expRet10y + REG.rmse;
    els.kpiRetBand.textContent = `參考區間 (±1 RMSE): ${formatSigned(lo, 1)}% ~ ${formatSigned(hi, 1)}%`;
    els.extrapolationAlert.classList.toggle('hidden', !m.isExtrapolated);

    // KPI 4: Signal & Quadrant
    if (els.signalCard) {
      els.signalCard.className = `card kpi-card kpi-card-signal signal-tier-${m.tier.key}`;
    }
    els.kpiSignalDot.className = `signal-orb orb-${m.tier.key}`;
    els.kpiSignalDot.textContent = '';
    els.kpiSignalTitle.textContent = m.tier.title;
    els.kpiQuadrantSub.textContent = `2×2 象限：${m.quadrantName}`;
    els.kpiAllocBadge.textContent = `參考股/債 ${m.tier.alloc}`;
    els.kpiAllocBadge.className = `badge ${m.tier.badgeClass}`;
    els.kpiSignalAction.textContent = m.tier.action;

    // Highlight active quadrant row & tier row
    document.querySelectorAll('#quadrantTable tbody tr').forEach((tr) => {
      tr.classList.toggle('active-row', tr.dataset.quad === m.quadrantKey);
    });
    document.querySelectorAll('#tierList .tier-row').forEach((row) => {
      row.classList.toggle('active-tier', row.dataset.tier === m.tier.key);
    });

    // Formula breakdown
    els.fTaiex.textContent = formatNum(m.taiex, 2);
    els.fPe.textContent = m.pe.toFixed(2);
    els.fCpi.textContent = m.cpi.toFixed(2);
    const anchorCpi = state.cpiAnchorRef || META.lastCpi;
    els.fAvgEpsEq.textContent = `${META.liveAvgEps10yAtBaseCpi.toFixed(2)} × (${m.cpi.toFixed(2)} ÷ ${anchorCpi.toFixed(2)}) = ${m.avgEps10y.toFixed(2)} 點（${state.cpiBaseLabel}）`;
    els.fCapeEq.textContent = `${formatNum(m.taiex, 2)} ÷ ${m.avgEps10y.toFixed(2)} = ${m.cape.toFixed(2)} 倍（歷史百分位 PR ${m.capePr.toFixed(1)}%）`;
    els.fRegEq.textContent = `ŷ = 93.91 − 18.42 × ln(${m.cape.toFixed(2)}) − 10.28 × ln(${m.pe.toFixed(2)}) = ${formatSigned(m.expRet10y, 2)}% / 年`;

    // Redraw canvases
    drawQuadrantChart(m);
    if (state.activeTab === 'history') {
      drawHistoryChart(m);
    }
  }

  // =========================================================================
  // Canvas 1: 2x2 Quadrant Scatter + Bivariate Log Regression Iso-Return Contours
  // =========================================================================
  let scatterHitPoints = [];

  function drawQuadrantChart(m) {
    const canvas = els.quadrantCanvas;
    const rect = canvas.parentElement.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) return;

    const dpr = window.devicePixelRatio || 1;
    canvas.width = Math.round(rect.width * dpr);
    canvas.height = Math.round(rect.height * dpr);
    const ctx = canvas.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    const W = rect.width;
    const H = rect.height;
    const pad = { top: 24, right: 24, bottom: 44, left: 52 };
    const plotW = W - pad.left - pad.right;
    const plotH = H - pad.top - pad.bottom;

    const xMin = 8;
    const xMax = Math.max(36, Math.ceil(m.pe / 4) * 4 + 2);
    const yMin = 14;
    const yMax = Math.max(52, Math.ceil(m.cape / 5) * 5 + 3);

    const toX = (pe) => pad.left + ((pe - xMin) / (xMax - xMin)) * plotW;
    const toY = (cape) => pad.top + plotH - ((cape - yMin) / (yMax - yMin)) * plotH;

    ctx.clearRect(0, 0, W, H);

    // 5-Tier Zone Background Tinting (exact match to Slide 19!)
    const xP50 = toX(META.peQuantiles.p50);
    const yP50 = toY(META.capeQuantiles.p50);
    const xP75 = toX(META.peQuantiles.p75);
    const yP75 = toY(META.capeQuantiles.p75);

    // 1. Bottom-left (PE <= P50 & CAPE <= P50): 雙低估
    ctx.fillStyle = 'rgba(4, 120, 87, 0.075)';
    ctx.fillRect(pad.left, yP50, Math.max(0, xP50 - pad.left), Math.max(0, pad.top + plotH - yP50));

    // 2. Bottom-right (PE > P50 & CAPE <= P50): 高PE留意
    ctx.fillStyle = 'rgba(0, 150, 214, 0.075)';
    ctx.fillRect(xP50, yP50, Math.max(0, pad.left + plotW - xP50), Math.max(0, pad.top + plotH - yP50));

    // 3. Middle horizontal band (P50 < CAPE <= P75, all P/E): 中性基準區
    ctx.fillStyle = 'rgba(98, 125, 152, 0.13)';
    ctx.fillRect(pad.left, yP75, plotW, Math.max(0, yP50 - yP75));

    // 4. Top-left (PE <= P75 & CAPE > P75): 高CAPE留意
    ctx.fillStyle = 'rgba(245, 110, 15, 0.085)';
    ctx.fillRect(pad.left, pad.top, Math.max(0, xP75 - pad.left), Math.max(0, yP75 - pad.top));

    // 5. Top-right (PE > P75 & CAPE > P75): 雙高估風控
    ctx.fillStyle = 'rgba(230, 57, 70, 0.075)';
    ctx.fillRect(xP75, pad.top, Math.max(0, pad.left + plotW - xP75), Math.max(0, yP75 - pad.top));

    // Gridlines
    ctx.strokeStyle = '#E2E8F0';
    ctx.lineWidth = 1;
    ctx.font = '11px "JetBrains Mono", monospace';
    ctx.fillStyle = '#627D98';

    const xStep = xMax > 42 ? 6 : 4;
    for (let x = 8; x <= xMax; x += xStep) {
      const px = toX(x);
      ctx.beginPath();
      ctx.moveTo(px, pad.top);
      ctx.lineTo(px, pad.top + plotH);
      ctx.stroke();
      ctx.textAlign = 'center';
      ctx.fillText(`${x}x`, px, pad.top + plotH + 17);
    }

    const yStep = yMax > 60 ? 10 : 5;
    for (let y = 15; y <= yMax; y += yStep) {
      const py = toY(y);
      ctx.beginPath();
      ctx.moveTo(pad.left, py);
      ctx.lineTo(pad.left + plotW, py);
      ctx.stroke();
      ctx.textAlign = 'right';
      ctx.fillText(`${y}x`, pad.left - 8, py + 4);
    }

    // Contour lines: y_hat = 93.91 - 18.42*ln(CAPE) - 10.28*ln(PE)
    // => CAPE = exp((93.91 - target - 10.28*ln(PE)) / 18.42)
    if (state.showContours) {
      ctx.save();
      ctx.beginPath();
      ctx.rect(pad.left, pad.top, plotW, plotH);
      ctx.clip();

      const levels = [0, 5, 10, 15, 20];
      levels.forEach((lvl) => {
        ctx.beginPath();
        ctx.strokeStyle = 'rgba(4, 120, 87, 0.50)';
        ctx.lineWidth = 1.3;
        ctx.setLineDash([5, 4]);
        let started = false;
        let labelPt = null;
        for (let pe = xMin; pe <= xMax; pe += 0.35) {
          const capeVal = Math.exp((REG.intercept - lvl + REG.coefLnPe * Math.log(pe)) / -REG.coefLnCape);
          const px = toX(pe);
          const py = toY(capeVal);
          if (!started) {
            ctx.moveTo(px, py);
            started = true;
          } else {
            ctx.lineTo(px, py);
          }
          if (
            !labelPt &&
            px > pad.left + 28 &&
            px < pad.left + plotW - 42 &&
            py > pad.top + 16 &&
            py < pad.top + plotH - 12
          ) {
            if (pe >= xMax * 0.62 || py <= pad.top + 30) {
              labelPt = { x: px, y: py };
            }
          }
        }
        ctx.stroke();
        ctx.setLineDash([]);

        if (labelPt) {
          ctx.fillStyle = '#047857';
          ctx.font = '600 10.5px "JetBrains Mono", monospace';
          ctx.textAlign = 'left';
          ctx.fillText(`${lvl >= 0 ? '+' : ''}${lvl}%/年`, labelPt.x + 3, labelPt.y - 4);
        }
      });
      ctx.restore();
    }

    // P50 Median Split Lines
    ctx.save();
    ctx.strokeStyle = '#092435';
    ctx.lineWidth = 1.4;
    ctx.setLineDash([6, 4]);
    ctx.beginPath();
    ctx.moveTo(xP50, pad.top);
    ctx.lineTo(xP50, pad.top + plotH);
    ctx.moveTo(pad.left, yP50);
    ctx.lineTo(pad.left + plotW, yP50);
    ctx.stroke();

    // P75 Warning Lines
    ctx.strokeStyle = 'rgba(230, 57, 70, 0.80)';
    ctx.lineWidth = 1.4;
    ctx.setLineDash([7, 3, 2, 3]);
    ctx.beginPath();
    ctx.moveTo(xP75, pad.top);
    ctx.lineTo(xP75, pad.top + plotH);
    ctx.moveTo(pad.left, yP75);
    ctx.lineTo(pad.left + plotW, yP75);
    ctx.stroke();
    ctx.restore();

    // 5-Tier Zone Labels (crisp geometric dot + label)
    drawZoneLabel(ctx, pad.left + 10, pad.top + plotH - 12, '#047857', '雙低估', '#047857', 'left');
    drawZoneLabel(ctx, pad.left + 10, pad.top + 17, '#F56E0F', '高CAPE留意', '#B45309', 'left');
    drawZoneLabel(ctx, pad.left + plotW - 10, pad.top + plotH - 12, '#0096D6', '高PE留意', '#0096D6', 'right');
    drawZoneLabel(ctx, pad.left + plotW - 10, pad.top + 17, '#E63946', '雙高估風控', '#E63946', 'right');

    // Neutral Baseline Zone (中性基準區) label inside P50..P75 band
    const neutralMidY = (yP50 + yP75) / 2;
    const neutralText = `中性基準區 (${META.capeQuantiles.p50.toFixed(1)}x–${META.capeQuantiles.p75.toFixed(1)}x)`;
    ctx.font = '700 10.5px "Noto Sans TC", "JetBrains Mono", sans-serif';
    const ntw = ctx.measureText(neutralText).width + 22;
    const ntx = pad.left + plotW - ntw - 8;
    const nty = neutralMidY - 9;
    ctx.fillStyle = 'rgba(255, 255, 255, 0.92)';
    roundRect(ctx, ntx, nty, ntw, 18, 5);
    ctx.fill();
    ctx.strokeStyle = 'rgba(98, 125, 152, 0.55)';
    ctx.lineWidth = 1;
    ctx.stroke();
    ctx.beginPath();
    ctx.arc(ntx + 9, neutralMidY, 3.2, 0, Math.PI * 2);
    ctx.fillStyle = '#627D98';
    ctx.fill();
    ctx.fillStyle = '#092435';
    ctx.textAlign = 'left';
    ctx.fillText(neutralText, ntx + 16, neutralMidY + 3.5);

    // Plot Historical Points (rolling latest 12 months highlighted as recent)
    scatterHitPoints = [];
    const recentStartIdx = Math.max(0, SERIES.length - 12);
    SERIES.forEach((d, idx) => {
      const px = toX(d.pe);
      const py = toY(d.capeLag);
      const isRecent = idx >= recentStartIdx;
      ctx.beginPath();
      ctx.arc(px, py, isRecent ? 4.3 : 3.1, 0, Math.PI * 2);
      ctx.fillStyle = isRecent ? 'rgba(0, 150, 214, 0.90)' : 'rgba(98, 125, 152, 0.48)';
      ctx.fill();
      if (isRecent) {
        ctx.strokeStyle = '#FFFFFF';
        ctx.lineWidth = 1.2;
        ctx.stroke();
      }
      scatterHitPoints.push({ x: px, y: py, data: d });
    });

    // Plot Current Calculated Point (Glowing Crosshair + Orange Marker)
    const cx = Math.min(pad.left + plotW, Math.max(pad.left, toX(m.pe)));
    const cy = Math.min(pad.top + plotH, Math.max(pad.top, toY(m.cape)));

    ctx.save();
    ctx.strokeStyle = 'rgba(245, 110, 15, 0.42)';
    ctx.lineWidth = 1.1;
    ctx.setLineDash([3, 3]);
    ctx.beginPath();
    ctx.moveTo(cx, pad.top);
    ctx.lineTo(cx, pad.top + plotH);
    ctx.moveTo(pad.left, cy);
    ctx.lineTo(pad.left + plotW, cy);
    ctx.stroke();
    ctx.restore();

    // Outer halo
    ctx.beginPath();
    ctx.arc(cx, cy, 12.5, 0, Math.PI * 2);
    ctx.fillStyle = 'rgba(245, 110, 15, 0.22)';
    ctx.fill();

    // Core dot
    ctx.beginPath();
    ctx.arc(cx, cy, 6.4, 0, Math.PI * 2);
    ctx.fillStyle = '#F56E0F';
    ctx.fill();
    ctx.strokeStyle = '#FFFFFF';
    ctx.lineWidth = 2.2;
    ctx.stroke();

    // Callout pill for current point (Navy + Gold border)
    const tagText = `當下 (${m.pe.toFixed(1)}x, ${m.cape.toFixed(1)}x)`;
    ctx.font = '700 11px "JetBrains Mono", "Noto Sans TC", sans-serif';
    const tw = ctx.measureText(tagText).width + 14;
    let tx = cx - tw / 2;
    if (tx < pad.left + 4) tx = pad.left + 4;
    if (tx + tw > pad.left + plotW - 4) tx = pad.left + plotW - tw - 4;
    const ty = cy < pad.top + 34 ? cy + 16 : cy - 32;

    ctx.fillStyle = '#092435';
    roundRect(ctx, tx, ty, tw, 22, 6);
    ctx.fill();
    ctx.strokeStyle = '#FFB954';
    ctx.lineWidth = 1.2;
    ctx.stroke();
    ctx.fillStyle = '#FFFFFF';
    ctx.textAlign = 'center';
    ctx.fillText(tagText, tx + tw / 2, ty + 14.5);

    // Axis Titles
    ctx.fillStyle = '#092435';
    ctx.font = '700 11.5px "Noto Sans TC", sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText('傳統本益比 P/E (倍)', pad.left + plotW / 2, H - 8);

    ctx.save();
    ctx.translate(15, pad.top + plotH / 2);
    ctx.rotate(-Math.PI / 2);
    ctx.fillText('無前視 10Y CAPE (倍)', 0, 0);
    ctx.restore();
  }

  function drawZoneLabel(ctx, x, y, dotColor, text, textColor, align) {
    ctx.font = '700 11px "Noto Sans TC", sans-serif';
    const r = 3.8;
    const gap = 5;
    if (align === 'right') {
      const tw = ctx.measureText(text).width;
      ctx.beginPath();
      ctx.arc(x - tw - gap - r, y - 3.5, r, 0, Math.PI * 2);
      ctx.fillStyle = dotColor;
      ctx.fill();
      ctx.fillStyle = textColor;
      ctx.textAlign = 'right';
      ctx.fillText(text, x, y);
    } else {
      ctx.beginPath();
      ctx.arc(x + r, y - 3.5, r, 0, Math.PI * 2);
      ctx.fillStyle = dotColor;
      ctx.fill();
      ctx.fillStyle = textColor;
      ctx.textAlign = 'left';
      ctx.fillText(text, x + r * 2 + gap, y);
    }
  }

  function roundRect(ctx, x, y, w, h, r) {
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.arcTo(x + w, y, x + w, y + h, r);
    ctx.arcTo(x + w, y + h, x, y + h, r);
    ctx.arcTo(x, y + h, x, y, r);
    ctx.arcTo(x, y, x + w, y, r);
    ctx.closePath();
  }

  // Scatter Hover Tooltip
  els.quadrantCanvas.addEventListener('mousemove', (e) => {
    const rect = els.quadrantCanvas.getBoundingClientRect();
    const mx = e.clientX - rect.left;
    const my = e.clientY - rect.top;

    let closest = null;
    let minDist = 14;
    for (let i = 0; i < scatterHitPoints.length; i++) {
      const pt = scatterHitPoints[i];
      const d = Math.hypot(pt.x - mx, pt.y - my);
      if (d < minDist) {
        minDist = d;
        closest = pt;
      }
    }

    if (closest) {
      const d = closest.data;
      const r1 = d.ret1y !== null ? `${formatSigned(d.ret1y, 1)}%` : '—';
      const r3 = d.ret3y !== null ? `${formatSigned(d.ret3y, 1)}%` : '—';
      const r10 = d.ret10y !== null ? `${formatSigned(d.ret10y, 1)}%` : '—';
      els.scatterTooltip.innerHTML = `
        <div style="font-weight:700;margin-bottom:3px;">${d.ym}｜加權 ${formatNum(d.price, 0)}</div>
        <div>傳統 P/E：<strong>${d.pe.toFixed(2)}x</strong></div>
        <div>無前視 CAPE：<strong>${d.capeLag.toFixed(2)}x</strong></div>
        <div style="margin-top:4px;padding-top:4px;border-top:1px solid rgba(255,255,255,0.18);font-size:11px;color:#cbd5e1;">
          後續年化：1Y ${r1}｜3Y ${r3}｜10Y ${r10}
        </div>`;
      els.scatterTooltip.classList.remove('hidden');
      const left = Math.min(rect.width - 210, Math.max(8, closest.x + 12));
      const top = Math.max(8, closest.y - 68);
      els.scatterTooltip.style.left = `${left}px`;
      els.scatterTooltip.style.top = `${top}px`;
    } else {
      els.scatterTooltip.classList.add('hidden');
    }
  });

  els.quadrantCanvas.addEventListener('mouseleave', () => {
    els.scatterTooltip.classList.add('hidden');
  });

  // =========================================================================
  // Canvas 2: Historical Dual-Line Chart (2011–2026)
  // =========================================================================
  let historyLayout = null;

  function drawHistoryChart(m) {
    const canvas = els.historyCanvas;
    const rect = canvas.parentElement.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) return;

    const dpr = window.devicePixelRatio || 1;
    canvas.width = Math.round(rect.width * dpr);
    canvas.height = Math.round(rect.height * dpr);
    const ctx = canvas.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    const W = rect.width;
    const H = rect.height;
    const pad = { top: 20, right: 56, bottom: 34, left: 46 };
    const plotW = W - pad.left - pad.right;
    const plotH = H - pad.top - pad.bottom;

    const n = SERIES.length;
    const yMin = 5;
    const yMax = Math.max(52, Math.ceil(m.cape / 5) * 5 + 3);

    const maxHistPrice = Math.max(...SERIES.map((d) => d.price || 0), m.taiex || 0);
    const pMin = 0;
    const pMax = Math.max(50000, Math.ceil(maxHistPrice / 10000) * 10000);

    const toX = (idx) => pad.left + (idx / (n - 1)) * plotW;
    const toY = (val) => pad.top + plotH - ((val - yMin) / (yMax - yMin)) * plotH;
    const toPriceY = (val) => pad.top + plotH - ((val - pMin) / (pMax - pMin)) * plotH;
    historyLayout = { pad, plotW, plotH, n, toX, toY };

    ctx.clearRect(0, 0, W, H);

    // High-risk zone above CAPE P75 + Neutral Baseline Zone (CAPE P50 ~ P75)
    const hyP50 = toY(META.capeQuantiles.p50);
    const hyP75 = toY(META.capeQuantiles.p75);
    ctx.fillStyle = 'rgba(230, 57, 70, 0.055)';
    ctx.fillRect(pad.left, pad.top, plotW, Math.max(0, hyP75 - pad.top));

    ctx.fillStyle = 'rgba(98, 125, 152, 0.12)';
    ctx.fillRect(pad.left, hyP75, plotW, Math.max(0, hyP50 - hyP75));

    ctx.save();
    ctx.strokeStyle = 'rgba(98, 125, 152, 0.55)';
    ctx.lineWidth = 1.1;
    ctx.setLineDash([3, 3]);
    ctx.beginPath();
    ctx.moveTo(pad.left, hyP50);
    ctx.lineTo(pad.left + plotW, hyP50);
    ctx.stroke();

    ctx.strokeStyle = 'rgba(230, 57, 70, 0.78)';
    ctx.lineWidth = 1.3;
    ctx.setLineDash([7, 3, 2, 3]);
    ctx.beginPath();
    ctx.moveTo(pad.left, hyP75);
    ctx.lineTo(pad.left + plotW, hyP75);
    ctx.stroke();
    ctx.restore();

    const histNeutralText = `中性基準區 (${META.capeQuantiles.p50.toFixed(1)}x–${META.capeQuantiles.p75.toFixed(1)}x)`;
    ctx.font = '600 10.5px "Noto Sans TC", "JetBrains Mono", sans-serif';
    const hntw = ctx.measureText(histNeutralText).width + 12;
    const hntx = pad.left + 8;
    const hnty = (hyP50 + hyP75) / 2 - 9;
    ctx.fillStyle = 'rgba(255, 255, 255, 0.88)';
    roundRect(ctx, hntx, hnty, hntw, 18, 5);
    ctx.fill();
    ctx.strokeStyle = 'rgba(98, 125, 152, 0.45)';
    ctx.lineWidth = 1;
    ctx.stroke();
    ctx.fillStyle = '#334E68';
    ctx.textAlign = 'left';
    ctx.fillText(histNeutralText, hntx + 6, (hyP50 + hyP75) / 2 + 3.5);

    // Left Y grid (P/E & CAPE)
    ctx.strokeStyle = '#E2E8F0';
    ctx.lineWidth = 1;
    ctx.font = '11px "JetBrains Mono", monospace';
    ctx.fillStyle = '#627D98';
    for (let y = 10; y <= yMax; y += 10) {
      const py = toY(y);
      ctx.beginPath();
      ctx.moveTo(pad.left, py);
      ctx.lineTo(pad.left + plotW, py);
      ctx.stroke();
      ctx.textAlign = 'right';
      ctx.fillText(`${y}x`, pad.left - 8, py + 4);
    }

    // Right Y axis labels (TAIEX Index)
    ctx.fillStyle = '#092435';
    ctx.font = '10.5px "JetBrains Mono", monospace';
    ctx.textAlign = 'left';
    const pStep = pMax > 60000 ? 20000 : 10000;
    for (let p = 0; p <= pMax; p += pStep) {
      const py = toPriceY(p);
      ctx.fillText(p === 0 ? '0' : `${Math.round(p / 1000)}k`, pad.left + plotW + 8, py + 4);
    }

    // X year labels
    ctx.fillStyle = '#627D98';
    ctx.font = '11px "JetBrains Mono", monospace';
    ctx.textAlign = 'center';
    for (let i = 0; i < n; i++) {
      if (SERIES[i].ym.endsWith('-01')) {
        const yr = parseInt(SERIES[i].ym.slice(0, 4), 10);
        if (W < 500 && yr % 3 !== 0) continue;
        if (W >= 500 && yr % 2 !== 0) continue;
        const px = toX(i);
        ctx.fillText(String(yr), px, pad.top + plotH + 18);
      }
    }

    // TAIEX Index Area + Line (Right Y-Axis)
    ctx.save();
    ctx.beginPath();
    SERIES.forEach((d, i) => {
      const px = toX(i);
      const py = toPriceY(d.price);
      if (i === 0) ctx.moveTo(px, py);
      else ctx.lineTo(px, py);
    });
    ctx.strokeStyle = 'rgba(9, 36, 53, 0.86)';
    ctx.lineWidth = 1.8;
    ctx.stroke();

    // Soft sky-blue area fill under TAIEX (matching Slide 7 image5.png)
    ctx.lineTo(toX(n - 1), pad.top + plotH);
    ctx.lineTo(toX(0), pad.top + plotH);
    ctx.closePath();
    const grad = ctx.createLinearGradient(0, pad.top, 0, pad.top + plotH);
    grad.addColorStop(0, 'rgba(0, 150, 214, 0.12)');
    grad.addColorStop(1, 'rgba(0, 150, 214, 0.01)');
    ctx.fillStyle = grad;
    ctx.fill();
    ctx.restore();

    // P/E Line (Left Y-Axis, dashed Cerulean Blue)
    ctx.save();
    ctx.beginPath();
    ctx.strokeStyle = '#0096D6';
    ctx.lineWidth = 1.9;
    ctx.setLineDash([6, 4]);
    SERIES.forEach((d, i) => {
      const px = toX(i);
      const py = toY(d.pe);
      if (i === 0) ctx.moveTo(px, py);
      else ctx.lineTo(px, py);
    });
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.restore();

    // CAPE Line (Left Y-Axis, solid Vivid Tangerine Orange)
    ctx.beginPath();
    ctx.strokeStyle = '#F56E0F';
    ctx.lineWidth = 2.5;
    SERIES.forEach((d, i) => {
      const px = toX(i);
      const py = toY(d.capeLag);
      if (i === 0) ctx.moveTo(px, py);
      else ctx.lineTo(px, py);
    });
    ctx.stroke();

    // Current CAPE horizontal dashed reference line + crisp Navy pill tag
    const yNow = toY(m.cape);
    if (yNow >= pad.top && yNow <= pad.top + plotH) {
      ctx.save();
      ctx.strokeStyle = '#E63946';
      ctx.lineWidth = 1.4;
      ctx.setLineDash([5, 4]);
      ctx.beginPath();
      ctx.moveTo(pad.left, yNow);
      ctx.lineTo(pad.left + plotW, yNow);
      ctx.stroke();
      ctx.restore();

      const nowTag = `試算 CAPE ${m.cape.toFixed(1)}x`;
      ctx.font = '700 10.5px "JetBrains Mono", "Noto Sans TC", sans-serif';
      const ntagW = ctx.measureText(nowTag).width + 12;
      const ntagY = Math.max(pad.top + 4, yNow - 22);
      ctx.fillStyle = '#092435';
      roundRect(ctx, pad.left + 6, ntagY, ntagW, 18, 5);
      ctx.fill();
      ctx.strokeStyle = '#E63946';
      ctx.lineWidth = 1;
      ctx.stroke();
      ctx.fillStyle = '#FFFFFF';
      ctx.textAlign = 'left';
      ctx.fillText(nowTag, pad.left + 12, ntagY + 12.5);
    }
  }

  els.historyCanvas.addEventListener('mousemove', (e) => {
    if (!historyLayout) return;
    const rect = els.historyCanvas.getBoundingClientRect();
    const mx = e.clientX - rect.left;
    const { pad, plotW, n } = historyLayout;
    if (mx < pad.left || mx > pad.left + plotW) {
      els.historyTooltip.classList.add('hidden');
      return;
    }
    const idx = Math.round(((mx - pad.left) / plotW) * (n - 1));
    const d = SERIES[Math.max(0, Math.min(n - 1, idx))];
    els.historyTooltip.innerHTML = `
      <div style="font-weight:700;margin-bottom:2px;">${d.ym}｜加權 ${formatNum(d.price, 0)}</div>
      <div>無前視 CAPE：<strong>${d.capeLag.toFixed(2)}x</strong></div>
      <div>傳統 P/E：<strong>${d.pe.toFixed(2)}x</strong></div>`;
    els.historyTooltip.classList.remove('hidden');
    const left = Math.min(rect.width - 190, Math.max(8, mx + 12));
    els.historyTooltip.style.left = `${left}px`;
    els.historyTooltip.style.top = '18px';
  });

  els.historyCanvas.addEventListener('mouseleave', () => {
    els.historyTooltip.classList.add('hidden');
  });

  // =========================================================================
  // Controls Binding
  // =========================================================================
  function setTaiex(val, fromShock = false) {
    const num = Math.max(5000, Math.min(100000, Number(val) || state.baseTaiex));
    state.taiex = num;
    els.inputTaiex.value = num.toFixed(2);
    els.sliderTaiex.value = Math.min(65000, Math.max(12000, Math.round(num)));

    if (state.linkPe) {
      const linkedPe = num / state.baseEps;
      state.pe = Math.max(5, Math.min(80, Number(linkedPe.toFixed(2))));
      els.inputPe.value = state.pe.toFixed(2);
      els.sliderPe.value = Math.min(40, Math.max(8, state.pe));
    }

    if (!fromShock) {
      document.querySelectorAll('.pill-btn').forEach((b) => b.classList.remove('pill-active'));
    }
    updateUI();
  }

  function setPe(val) {
    const num = Math.max(5, Math.min(80, Number(val) || state.basePe));
    state.pe = num;
    els.inputPe.value = num.toFixed(2);
    els.sliderPe.value = Math.min(40, Math.max(8, num));
    updateUI();
  }

  function setCpi(val) {
    const num = Math.max(80, Math.min(150, Number(val) || state.baseCpi));
    state.cpi = num;
    els.inputCpi.value = num.toFixed(2);
    els.sliderCpi.value = Math.min(125, Math.max(100, num));
    updateUI();
  }

  els.inputTaiex.addEventListener('input', (e) => setTaiex(e.target.value));
  els.sliderTaiex.addEventListener('input', (e) => setTaiex(e.target.value));

  els.inputPe.addEventListener('input', (e) => setPe(e.target.value));
  els.sliderPe.addEventListener('input', (e) => setPe(e.target.value));

  els.inputCpi.addEventListener('input', (e) => setCpi(e.target.value));
  els.sliderCpi.addEventListener('input', (e) => setCpi(e.target.value));

  els.chkLinkPe.addEventListener('change', (e) => {
    state.linkPe = e.target.checked;
  });

  els.chkShowContours.addEventListener('change', (e) => {
    state.showContours = e.target.checked;
    if (currentMetrics) drawQuadrantChart(currentMetrics);
  });

  document.querySelectorAll('.pill-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('.pill-btn').forEach((b) => b.classList.remove('pill-active'));
      btn.classList.add('pill-active');
      const shock = Number(btn.dataset.shock) || 0;
      setTaiex(state.baseTaiex * (1 + shock), true);
    });
  });

  els.btnResetBaseline.addEventListener('click', () => {
    state.taiex = state.baseTaiex;
    state.pe = state.basePe;
    state.cpi = state.baseCpi;
    els.inputTaiex.value = state.taiex.toFixed(2);
    els.sliderTaiex.value = Math.min(65000, Math.max(12000, Math.round(state.taiex)));
    els.inputPe.value = state.pe.toFixed(2);
    els.sliderPe.value = Math.min(40, Math.max(8, state.pe));
    els.inputCpi.value = state.cpi.toFixed(2);
    els.sliderCpi.value = Math.min(125, Math.max(100, state.cpi));
    document.querySelectorAll('.pill-btn').forEach((b) => {
      b.classList.toggle('pill-active', b.dataset.shock === '0');
    });
    updateUI();
  });

  // Tabs
  document.querySelectorAll('.tab-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const target = btn.dataset.tab;
      state.activeTab = target;
      document.querySelectorAll('.tab-btn').forEach((b) => {
        const active = b.dataset.tab === target;
        b.classList.toggle('active', active);
        b.setAttribute('aria-selected', String(active));
      });
      document.querySelectorAll('.tab-panel').forEach((p) => {
        p.classList.toggle('active', p.id === `tab-${target}`);
      });
      if (target === 'history' && currentMetrics) {
        requestAnimationFrame(() => drawHistoryChart(currentMetrics));
      }
    });
  });

  // =========================================================================
  // Live TWSE Data Sync (Vercel /api/twse -> data/live_latest.json -> baseline)
  // =========================================================================
  function setSyncStatus(mode, text) {
    els.syncStatusPill.className = `status-pill status-${mode}`;
    els.syncStatusText.textContent = text;
  }

  function applyDynamicMetaLabels(cpiMonth, cpiBaseLabel) {
    const pq = META.peQuantiles;
    const cq = META.capeQuantiles;
    if (els.pePrScale) {
      els.pePrScale.innerHTML = `<span>P0 (${pq.min.toFixed(1)}x)</span><span>P50 (${pq.p50.toFixed(1)}x)</span><span>P75 (${pq.p75.toFixed(1)}x)</span>`;
    }
    if (els.capePrScale) {
      els.capePrScale.innerHTML = `<span>P0 (${cq.min.toFixed(1)}x)</span><span>P50 (${cq.p50.toFixed(1)}x)</span><span>P75 (${cq.p75.toFixed(1)}x)</span>`;
    }
    const startFmt = META.validStart.replace('-', '/');
    const endFmt = META.validEnd.replace('-', '/');
    if (els.scatterSubtitle) {
      els.scatterSubtitle.textContent = `${startFmt} – ${endFmt} 無前視全樣本 (N = ${META.validCount} 月)｜虛線為動態中位數 (P50) 與警戒線 (P75)`;
    }
    if (SERIES.length >= 12) {
      const recentStart = SERIES[SERIES.length - 12].ym.replace('-', '/');
      const histEnd = SERIES.length > 12 ? SERIES[SERIES.length - 13].ym.replace('-', '/') : startFmt;
      if (els.legendHistLabel) {
        els.legendHistLabel.textContent = `歷史月度 (${startFmt}–${histEnd})`;
      }
      if (els.legendRecentLabel) {
        els.legendRecentLabel.textContent = `近 12 個月 (${recentStart}–${endFmt})`;
      }
    }
    const cMonth = cpiMonth || META.cpiLatestMonth || META.lastMonth;
    const cBase = cpiBaseLabel || META.cpiBaseLabel || '指數基期：民國110年=100';
    if (els.cpiSourceTag) {
      els.cpiSourceTag.textContent = `主計總處 ${cMonth}`;
      els.cpiSourceTag.title = `行政院主計總處總體統計資料庫 (${cBase})`;
    }
    if (els.footerDataInfo) {
      const winStr = META.liveWindowStart && META.liveWindowEnd
        ? `｜滾動 10Y 視窗：${META.liveWindowStart.replace('-', '/')} – ${META.liveWindowEnd.replace('-', '/')}`
        : '';
      els.footerDataInfo.innerHTML = `<strong>資料來源：</strong>臺灣證券交易所（TWSE）、行政院主計總處總體統計資料庫（CPI ${cMonth}，${cBase}）｜歷史樣本：${startFmt} – ${endFmt}（N = ${META.validCount} 月，雙重滯後無前視${winStr}）`;
    }
  }

  function applyMarketPayload(payload, isLive) {
    if (!payload || !payload.taiex) return;
    state.baseTaiex = Number(payload.taiex);
    state.liveChange = payload.change !== undefined && payload.change !== null ? Number(payload.change) : null;
    state.liveMarketLabel = payload.marketStatusLabel || null;
    if (payload.pe) {
      state.basePe = Number(payload.pe);
      state.baseEps = state.baseTaiex / state.basePe;
    } else {
      state.baseEps = META.lastEps;
      state.basePe = Number((state.baseTaiex / state.baseEps).toFixed(2));
    }
    if (payload.cpi) {
      state.baseCpi = Number(payload.cpi);
    }
    if (payload.cpiAtAnchor && Number(payload.cpiAtAnchor) > 0) {
      state.cpiAnchorRef = Number(payload.cpiAtAnchor);
    } else {
      state.cpiAnchorRef = META.lastCpi;
    }
    if (payload.cpiBaseLabel) {
      state.cpiBaseLabel = payload.cpiBaseLabel;
    }

    state.taiex = state.baseTaiex;
    state.pe = state.basePe;
    state.cpi = state.baseCpi;
    state.isLive = isLive;

    els.inputTaiex.value = state.taiex.toFixed(2);
    els.sliderTaiex.value = Math.min(65000, Math.max(12000, Math.round(state.taiex)));
    els.inputPe.value = state.pe.toFixed(2);
    els.sliderPe.value = Math.min(40, Math.max(8, state.pe));
    els.inputCpi.value = state.cpi.toFixed(2);
    els.sliderCpi.min = String(Math.floor(state.cpi - 15));
    els.sliderCpi.max = String(Math.ceil(state.cpi + 25));
    els.sliderCpi.value = state.cpi.toFixed(2);

    if (payload.peSource === 'monthly_report_scaled') {
      const rm = payload.peReportMonth || META.lastMonth;
      els.peSourceTag.textContent = `依 ${rm} 月報 EPS 推估`;
    } else if (payload.peSource === 'twse_mcap_weighted') {
      els.peSourceTag.textContent = '證交所市值加權 P/E';
    } else if (payload.peSource === 'implied_from_ttm_eps') {
      els.peSourceTag.textContent = '依最新 EPS 推算 (可手動覆寫)';
    } else {
      els.peSourceTag.textContent = `歷史中位數 ${META.peQuantiles.p50.toFixed(1)}x`;
    }

    applyDynamicMetaLabels(payload.cpiMonth, payload.cpiBaseLabel);

    // Reset quick-shock pills back to "當下"
    document.querySelectorAll('.pill-btn').forEach((b) => {
      b.classList.toggle('pill-active', b.dataset.shock === '0');
    });

    // Visual flash feedback on TAIEX & P/E inputs so user clearly sees the sync update
    [els.inputTaiex.parentElement, els.inputPe.parentElement].forEach((box) => {
      if (!box) return;
      box.classList.remove('input-flash');
      void box.offsetWidth;
      box.classList.add('input-flash');
    });

    const label = payload.sourceLabel || (isLive ? `證交所即時 (${payload.date})` : `基準月報 (${META.lastMonth})`);
    setSyncStatus(isLive ? 'live' : 'baseline', label);
    updateUI();
  }

  let cooldownTimer = null;
  const SYNC_BTN_DEFAULT_HTML = els.btnSyncLive.innerHTML;

  function startSyncCooldown(seconds = 15) {
    clearInterval(cooldownTimer);
    let left = seconds;
    els.btnSyncLive.disabled = true;
    els.btnSyncLive.textContent = `已同步 (${left}s)`;
    cooldownTimer = setInterval(() => {
      left -= 1;
      if (left <= 0) {
        clearInterval(cooldownTimer);
        els.btnSyncLive.disabled = false;
        els.btnSyncLive.innerHTML = SYNC_BTN_DEFAULT_HTML;
      } else {
        els.btnSyncLive.textContent = `已同步 (${left}s)`;
      }
    }, 1000);
  }

  async function fetchCachedCpi(anchorMonth) {
    const cacheKey = `taiex_cpi_v1_${anchorMonth}`;
    try {
      const cached = sessionStorage.getItem(cacheKey);
      if (cached) return JSON.parse(cached);
    } catch (_) {
      // sessionStorage unavailable
    }
    try {
      const res = await fetch(`/api/cpi?anchorMonth=${encodeURIComponent(anchorMonth)}`);
      if (res.ok) {
        const json = await res.json();
        if (json && json.cpi) {
          try {
            sessionStorage.setItem(cacheKey, JSON.stringify(json));
          } catch (_) {}
          return json;
        }
      }
    } catch (_) {
      // Ignore; fallback will supply CPI
    }
    return null;
  }

  async function syncLiveData(userTriggered = false) {
    els.btnSyncLive.disabled = true;
    if (userTriggered) {
      setSyncStatus('idle', '正在同步最新行情…');
    }

    const embeddedLive = window.TAIEX_LIVE_LATEST || DATA.liveLatest || {};
    const reportEps = embeddedLive.peReportEps || META.lastEps || 1914.74;
    const reportMonth = embeddedLive.peReportMonth || META.lastMonth || '2026-10';
    const anchorMonth = META.cpiLatestMonth || META.lastMonth || '2026-10';

    // 1. Primary: Vercel decoupled intraday /api/quote (60s Edge CDN) + /api/cpi (24h Edge CDN)
    try {
      const quoteUrl = `/api/quote?reportEps=${encodeURIComponent(reportEps)}&reportMonth=${encodeURIComponent(reportMonth)}`;
      const [quoteRes, cpiData] = await Promise.all([
        fetch(quoteUrl, { cache: 'no-cache' }),
        fetchCachedCpi(anchorMonth)
      ]);
      if (quoteRes.ok) {
        const quote = await quoteRes.json();
        if (quote && quote.taiex) {
          const cpiVal = cpiData?.cpi || embeddedLive.cpi || META.lastCpi;
          const cpiMonth = cpiData?.cpiMonth || embeddedLive.cpiMonth || META.cpiLatestMonth || META.lastMonth;
          const cpiBaseLabel = cpiData?.cpiBaseLabel || embeddedLive.cpiBaseLabel || META.cpiBaseLabel;
          const cpiAtAnchor = cpiData?.cpiAtAnchor || META.lastCpi;
          const marketLabel = quote.marketStatusLabel || (quote.isIntraday ? `盤中即時 ${quote.time || ''}` : `已收盤 ${quote.date}`);
          const merged = {
            ...quote,
            cpi: cpiVal,
            cpiMonth,
            cpiBaseLabel,
            cpiAtAnchor,
            sourceLabel: `${marketLabel}｜CPI ${cpiMonth}`
          };
          applyMarketPayload(merged, true);
          if (userTriggered) startSyncCooldown(15);
          else els.btnSyncLive.disabled = false;
          return;
        }
      }
    } catch (_) {
      // Fallback to /api/twse or static JSON
    }

    // 2. Fallback: Legacy combined /api/twse
    try {
      const res = await fetch(`/api/twse?anchorMonth=${encodeURIComponent(anchorMonth)}`);
      if (res.ok) {
        const json = await res.json();
        if (json && json.taiex) {
          applyMarketPayload(json, true);
          if (userTriggered) startSyncCooldown(15);
          else els.btnSyncLive.disabled = false;
          return;
        }
      }
    } catch (_) {
      // Fallback to static live_latest.json
    }

    // 3. Fallback: GitHub Pages / static auto-updated JSON (data/live_latest.json)
    try {
      const res = await fetch('data/live_latest.json', { cache: 'no-store' });
      if (res.ok) {
        const json = await res.json();
        if (json && json.taiex) {
          const isLive =
            json.source === 'twse_dgbas_live' ||
            json.source === 'twse_openapi' ||
            json.source === 'twse_live';
          applyMarketPayload(json, isLive);
          if (userTriggered) startSyncCooldown(15);
          else els.btnSyncLive.disabled = false;
          return;
        }
      }
    } catch (_) {
      // Fallback to embedded snapshot
    }

    // 4. Fallback: Embedded live snapshot (works even via file:// offline!)
    if (embeddedLive && embeddedLive.taiex) {
      const isLive =
        embeddedLive.source === 'twse_dgbas_live' ||
        embeddedLive.source === 'twse_openapi' ||
        embeddedLive.source === 'twse_live';
      applyMarketPayload(embeddedLive, isLive);
    } else {
      setSyncStatus('baseline', `內建基準 (${META.lastMonth})`);
      updateUI();
    }
    if (userTriggered) startSyncCooldown(15);
    else els.btnSyncLive.disabled = false;
  }

  els.btnSyncLive.addEventListener('click', () => syncLiveData(true));

  // =========================================================================
  // QR Code Modal
  // =========================================================================
  els.btnQrModal.addEventListener('click', () => {
    const url = window.location.href;
    els.qrUrlInput.value = url;
    els.qrImage.src = `https://api.qrserver.com/v1/create-qr-code/?size=210x210&margin=6&data=${encodeURIComponent(url)}`;
    els.qrModal.classList.remove('hidden');
  });

  els.btnCloseQr.addEventListener('click', () => els.qrModal.classList.add('hidden'));
  els.qrModal.addEventListener('click', (e) => {
    if (e.target === els.qrModal) els.qrModal.classList.add('hidden');
  });

  els.btnCopyUrl.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(els.qrUrlInput.value);
      els.btnCopyUrl.textContent = '已複製！';
      setTimeout(() => (els.btnCopyUrl.textContent = '複製網址'), 1600);
    } catch (_) {
      els.qrUrlInput.select();
      document.execCommand('copy');
    }
  });

  // Resize handler
  let resizeTimer = null;
  window.addEventListener('resize', () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => {
      if (currentMetrics) {
        drawQuadrantChart(currentMetrics);
        if (state.activeTab === 'history') drawHistoryChart(currentMetrics);
      }
    }, 100);
  });

  // Initial render from embedded real market snapshot (zero flash), then attempt live network sync
  const initialLive = window.TAIEX_LIVE_LATEST || DATA.liveLatest;
  if (initialLive && initialLive.taiex) {
    const isLive =
      initialLive.source === 'twse_dgbas_live' ||
      initialLive.source === 'twse_openapi' ||
      initialLive.source === 'twse_live';
    applyMarketPayload(initialLive, isLive);
  } else {
    applyDynamicMetaLabels(META.cpiLatestMonth, META.cpiBaseLabel);
    updateUI();
  }
  syncLiveData(false);
})();
