// Vercel Serverless Function: GET /api/cpi?anchorMonth=YYYY-MM
// Dedicated Taiwan DGBAS CPI endpoint with 24-hour Edge CDN cache (s-maxage=86400).
// Decoupled from /api/quote so intraday refreshes never re-download the DGBAS XML.

const FALLBACK_CPI = 112.9;
const FALLBACK_CPI_MONTH = '2026-10';
const DGBAS_META_URL = 'https://data.gov.tw/api/v2/rest/dataset/6019';
const DGBAS_XML_FALLBACK = 'https://ws.dgbas.gov.tw/001/Upload/461/relfile/11525/230555/pr0101a1m.xml';

const HEADERS = {
  'User-Agent': 'TAIEX-CAPE-Calculator/3.0',
  Accept: 'application/json, application/xml, text/xml, */*'
};

async function fetchLatestDgbasCpi(anchorMonth) {
  let xmlUrl = DGBAS_XML_FALLBACK;
  try {
    const r = await fetch(DGBAS_META_URL, { headers: HEADERS });
    if (r.ok) {
      const meta = await r.json();
      const dists = meta?.result?.distribution || [];
      const xmlDist = dists.find(
        (d) =>
          String(d.resourceFormat || '').toUpperCase().includes('XML') ||
          String(d.resourceDownloadUrl || '').toLowerCase().endsWith('.xml')
      );
      if (xmlDist?.resourceDownloadUrl) xmlUrl = xmlDist.resourceDownloadUrl;
    }
  } catch (_) {
    // Fallback URL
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
    cpiAtAnchor: anchorVal || FALLBACK_CPI
  };
}

module.exports = async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
  // 24-hour Edge CDN Cache (CPI only publishes once a month!)
  res.setHeader('Cache-Control', 'public, s-maxage=86400, stale-while-revalidate=172800');

  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }

  const anchorMonth =
    typeof req.query?.anchorMonth === 'string' && /^\d{4}-\d{2}$/.test(req.query.anchorMonth)
      ? req.query.anchorMonth
      : FALLBACK_CPI_MONTH;

  try {
    const cpiInfo = await fetchLatestDgbasCpi(anchorMonth);
    return res.status(200).json({
      source: 'dgbas_opendata',
      ...cpiInfo,
      updatedAt: new Date().toISOString()
    });
  } catch (err) {
    return res.status(200).json({
      source: 'dgbas_fallback',
      cpi: FALLBACK_CPI,
      cpiMonth: FALLBACK_CPI_MONTH,
      cpiBaseLabel: '指數基期：民國110年=100',
      cpiAnchorMonth: anchorMonth,
      cpiAtAnchor: FALLBACK_CPI,
      warning: err.message,
      updatedAt: new Date().toISOString()
    });
  }
};
