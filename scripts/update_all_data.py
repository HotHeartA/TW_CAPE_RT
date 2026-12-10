#!/usr/bin/env python3
"""
10-Year+ Autonomous Data Pipeline for TAIEX P/E & CAPE Calculator
=================================================================
Zero external dependencies (Python 3 standard library only).

1. Fetches official monthly CPI (1981M01 -> present) from Taiwan DGBAS
   via data.gov.tw dataset 6019 (消費者物價基本分類指數, pr0101a1m.xml).
   Automatically aligns ALL historical CPI rows whenever DGBAS rebases CPI
   (e.g., ROC 110=100 -> 111/112/113/115/120=100) with chain-link safeguard.
2. Fetches official TWSE monthly reports (證券市場統計概要與市場總市值、
   投資報酬率、本益比、殖利率一覽表, index02 -> C02001.zip / .xls) from
   ROC 115-11 (2026-11) onwards using a built-in pure-Python OLE2/BIFF8
   parser. Extracts exact official TAIEX Average, P/E, Dividend Yield, P/B,
   and implied TTM EPS, and also refreshes revised prior months.
3. Fetches latest daily TAIEX close from TWSE OpenAPI (FMTQIK) and scales
   current P/E consistently from the latest official monthly report EPS.
4. Recomputes the full rolling 120-month double-lagged no-lookahead 10Y
   real average EPS, CAPE, expanding quantiles (P25/P50/P75), and forward
   returns, then regenerates:
     - data/monthly_history.json
     - data/taiex_cape_data.json
     - data/taiex_cape_data.js
     - data/live_latest.json
"""

import io
import json
import os
import re
import struct
import urllib.request
import xml.etree.ElementTree as ET
import zipfile
from datetime import datetime, timezone, timedelta

TZ_TW = timezone(timedelta(hours=8))

DGBAS_DATASET_META_URL = "https://data.gov.tw/api/v2/rest/dataset/6019"
DGBAS_XML_FALLBACK_URL = "https://ws.dgbas.gov.tw/001/Upload/461/relfile/11525/230555/pr0101a1m.xml"

TWSE_INDEX02_LIST_URL = "https://www.twse.com.tw/rwd/zh/statistics/download?type=02&date={year}0101&response=json"
TWSE_STATIC_HOST = "https://www.twse.com.tw"
TWSE_FMTQIK_OPENAPI = "https://openapi.twse.com.tw/v1/exchangeReport/FMTQIK"
TWSE_FMTQIK_MONTHLY = "https://www.twse.com.tw/rwd/zh/afterTrading/FMTQIK?response=json&date={yyyymm}01"

HEADERS = {
    "User-Agent": "TAIEX-CAPE-Autonomous-Updater/3.0",
    "Accept": "application/json, application/xml, text/xml, */*",
}

BASE_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DATA_DIR = os.path.join(BASE_DIR, "data")
HISTORY_PATH = os.path.join(DATA_DIR, "monthly_history.json")
CAPE_JSON_PATH = os.path.join(DATA_DIR, "taiex_cape_data.json")
CAPE_JS_PATH = os.path.join(DATA_DIR, "taiex_cape_data.js")
LIVE_JSON_PATH = os.path.join(DATA_DIR, "live_latest.json")

REGRESSION_PARAMS = {
    "intercept": 93.91,
    "coefLnCape": -18.42,
    "coefLnPe": -10.28,
    "r2": 0.498,
    "adjR2": 0.483,
    "rmse": 2.38,
    "vif": 1.01,
    "n": 70,
    "inSampleCapeMax": 25.9,
}


def http_get_bytes(url: str, timeout: int = 25) -> bytes:
    req = urllib.request.Request(url, headers=HEADERS)
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return resp.read()


def http_get_text(url: str, timeout: int = 25) -> str:
    return http_get_bytes(url, timeout=timeout).decode("utf-8", errors="replace")


def http_get_json(url: str, timeout: int = 25):
    return json.loads(http_get_text(url, timeout=timeout))


def parse_roc_date(roc_str: str) -> str:
    s = str(roc_str or "").strip()
    if "/" in s:
        y, m, d = s.split("/")
        return f"{int(y) + 1911}-{m.zfill(2)}-{d.zfill(2)}"
    if len(s) == 7 and s.isdigit():
        return f"{int(s[:3]) + 1911}-{s[3:5]}-{s[5:7]}"
    return s


def next_ym(ym: str) -> str:
    y, m = map(int, ym.split("-"))
    m += 1
    if m > 12:
        y += 1
        m = 1
    return f"{y:04d}-{m:02d}"


def quantile(sorted_arr, p: float) -> float:
    k = (len(sorted_arr) - 1) * p
    f = int(k)
    c = min(f + 1, len(sorted_arr) - 1)
    return round(sorted_arr[f] + (sorted_arr[c] - sorted_arr[f]) * (k - f), 2)


# =============================================================================
# Pure-Python OLE2 + BIFF8 (.xls) Reader for TWSE C02001 Monthly Reports
# =============================================================================
def _decode_rk(rk: int) -> float:
    if rk & 2:
        val = struct.unpack("<i", struct.pack("<I", rk))[0] >> 2
    else:
        val = struct.unpack("<d", struct.pack("<II", 0, rk & 0xFFFFFFFC))[0]
    return val / 100.0 if (rk & 1) else float(val)


def _read_xls_sheet0_cells(xls_bytes: bytes):
    sector_size = 1 << struct.unpack_from("<H", xls_bytes, 30)[0]
    dir_start = struct.unpack_from("<I", xls_bytes, 48)[0]
    difat_start = struct.unpack_from("<I", xls_bytes, 68)[0]

    def sec_off(s):
        return (s + 1) * sector_size

    fat_sectors = [x for x in struct.unpack_from("<109I", xls_bytes, 76) if x < 0xFFFFFFFC]
    cur = difat_start
    while cur < 0xFFFFFFFC:
        vals = struct.unpack_from(f"<{sector_size // 4}I", xls_bytes, sec_off(cur))
        fat_sectors.extend(x for x in vals[:-1] if x < 0xFFFFFFFC)
        cur = vals[-1]

    fat = []
    for s in fat_sectors:
        fat.extend(struct.unpack_from(f"<{sector_size // 4}I", xls_bytes, sec_off(s)))

    def read_chain(start):
        out = bytearray()
        s = start
        seen = set()
        while s < 0xFFFFFFFC and s not in seen:
            seen.add(s)
            out.extend(xls_bytes[sec_off(s) : sec_off(s) + sector_size])
            s = fat[s]
        return bytes(out)

    dir_bytes = read_chain(dir_start)
    wb = None
    for i in range(0, len(dir_bytes), 128):
        entry = dir_bytes[i : i + 128]
        nlen = struct.unpack_from("<H", entry, 64)[0]
        if nlen < 2:
            continue
        name = entry[: nlen - 2].decode("utf-16le", errors="ignore")
        if name in ("Workbook", "Book"):
            start_sec = struct.unpack_from("<I", entry, 116)[0]
            size = struct.unpack_from("<I", entry, 120)[0]
            wb = read_chain(start_sec)[:size]
            break

    if wb is None:
        raise RuntimeError("Workbook stream not found in .xls")

    pos = 0
    recs = []
    while pos + 4 <= len(wb):
        rid, rl = struct.unpack_from("<HH", wb, pos)
        recs.append((rid, wb[pos + 4 : pos + 4 + rl]))
        pos += 4 + rl

    # Parse Shared String Table (SST)
    sst = []
    for i, (rid, pl) in enumerate(recs):
        if rid == 0x00FC:
            chunks = [pl]
            j = i + 1
            while j < len(recs) and recs[j][0] == 0x003C:
                chunks.append(recs[j][1])
                j += 1
            ci, cp = 0, 8
            total_unique = struct.unpack_from("<I", chunks[0], 4)[0]

            def rb(n):
                nonlocal ci, cp
                out = bytearray()
                while len(out) < n:
                    take = min(n - len(out), len(chunks[ci]) - cp)
                    out.extend(chunks[ci][cp : cp + take])
                    cp += take
                    if cp >= len(chunks[ci]) and len(out) < n:
                        ci += 1
                        cp = 0
                return bytes(out)

            def rc(n, is16):
                nonlocal ci, cp
                out = []
                rem = n
                while rem > 0:
                    if cp >= len(chunks[ci]):
                        ci += 1
                        is16 = bool(chunks[ci][0] & 1)
                        cp = 1
                    bpc = 2 if is16 else 1
                    take = min(rem, (len(chunks[ci]) - cp) // bpc)
                    out.append(chunks[ci][cp : cp + take * bpc].decode("utf-16le" if is16 else "latin1", errors="replace"))
                    cp += take * bpc
                    rem -= take
                return "".join(out)

            for _ in range(total_unique):
                if cp >= len(chunks[ci]):
                    ci += 1
                    cp = 0
                cch = struct.unpack_from("<H", rb(2), 0)[0]
                flags = rb(1)[0]
                rt = struct.unpack_from("<H", rb(2), 0)[0] if (flags & 8) else 0
                ext = struct.unpack_from("<I", rb(4), 0)[0] if (flags & 4) else 0
                sst.append(rc(cch, bool(flags & 1)))
                if rt:
                    rb(rt * 4)
                if ext:
                    rb(ext)
            break

    # Extract Sheet 0 cells
    cells = {}
    in_s0 = False
    sheet_count = 0
    for rid, pl in recs:
        if rid == 0x0809 and len(pl) >= 4 and struct.unpack_from("<H", pl, 2)[0] == 0x0010:
            sheet_count += 1
            in_s0 = sheet_count == 1
        elif not in_s0:
            continue
        elif rid == 0x00FD:
            r, c, _, idx = struct.unpack_from("<HHHI", pl, 0)
            cells[(r, c)] = sst[idx] if idx < len(sst) else ""
        elif rid == 0x0203:
            r, c, _ = struct.unpack_from("<HHH", pl, 0)
            cells[(r, c)] = struct.unpack_from("<d", pl, 6)[0]
        elif rid == 0x027E:
            r, c, _, rk = struct.unpack_from("<HHHI", pl, 0)
            cells[(r, c)] = _decode_rk(rk)
        elif rid == 0x00BD:
            r, c1 = struct.unpack_from("<HH", pl, 0)
            c2 = struct.unpack_from("<H", pl, len(pl) - 2)[0]
            for k, c in enumerate(range(c1, c2 + 1)):
                cells[(r, c)] = _decode_rk(struct.unpack_from("<I", pl, 4 + k * 6 + 2)[0])
        elif rid == 0x0006:
            r, c = struct.unpack_from("<HH", pl, 0)
            if not (pl[12] == 0xFF and pl[13] == 0xFF):
                cells[(r, c)] = struct.unpack_from("<d", pl, 6)[0]
    return cells


def _to_float(val):
    if isinstance(val, (int, float)):
        return float(val)
    s = str(val or "").replace(",", "").strip()
    try:
        return float(s)
    except ValueError:
        return None


def parse_c02001_zip(zip_bytes: bytes):
    """Parse Sheet 0 of TWSE C02001.zip -> dict of {'YYYY-MM': {price, pe, dy, pb, eps}}."""
    with zipfile.ZipFile(io.BytesIO(zip_bytes)) as z:
        xls_name = next((n for n in z.namelist() if n.lower().endswith(".xls")), z.namelist()[0])
        xls_bytes = z.read(xls_name)

    cells = _read_xls_sheet0_cells(xls_bytes)
    if not cells:
        return {}

    max_r = max(r for r, _ in cells)
    parsed = {}
    current_roc_year = None

    for r in range(13, max_r + 1):
        label = str(cells.get((r, 0), "")).strip()
        if not label or "註" in label or "Note" in label:
            continue
        # Skip YTD summary rows like "115年(1-11)月" or annual rows like "114(2025)"
        if "(" in label or "（" in label:
            continue

        m_full = re.match(r"^(\d{2,3})\s*年\s*(\d{1,2})\s*月$", label)
        m_mon = re.match(r"^(\d{1,2})\s*月$", label)

        if m_full:
            current_roc_year = int(m_full.group(1))
            month_num = int(m_full.group(2))
        elif m_mon and current_roc_year is not None:
            month_num = int(m_mon.group(1))
        else:
            continue

        price = _to_float(cells.get((r, 9)))   # 發行量加權股價指數(平均)
        pe = _to_float(cells.get((r, 11)))     # 本益比 P/E
        dy = _to_float(cells.get((r, 12)))     # 殖利率 (%)
        pb = _to_float(cells.get((r, 13)))     # 股價淨值比 P/B

        if price and pe and price > 0 and pe > 0:
            ym = f"{current_roc_year + 1911:04d}-{month_num:02d}"
            parsed[ym] = {
                "price": round(price, 2),
                "pe": round(pe, 2),
                "dy": round(dy, 2) if dy is not None else None,
                "pb": round(pb, 2) if pb is not None else None,
                "eps": round(price / pe, 4),
            }
    return parsed


def fetch_twse_official_monthly_reports(start_year: int, end_year: int):
    """Fetch official TWSE index02 C02001.zip monthly reports for start_year..end_year."""
    all_months = {}
    for year in range(start_year, end_year + 1):
        try:
            list_url = TWSE_INDEX02_LIST_URL.format(year=year)
            doc = http_get_json(list_url, timeout=20)
            if doc.get("stat") != "OK" or not doc.get("data"):
                continue

            # Find row 0: 證券市場統計概要與市場總市值、投資報酬率、本益比、殖利率一覽表
            target_row = None
            for row in doc["data"]:
                if row and "本益比" in str(row[0]) and "統計概要" in str(row[0]):
                    target_row = row
                    break
            if not target_row:
                continue

            # Find the LATEST published month's ZIP in this year (it contains all months 1..M of that year!)
            latest_zip_path = None
            for col in target_row[1:13]:
                s = str(col or "")
                m = re.search(r"url=(/staticFiles/[^\s&]+_C02001\.zip)", s)
                if m:
                    latest_zip_path = m.group(1)

            if not latest_zip_path:
                continue

            zip_url = TWSE_STATIC_HOST + latest_zip_path
            print(f"[TWSE-INDEX02] Downloading {zip_url} ...")
            zip_bytes = http_get_bytes(zip_url, timeout=25)
            year_months = parse_c02001_zip(zip_bytes)
            all_months.update(year_months)
            print(f"[TWSE-INDEX02] Parsed {len(year_months)} official monthly rows for {year} (latest={max(year_months) if year_months else 'none'}).")
        except Exception as exc:
            print(f"[TWSE-INDEX02] Warning for year {year}: {exc}")
    return all_months


# =============================================================================
# 1. Fetch Official Monthly CPI from Taiwan DGBAS (總體統計資料庫 / Open Data)
# =============================================================================
def fetch_dgbas_cpi():
    xml_url = DGBAS_XML_FALLBACK_URL
    try:
        meta = http_get_json(DGBAS_DATASET_META_URL, timeout=15)
        dists = meta.get("result", {}).get("distribution", [])
        for d in dists:
            fmt = str(d.get("resourceFormat", "")).upper()
            dl = d.get("resourceDownloadUrl", "")
            if dl and ("XML" in fmt or dl.lower().endswith(".xml")):
                xml_url = dl
                break
    except Exception as exc:
        print(f"[DGBAS] Metadata lookup fallback ({exc}), using {xml_url}")

    print(f"[DGBAS] Fetching CPI XML from {xml_url} ...")
    raw_xml = http_get_text(xml_url, timeout=30)
    root = ET.fromstring(raw_xml)

    cpi_map = {}
    base_label = None

    for obs in root.findall("Obs"):
        item = (obs.findtext("Item") or "").strip()
        if not item.startswith("總指數"):
            continue
        obs_type = (obs.findtext("TYPE") or "").strip()
        freq = (obs.findtext("FREQ") or "").strip()
        if obs_type != "原始值" or freq != "M":
            continue

        val_str = (obs.findtext("Item_VALUE") or "").strip()
        period = (obs.findtext("TIME_PERIOD") or "").strip()
        if not val_str or not period:
            continue

        m = re.match(r"^(\d{4})M(\d{2})$", period)
        if not m:
            continue

        ym = f"{m.group(1)}-{m.group(2)}"
        try:
            cpi_map[ym] = round(float(val_str), 2)
        except ValueError:
            continue

        if base_label is None:
            bm = re.search(r"[（(]([^）)]+)[）)]", item)
            if bm:
                base_label = bm.group(1).strip()

    if not cpi_map:
        raise RuntimeError("Parsed 0 CPI observations from DGBAS XML")

    latest_ym = max(cpi_map.keys())
    return {
        "cpi_map": cpi_map,
        "latest_ym": latest_ym,
        "latest_cpi": cpi_map[latest_ym],
        "base_label": base_label or "指數基期：民國110年=100",
        "xml_url": xml_url,
    }


# =============================================================================
# 2. Fetch Live TAIEX from TWSE OpenAPI & Scale P/E from Latest Official Report EPS
# =============================================================================
def fetch_twse_live(latest_report_eps: float, latest_report_ym: str):
    print("[TWSE] Fetching daily TAIEX (FMTQIK) ...")
    fmtqik = http_get_json(TWSE_FMTQIK_OPENAPI, timeout=20)
    if not fmtqik:
        raise RuntimeError("Empty response from TWSE FMTQIK")

    latest = fmtqik[-1]
    taiex = float(str(latest.get("TAIEX", "")).replace(",", ""))
    date_str = parse_roc_date(latest.get("Date", ""))
    change_str = latest.get("Change")
    scaled_pe = round(taiex / latest_report_eps, 2)

    return {
        "date": date_str,
        "taiex": round(taiex, 2),
        "change": change_str,
        "pe": scaled_pe,
        "peSource": "monthly_report_scaled",
        "peReportMonth": latest_report_ym,
        "peReportEps": round(latest_report_eps, 2),
    }


def fetch_twse_monthly_avg_taiex(ym: str):
    yyyymm = ym.replace("-", "")
    url = TWSE_FMTQIK_MONTHLY.format(yyyymm=yyyymm)
    data = http_get_json(url, timeout=20)
    if data.get("stat") != "OK" or not data.get("data"):
        return None
    closes = []
    for row in data["data"]:
        try:
            closes.append(float(str(row[4]).replace(",", "")))
        except Exception:
            pass
    if not closes:
        return None
    return round(sum(closes) / len(closes), 2)


# =============================================================================
# 3. Rolling 120-Month Double-Lagged No-Lookahead CAPE Recomputation
# =============================================================================
def rebuild_series(history_months, cpi_base_label, dgbas_latest_ym, dgbas_latest_cpi):
    months = sorted(history_months, key=lambda r: r["ym"])
    n = len(months)

    def get_cpi(idx):
        for j in range(idx, -1, -1):
            if months[j].get("cpi") is not None:
                return months[j]["cpi"]
        return dgbas_latest_cpi

    valid_series = []
    for i in range(n):
        row = months[i]

        def fwd_cagr(years):
            target = i + years * 12
            if target < n and row["price"] and months[target]["price"]:
                ratio = months[target]["price"] / row["price"]
                return round((ratio ** (1.0 / years) - 1.0) * 100.0, 2)
            return row.get(f"ret{years}y")

        ret1y = fwd_cagr(1)
        ret3y = fwd_cagr(3)
        ret5y = fwd_cagr(5)
        ret10y = fwd_cagr(10)

        if i >= 120:
            ref_cpi = get_cpi(i - 1)
            real_eps_sum = sum(months[j]["eps"] * (ref_cpi / get_cpi(j)) for j in range(i - 120, i))
            avg_eps_10y_lag = real_eps_sum / 120.0
            cape_lag = row["price"] / avg_eps_10y_lag

            curr_cpi = get_cpi(i)
            real_eps_curr_sum = sum(months[j]["eps"] * (curr_cpi / get_cpi(j)) for j in range(i - 119, i + 1))
            avg_eps_10y_curr = real_eps_curr_sum / 120.0
            cape_curr = row["price"] / avg_eps_10y_curr

            valid_series.append({
                "ym": row["ym"],
                "price": round(row["price"], 2),
                "pe": round(row["pe"], 2),
                "dy": row.get("dy"),
                "pb": row.get("pb"),
                "eps": round(row["eps"], 2),
                "cpi": row.get("cpi") if row.get("cpi") is not None else ref_cpi,
                "avgEps10y": round(avg_eps_10y_curr, 2),
                "avgEps10yLag": round(avg_eps_10y_lag, 2),
                "capeLag": round(cape_lag, 2),
                "capeCurr": round(cape_curr, 2),
                "ret1y": ret1y,
                "ret3y": ret3y,
                "ret5y": ret5y,
                "ret10y": ret10y,
            })

    last120 = months[-120:]
    live_base_cpi = dgbas_latest_cpi
    live_avg_eps_10y = sum(
        r["eps"] * (live_base_cpi / (r["cpi"] if r["cpi"] is not None else live_base_cpi))
        for r in last120
    ) / 120.0

    pe_sorted = sorted(r["pe"] for r in valid_series)
    cape_sorted = sorted(r["capeLag"] for r in valid_series)

    last_row = months[-1]
    prev_row = months[-2]
    last_valid = valid_series[-1]

    meta = {
        "lastMonth": last_row["ym"],
        "lastPrice": round(last_row["price"], 2),
        "lastPe": round(last_row["pe"], 2),
        "lastEps": round(last_row["eps"], 2),
        "lastCpi": live_base_cpi,
        "cpiLatestMonth": dgbas_latest_ym,
        "cpiBaseLabel": cpi_base_label,
        "prevMonth": prev_row["ym"],
        "prevCpi": get_cpi(n - 2),
        "lastCapeLag": last_valid["capeLag"],
        "lastAvgEpsLag": last_valid["avgEps10yLag"],
        "liveAvgEps10yAtBaseCpi": round(live_avg_eps_10y, 2),
        "liveWindowStart": last120[0]["ym"],
        "liveWindowEnd": last120[-1]["ym"],
        "validCount": len(valid_series),
        "validStart": valid_series[0]["ym"],
        "validEnd": valid_series[-1]["ym"],
        "peQuantiles": {
            "min": pe_sorted[0],
            "p25": quantile(pe_sorted, 0.25),
            "p50": quantile(pe_sorted, 0.50),
            "p75": quantile(pe_sorted, 0.75),
            "max": pe_sorted[-1],
        },
        "capeQuantiles": {
            "min": cape_sorted[0],
            "p25": quantile(cape_sorted, 0.25),
            "p50": quantile(cape_sorted, 0.50),
            "p75": quantile(cape_sorted, 0.75),
            "max": cape_sorted[-1],
        },
        "regression": REGRESSION_PARAMS,
    }
    return meta, valid_series


def main():
    with open(HISTORY_PATH, encoding="utf-8") as f:
        hist_doc = json.load(f)
    months = hist_doc["months"]
    cpi_base_label = hist_doc.get("cpiBaseLabel", "指數基期：民國110年=100")

    now_tw = datetime.now(TZ_TW)
    months_by_ym = {r["ym"]: r for r in months}

    # 1. Sync Official TWSE index02 Monthly Reports (C02001.zip) from 2026-11 onwards
    official_twse = fetch_twse_official_monthly_reports(start_year=2026, end_year=now_tw.year)
    official_updated = 0
    for ym, vals in sorted(official_twse.items()):
        if ym < "2026-11":
            continue
        if ym in months_by_ym:
            row = months_by_ym[ym]
            row["price"] = vals["price"]
            row["pe"] = vals["pe"]
            row["dy"] = vals["dy"]
            row["pb"] = vals["pb"]
            row["eps"] = vals["eps"]
            row["source"] = "twse_monthly_report"
        else:
            months_by_ym[ym] = {
                "ym": ym,
                "price": vals["price"],
                "pe": vals["pe"],
                "dy": vals["dy"],
                "pb": vals["pb"],
                "eps": vals["eps"],
                "cpi": None,
                "ret1y": None,
                "ret3y": None,
                "ret5y": None,
                "ret10y": None,
                "source": "twse_monthly_report",
            }
        official_updated += 1
        print(f"[TWSE-INDEX02] Applied official {ym}: avgTAIEX={vals['price']}, PE={vals['pe']}, DY={vals['dy']}%, PB={vals['pb']}, EPS={vals['eps']:.2f}")

    months = [months_by_ym[k] for k in sorted(months_by_ym.keys())]

    # 2. Sync DGBAS CPI (full series back-aligned to latest base year + chain-link safeguard)
    dgbas = None
    try:
        dgbas = fetch_dgbas_cpi()
        cpi_base_label = dgbas["base_label"]

        overlap_ratios = []
        for row in months:
            if row["ym"] in dgbas["cpi_map"] and row.get("cpi"):
                overlap_ratios.append(dgbas["cpi_map"][row["ym"]] / float(row["cpi"]))
        chain_ratio = overlap_ratios[-1] if overlap_ratios else 1.0

        updated_cpi_count = 0
        chain_linked_count = 0
        for row in months:
            if row["ym"] in dgbas["cpi_map"]:
                new_val = dgbas["cpi_map"][row["ym"]]
                if row.get("cpi") != new_val:
                    row["cpi"] = new_val
                    updated_cpi_count += 1
            elif row.get("cpi") is not None and abs(chain_ratio - 1.0) > 1e-4:
                row["cpi"] = round(float(row["cpi"]) * chain_ratio, 2)
                chain_linked_count += 1

        print(
            f"[DGBAS] Synced CPI through {dgbas['latest_ym']} = {dgbas['latest_cpi']} "
            f"({cpi_base_label}), aligned {updated_cpi_count} rows, chain-linked {chain_linked_count} rows."
        )
    except Exception as exc:
        print(f"[DGBAS] Warning: CPI fetch failed ({exc}). Retaining existing CPI baseline.")

    latest_cpi_ym = dgbas["latest_ym"] if dgbas else months[-1]["ym"]
    latest_cpi_val = dgbas["latest_cpi"] if dgbas else next(r["cpi"] for r in reversed(months) if r.get("cpi") is not None)

    # Locate latest official TWSE monthly report row (consistent P/E & EPS basis)
    official_rows = [r for r in months if r.get("source") in ("baseline_csv", "twse_monthly_report")]
    latest_report_row = official_rows[-1] if official_rows else months[-1]
    latest_report_eps = float(latest_report_row["eps"])
    latest_report_ym = latest_report_row["ym"]

    # Keep any provisional months (before C02001.zip is released) aligned to latest official report EPS
    for row in months:
        if row.get("source") == "auto_twse_dgbas":
            row["eps"] = round(latest_report_eps, 4)
            row["pe"] = round(row["price"] / latest_report_eps, 2)

    # 3. Fetch live TWSE TAIEX & scale P/E from latest official monthly report EPS
    twse_live = None
    try:
        twse_live = fetch_twse_live(latest_report_eps=latest_report_eps, latest_report_ym=latest_report_ym)
        print(
            f"[TWSE] Live {twse_live['date']}: TAIEX={twse_live['taiex']}, "
            f"P/E={twse_live['pe']} (scaled from {latest_report_ym} official monthly report EPS={latest_report_eps:.2f})"
        )
    except Exception as exc:
        print(f"[TWSE] Warning: Live TWSE fetch failed ({exc}).")

    # 4. Auto-append any completed month whose official C02001.zip hasn't been released yet
    first_of_this_month = now_tw.replace(day=1)
    prev_month_dt = first_of_this_month - timedelta(days=1)
    target_last_ym = prev_month_dt.strftime("%Y-%m")

    cursor_ym = next_ym(months[-1]["ym"])
    appended = 0
    while cursor_ym <= target_last_ym:
        try:
            avg_price = fetch_twse_monthly_avg_taiex(cursor_ym)
            if avg_price is None:
                break
            est_pe = round(avg_price / latest_report_eps, 2)
            cpi_val = dgbas["cpi_map"].get(cursor_ym) if dgbas else None
            months.append({
                "ym": cursor_ym,
                "price": avg_price,
                "pe": est_pe,
                "dy": None,
                "pb": None,
                "eps": round(latest_report_eps, 4),
                "cpi": cpi_val,
                "ret1y": None,
                "ret3y": None,
                "ret5y": None,
                "ret10y": None,
                "source": "auto_twse_dgbas",
            })
            appended += 1
            print(f"[ROLLING] Appended provisional month {cursor_ym}: avgTAIEX={avg_price}, estPE={est_pe}, CPI={cpi_val}")
        except Exception as exc:
            print(f"[ROLLING] Could not append {cursor_ym}: {exc}")
            break
        cursor_ym = next_ym(cursor_ym)

    # 5. Rebuild full rolling 120-month no-lookahead CAPE & quantiles
    meta, valid_series = rebuild_series(months, cpi_base_label, latest_cpi_ym, latest_cpi_val)

    with open(HISTORY_PATH, "w", encoding="utf-8") as f:
        json.dump(
            {
                "cpiBaseLabel": cpi_base_label,
                "cpiLatestMonth": latest_cpi_ym,
                "latestOfficialReportMonth": latest_report_ym,
                "updatedAt": now_tw.isoformat(timespec="seconds"),
                "months": months,
            },
            f,
            ensure_ascii=False,
            indent=2,
        )

    live_out = {
        "source": "twse_dgbas_live" if twse_live else "baseline_csv",
        "sourceLabel": (
            f"證交所 {twse_live['date']}｜主計總處CPI {latest_cpi_ym}"
            if twse_live
            else f"官方月報 ({meta['lastMonth']})"
        ),
        "date": twse_live["date"] if twse_live else f"{meta['lastMonth']}-28",
        "taiex": twse_live["taiex"] if twse_live else meta["lastPrice"],
        "change": twse_live["change"] if twse_live else None,
        "pe": twse_live["pe"] if twse_live else meta["lastPe"],
        "peSource": twse_live["peSource"] if twse_live else "twse_monthly",
        "peReportMonth": latest_report_ym,
        "peReportEps": round(latest_report_eps, 2),
        "cpi": latest_cpi_val,
        "cpiMonth": latest_cpi_ym,
        "cpiBaseLabel": cpi_base_label,
        "updatedAt": now_tw.isoformat(timespec="seconds"),
    }
    with open(LIVE_JSON_PATH, "w", encoding="utf-8") as f:
        json.dump(live_out, f, ensure_ascii=False, indent=2)

    payload = {"meta": meta, "series": valid_series, "liveLatest": live_out}
    with open(CAPE_JSON_PATH, "w", encoding="utf-8") as f:
        json.dump(payload, f, ensure_ascii=False, separators=(",", ":"))
    with open(CAPE_JS_PATH, "w", encoding="utf-8") as f:
        f.write(
            "window.TAIEX_CAPE_DATA = "
            + json.dumps(payload, ensure_ascii=False, separators=(",", ":"))
            + ";\nwindow.TAIEX_LIVE_LATEST = "
            + json.dumps(live_out, ensure_ascii=False, separators=(",", ":"))
            + ";\n"
        )

    print(
        f"[DONE] OfficialUpdated={official_updated}, ProvisionalAppended={appended}, "
        f"ValidSeries={meta['validStart']}..{meta['validEnd']} (N={meta['validCount']}), "
        f"LatestMonthCAPE={meta['lastCapeLag']}, Live10YAvgEPS={meta['liveAvgEps10yAtBaseCpi']} "
        f"(window {meta['liveWindowStart']}..{meta['liveWindowEnd']})"
    )


if __name__ == "__main__":
    main()
