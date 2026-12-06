// Vercel Serverless Function: GET /api/twse
// Fetches BOTH:
// 1. Live TAIEX closing index from TWSE OpenAPI (FMTQIK)
//    -> Estimates current P/E consistently via latest official TWSE monthly report EPS
// 2. Latest official monthly CPI & base year from Taiwan DGBAS (data.gov.tw dataset 6019)

const LATEST_REPORT_MONTH = '2026-10';
const LATEST_REPORT_EPS = 1914.74; // Official TWSE monthly report implied TTM EPS (47715.27 / 24.92)
const FALLBACK_CPI = 112.9;
const FALLBACK_CPI_MONTH = '2026-10';
const DGBAS_META_URL = 'https://data.gov.tw/api/v2/rest/dataset/6019';
const DGBAS_XML_FALLBACK = 'https://ws.dgbas.gov.tw/001/Upload/461/relfile/11525/230555/pr0101a1m.xml';

const HEADERS = {
  'User-Agent': 'TAIEX-CAPE-Calculator/2.1',
  Accept: 'application/json, application/xml, text/xml, */*'
};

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

async function fetchJson(url) {
  const r = await fetch(url, { headers: HEADERS });
  if (!r.ok) throw new Error(`HTTP ${r.status} for ${url}`);
  return r.json();
}

async function fetchLatestDgbasCpi(anchorMonth) {
  let xmlUrl = DGBAS_XML_FALLBACK;
  try {
    const meta = await fetchJson(DGBAS_META_URL);
    const dists = meta?.result?.distribution || [];
    const xmlDist = dists.find(
      (d) =>
        String(d.resourceFormat || '').toUpperCase().includes('XML') ||
        String(d.resourceDownloadUrl || '').toLowerCase().endsWith('.xml')
    );
    if (xmlDist?.resourceDownloadUrl) xmlUrl = xmlDist.resourceDownloadUrl;
  } catch (_) {
    // Use fallback URL
  }

  const res = await fetch(xmlUrl, { headers: HEADERS });
  if (!res.ok) throw new Error(`DGBAS XML HTTP ${res.status}`);
  const xmlText = await res.text();

  const obsRegex =
    /<Obs>\s*<Item>(總指數[^<]*)<\/Item>\s*<TIME_PERIOD>(\d{4})M(\d{2})<\/TIME_PERIOD>\s*<FREQ>M<\/FREQ>\s*<TYPE>原始值<\/TYPE>\s*<Item_VALUE>([^<]+)<\/Item_VALUE>\s*<\/Obs>/g;

  let latestYm = null;
  let latestVal = null;
  let anchorVal = null;
  let baseLabel = '指數基期：民國110年=100';
  let match;

  while ((match = obsRegex.exec(xmlText)) !== null) {
    const item = match[1];
    const ym = `${match[2]}-${match[3]}`;
    const val = parseFloat(match[4]);
    if (!Number.isFinite(val)) continue;
    if (anchorMonth && ym === anchorMonth) {
      anchorVal = Number(val.toFixed(2));
    }
    if (!latestYm || ym > latestYm) {
      latestYm = ym;
      latestVal = Number(val.toFixed(2));
      const bm = item.match(/[（(]([^）)]+)[）)]/);
      if (bm) baseLabel = bm[1].trim();
    }
  }

  if (!latestYm || latestVal === null) {
    throw new Error('No 總指數 CPI entries parsed');
  }
  return {
    cpi: latestVal,
    cpiMonth: latestYm,
    cpiBaseLabel: baseLabel,
    cpiAnchorMonth: anchorMonth || FALLBACK_CPI_MONTH,
    cpiAtAnchor: anchorVal
  };
}

module.exports = async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
  res.setHeader('Cache-Control', 's-maxage=1800, stale-while-revalidate=3600');

  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }

  const anchorMonth =
    (req.query && typeof req.query.anchorMonth === 'string' && /^\d{4}-\d{2}$/.test(req.query.anchorMonth))
      ? req.query.anchorMonth
      : FALLBACK_CPI_MONTH;

  try {
    const [fmtqikResult, cpiResult] = await Promise.allSettled([
      fetchJson('https://openapi.twse.com.tw/v1/exchangeReport/FMTQIK'),
      fetchLatestDgbasCpi(anchorMonth)
    ]);

    if (fmtqikResult.status !== 'fulfilled' || !Array.isArray(fmtqikResult.value) || fmtqikResult.value.length === 0) {
      throw new Error('Failed to fetch TWSE FMTQIK');
    }

    const latest = fmtqikResult.value[fmtqikResult.value.length - 1];
    const taiex = parseFloat(String(latest.TAIEX || '').replace(/,/g, ''));
    if (!Number.isFinite(taiex) || taiex <= 0) {
      throw new Error(`Invalid TAIEX value: ${latest.TAIEX}`);
    }

    const dateStr = parseRocDate(latest.Date);
    const pe = Number((taiex / LATEST_REPORT_EPS).toFixed(2));

    const cpiInfo = cpiResult.status === 'fulfilled' ? cpiResult.value : null;
    const cpi = cpiInfo ? cpiInfo.cpi : FALLBACK_CPI;
    const cpiMonth = cpiInfo ? cpiInfo.cpiMonth : FALLBACK_CPI_MONTH;
    const cpiBaseLabel = cpiInfo ? cpiInfo.cpiBaseLabel : '指數基期：民國110年=100';

    return res.status(200).json({
      source: 'twse_dgbas_live',
      sourceLabel: `證交所 ${dateStr}｜主計總處CPI ${cpiMonth}`,
      date: dateStr,
      taiex: Number(taiex.toFixed(2)),
      change: latest.Change || null,
      pe,
      peSource: 'monthly_report_scaled',
      peReportMonth: LATEST_REPORT_MONTH,
      peReportEps: LATEST_REPORT_EPS,
      cpi,
      cpiMonth,
      cpiBaseLabel,
      cpiAnchorMonth: cpiInfo ? cpiInfo.cpiAnchorMonth : anchorMonth,
      cpiAtAnchor: cpiInfo && cpiInfo.cpiAtAnchor ? cpiInfo.cpiAtAnchor : FALLBACK_CPI,
      updatedAt: new Date().toISOString()
    });
  } catch (err) {
    return res.status(502).json({
      error: 'Unable to fetch live TWSE / DGBAS data',
      detail: err.message
    });
  }
};
