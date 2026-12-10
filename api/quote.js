// Vercel Serverless Function: GET /api/quote
// Ultra-lightweight intraday TAIEX quote endpoint with Vercel Edge CDN caching:
// - Trading hours (Mon-Fri 08:55-13:40 Asia/Taipei): s-maxage=60 (max 1 upstream call/min globally!)
// - Non-trading hours / weekends: s-maxage=3600
// Upstream failover chain:
//   1. TWSE Official Intraday MIS (tse_t00.tw, 5-sec real-time, 3.5s timeout)
//   2. Yahoo Finance (^TWII, cloud-friendly intraday backup)
//   3. TWSE OpenAPI FMTQIK (official closing fallback)

const DEFAULT_REPORT_MONTH = '2026-11';
const DEFAULT_REPORT_EPS = 2040.62; // Official TWSE 2026-11 index02 monthly report (40873.67 / 20.03)

const HEADERS = {
  'User-Agent': 'Mozilla/5.0 (compatible; TAIEX-CAPE-Calculator/3.0)',
  Accept: 'application/json, */*'
};

function getTaiwanNow() {
  // Shift UTC by +8 hours for deterministic Taiwan calendar/clock checks
  const nowUtc = new Date();
  return new Date(nowUtc.getTime() + 8 * 60 * 60 * 1000);
}

function isTaiwanTradingHours() {
  const tw = getTaiwanNow();
  const day = tw.getUTCDay(); // 0=Sun, 6=Sat
  if (day === 0 || day === 6) return false;
  const mins = tw.getUTCHours() * 60 + tw.getUTCMinutes();
  // 08:55 (535) to 13:40 (820)
  return mins >= 535 && mins <= 820;
}

function formatTwTimestamp(unixSec) {
  const tw = new Date(unixSec * 1000 + 8 * 60 * 60 * 1000);
  const y = tw.getUTCFullYear();
  const m = String(tw.getUTCMonth() + 1).padStart(2, '0');
  const d = String(tw.getUTCDate()).padStart(2, '0');
  const hh = String(tw.getUTCHours()).padStart(2, '0');
  const mm = String(tw.getUTCMinutes()).padStart(2, '0');
  return { date: `${y}-${m}-${d}`, time: `${hh}:${mm}` };
}

function parseRocDate(rocStr) {
  const clean = String(rocStr || '').trim();
  const parts = clean.split('/');
  if (parts.length === 3) {
    return `${parseInt(parts[0], 10) + 1911}-${parts[1].padStart(2, '0')}-${parts[2].padStart(2, '0')}`;
  }
  if (/^\d{7}$/.test(clean)) {
    return `${parseInt(clean.slice(0, 3), 10) + 1911}-${clean.slice(3, 5)}-${clean.slice(5, 7)}`;
  }
  return clean;
}

async function fetchJsonWithTimeout(url, timeoutMs = 6000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { headers: HEADERS, signal: controller.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

// Source 1: Official TWSE Intraday MIS (tse_t00.tw)
async function fetchTwseMisIntraday() {
  const url = 'https://mis.twse.com.tw/stock/api/getStockInfo.jsp?ex_ch=tse_t00.tw&json=1&delay=0';
  const data = await fetchJsonWithTimeout(url, 3500);
  const item = data?.msgArray?.[0];
  if (!item) throw new Error('Empty MIS msgArray');

  const rawPrice = item.z && item.z !== '-' ? item.z : item.y;
  const taiex = parseFloat(String(rawPrice || '').replace(/,/g, ''));
  const prevClose = parseFloat(String(item.y || '').replace(/,/g, ''));
  if (!Number.isFinite(taiex) || taiex <= 0) throw new Error('Invalid MIS price');

  const rawDate = String(item.d || '');
  const dateStr =
    rawDate.length === 8
      ? `${rawDate.slice(0, 4)}-${rawDate.slice(4, 6)}-${rawDate.slice(6, 8)}`
      : formatTwTimestamp(Date.now() / 1000).date;
  const timeStr = String(item.t || '').slice(0, 5) || '';
  const change = Number.isFinite(prevClose) ? Number((taiex - prevClose).toFixed(2)) : null;

  return {
    provider: 'twse_mis',
    taiex: Number(taiex.toFixed(2)),
    prevClose: Number.isFinite(prevClose) ? Number(prevClose.toFixed(2)) : null,
    change,
    date: dateStr,
    time: timeStr,
    isIntraday: isTaiwanTradingHours() && item.z && item.z !== '-'
  };
}

// Source 2: Yahoo Finance (^TWII)
async function fetchYahooTwii() {
  const url = 'https://query1.finance.yahoo.com/v8/finance/chart/%5ETWII?interval=1m&range=1d';
  const data = await fetchJsonWithTimeout(url, 6000);
  const meta = data?.chart?.result?.[0]?.meta;
  if (!meta) throw new Error('Empty Yahoo chart meta');

  const taiex = Number(meta.regularMarketPrice);
  const prevClose = Number(meta.chartPreviousClose || meta.previousClose);
  if (!Number.isFinite(taiex) || taiex <= 0) throw new Error('Invalid Yahoo price');

  const ts = meta.regularMarketTime
    ? formatTwTimestamp(meta.regularMarketTime)
    : formatTwTimestamp(Date.now() / 1000);
  const change = Number.isFinite(prevClose) ? Number((taiex - prevClose).toFixed(2)) : null;

  return {
    provider: 'yahoo_twii',
    taiex: Number(taiex.toFixed(2)),
    prevClose: Number.isFinite(prevClose) ? Number(prevClose.toFixed(2)) : null,
    change,
    date: ts.date,
    time: ts.time,
    isIntraday: isTaiwanTradingHours()
  };
}

// Source 3: Official TWSE OpenAPI Closing (FMTQIK)
async function fetchTwseFmtqikClose() {
  const rows = await fetchJsonWithTimeout('https://openapi.twse.com.tw/v1/exchangeReport/FMTQIK', 6000);
  if (!Array.isArray(rows) || rows.length === 0) throw new Error('Empty FMTQIK');
  const latest = rows[rows.length - 1];
  const taiex = parseFloat(String(latest.TAIEX || '').replace(/,/g, ''));
  if (!Number.isFinite(taiex) || taiex <= 0) throw new Error('Invalid FMTQIK price');
  return {
    provider: 'twse_fmtqik',
    taiex: Number(taiex.toFixed(2)),
    prevClose: null,
    change: latest.Change ? parseFloat(String(latest.Change).replace(/,/g, '')) : null,
    date: parseRocDate(latest.Date),
    time: '13:30',
    isIntraday: false
  };
}

module.exports = async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');

  // Dynamic Edge CDN Cache TTL:
  // 60s during Taiwan trading hours (max 1 upstream request/min regardless of audience size!)
  // 3600s outside trading hours & weekends
  const tradingNow = isTaiwanTradingHours();
  if (tradingNow) {
    res.setHeader('Cache-Control', 'public, s-maxage=60, stale-while-revalidate=300');
  } else {
    res.setHeader('Cache-Control', 'public, s-maxage=3600, stale-while-revalidate=7200');
  }

  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }

  // Optional reportEps / reportMonth from frontend META (keeps 10-year rolling sync!)
  const qEps = parseFloat(req.query?.reportEps);
  const reportEps = Number.isFinite(qEps) && qEps > 100 && qEps < 50000 ? qEps : DEFAULT_REPORT_EPS;
  const reportMonth =
    typeof req.query?.reportMonth === 'string' && /^\d{4}-\d{2}$/.test(req.query.reportMonth)
      ? req.query.reportMonth
      : DEFAULT_REPORT_MONTH;

  let quote = null;
  const errors = [];

  for (const fn of [fetchTwseMisIntraday, fetchYahooTwii, fetchTwseFmtqikClose]) {
    try {
      quote = await fn();
      break;
    } catch (err) {
      errors.push(`${fn.name}: ${err.message}`);
    }
  }

  if (!quote) {
    return res.status(502).json({
      error: 'All quote providers failed',
      details: errors
    });
  }

  const pe = Number((quote.taiex / reportEps).toFixed(2));
  const marketStatusLabel = quote.isIntraday
    ? `盤中即時 ${quote.time || ''}`.trim()
    : `已收盤 ${quote.date}`;

  return res.status(200).json({
    source: quote.isIntraday ? 'intraday_live' : 'twse_close_live',
    provider: quote.provider,
    isIntraday: quote.isIntraday,
    marketStatusLabel,
    date: quote.date,
    time: quote.time,
    taiex: quote.taiex,
    prevClose: quote.prevClose,
    change: quote.change,
    pe,
    peSource: 'monthly_report_scaled',
    peReportMonth: reportMonth,
    peReportEps: Number(reportEps.toFixed(2)),
    cacheTtlSeconds: tradingNow ? 60 : 3600,
    updatedAt: new Date().toISOString()
  });
};
