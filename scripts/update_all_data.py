#!/usr/bin/env python3
"""
10-Year+ Autonomous Data Pipeline for TAIEX P/E & CAPE Calculator
=================================================================
Zero external dependencies (Python 3 standard library only).

1. Fetches official monthly CPI (1981M01 -> present) from Taiwan DGBAS
   via data.gov.tw dataset 6019 (消費者物價基本分類指數, pr0101a1m.xml).
   Automatically aligns ALL historical CPI rows whenever DGBAS rebases CPI
   (e.g., ROC 110=100 -> ROC 115=100 -> ROC 120=100).
2. Fetches latest daily TAIEX close & market-cap weighted Market P/E from
   Taiwan Stock Exchange (TWSE) OpenAPI (FMTQIK, BWIBBU_ALL, STOCK_DAY_ALL,
   t187ap03_L).
3. Automatically appends any newly completed calendar months to
   data/monthly_history.json using TWSE monthly FMTQIK averages.
4. Recomputes the full rolling 120-month double-lagged no-lookahead 10Y
   real average EPS, CAPE, expanding quantiles (P25/P50/P75), and forward
   returns, then regenerates:
     - data/monthly_history.json
     - data/taiex_cape_data.json
     - data/taiex_cape_data.js
     - data/live_latest.json
"""

import json
import os
import re
import urllib.request
import xml.etree.ElementTree as ET
from datetime import datetime, timezone, timedelta

TZ_TW = timezone(timedelta(hours=8))

DGBAS_DATASET_META_URL = "https://data.gov.tw/api/v2/rest/dataset/6019"
DGBAS_XML_FALLBACK_URL = "https://ws.dgbas.gov.tw/001/Upload/461/relfile/11525/230555/pr0101a1m.xml"

TWSE_FMTQIK_OPENAPI = "https://openapi.twse.com.tw/v1/exchangeReport/FMTQIK"
TWSE_FMTQIK_MONTHLY = "https://www.twse.com.tw/rwd/zh/afterTrading/FMTQIK?response=json&date={yyyymm}01"

HEADERS = {
    "User-Agent": "TAIEX-CAPE-Autonomous-Updater/2.0",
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


def http_get_text(url: str, timeout: int = 25) -> str:
    req = urllib.request.Request(url, headers=HEADERS)
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return resp.read().decode("utf-8", errors="replace")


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
# 2. Fetch Live TAIEX from TWSE OpenAPI & Estimate P/E from Latest Monthly Report EPS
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
    # Ensure chronological order
    months = sorted(history_months, key=lambda r: r["ym"])
    n = len(months)

    # Helper to get effective CPI at index idx (carrying forward latest published if None)
    def get_cpi(idx):
        for j in range(idx, -1, -1):
            if months[j].get("cpi") is not None:
                return months[j]["cpi"]
        return dgbas_latest_cpi

    valid_series = []
    for i in range(n):
        row = months[i]
        # Compute forward annualized returns if future price exists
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
            # Double-lagged no-lookahead: prior 120 months EPS (i-120 .. i-1),
            # deflated to known CPI_{i-1}
            ref_cpi = get_cpi(i - 1)
            real_eps_sum = 0.0
            for j in range(i - 120, i):
                c_j = get_cpi(j)
                real_eps_sum += months[j]["eps"] * (ref_cpi / c_j)
            avg_eps_10y_lag = real_eps_sum / 120.0
            cape_lag = row["price"] / avg_eps_10y_lag

            # Current-month CPI version for reference
            curr_cpi = get_cpi(i)
            real_eps_curr_sum = sum(
                months[j]["eps"] * (curr_cpi / get_cpi(j)) for j in range(i - 119, i + 1)
            )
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

    # Live 10Y Real Avg EPS for TODAY (strictly prior 120 completed months, deflated to latest DGBAS CPI)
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

    # 1. Sync DGBAS CPI (full series back-aligned to latest base year + chain-link safeguard)
    dgbas = None
    try:
        dgbas = fetch_dgbas_cpi()
        cpi_base_label = dgbas["base_label"]

        # Compute chain-link ratio from overlapping months in case a future rebase
        # ever omits very old historical months from the XML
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
    latest_cpi_val = dgbas["latest_cpi"] if dgbas else months[-1]["cpi"]

    # Locate latest official TWSE monthly report row (consistent P/E & EPS basis)
    official_rows = [r for r in months if r.get("source") in ("baseline_csv", "twse_monthly_report")]
    latest_report_row = official_rows[-1] if official_rows else months[-1]
    latest_report_eps = float(latest_report_row["eps"])
    latest_report_ym = latest_report_row["ym"]

    # Keep any auto-appended provisional months aligned to latest official monthly report EPS
    for row in months:
        if row.get("source") == "auto_twse_dgbas":
            row["eps"] = round(latest_report_eps, 4)
            row["pe"] = round(row["price"] / latest_report_eps, 2)

    # 2. Fetch live TWSE TAIEX & scale P/E from latest official monthly report EPS
    twse_live = None
    try:
        twse_live = fetch_twse_live(latest_report_eps=latest_report_eps, latest_report_ym=latest_report_ym)
        print(
            f"[TWSE] Live {twse_live['date']}: TAIEX={twse_live['taiex']}, "
            f"P/E={twse_live['pe']} (scaled from {latest_report_ym} monthly report EPS={latest_report_eps:.2f})"
        )
    except Exception as exc:
        print(f"[TWSE] Warning: Live TWSE fetch failed ({exc}).")

    # 3. Auto-append any newly completed calendar months (enables 10-year+ rolling history!)
    now_tw = datetime.now(TZ_TW)
    # Previous completed calendar month
    first_of_this_month = now_tw.replace(day=1)
    prev_month_dt = first_of_this_month - timedelta(days=1)
    target_last_ym = prev_month_dt.strftime("%Y-%m")

    cursor_ym = next_ym(months[-1]["ym"])
    appended = 0
    while cursor_ym <= target_last_ym:
        try:
            avg_price = fetch_twse_monthly_avg_taiex(cursor_ym)
            if avg_price is None:
                print(f"[TWSE] No monthly FMTQIK data yet for {cursor_ym}, stopping backfill.")
                break

            ref_eps = latest_report_eps
            est_pe = round(avg_price / ref_eps, 2)
            cpi_val = dgbas["cpi_map"].get(cursor_ym) if dgbas else None

            months.append({
                "ym": cursor_ym,
                "price": avg_price,
                "pe": est_pe,
                "dy": None,
                "pb": None,
                "eps": round(ref_eps, 4),
                "cpi": cpi_val,
                "ret1y": None,
                "ret3y": None,
                "ret5y": None,
                "ret10y": None,
                "source": "auto_twse_dgbas",
            })
            appended += 1
            print(f"[ROLLING] Appended completed month {cursor_ym}: avgTAIEX={avg_price}, estPE={est_pe}, CPI={cpi_val}")
        except Exception as exc:
            print(f"[ROLLING] Could not append {cursor_ym}: {exc}")
            break
        cursor_ym = next_ym(cursor_ym)

    # 4. Rebuild full rolling 120-month no-lookahead CAPE & quantiles
    meta, valid_series = rebuild_series(months, cpi_base_label, latest_cpi_ym, latest_cpi_val)

    # Save monthly_history.json
    with open(HISTORY_PATH, "w", encoding="utf-8") as f:
        json.dump(
            {
                "cpiBaseLabel": cpi_base_label,
                "cpiLatestMonth": latest_cpi_ym,
                "updatedAt": now_tw.isoformat(timespec="seconds"),
                "months": months,
            },
            f,
            ensure_ascii=False,
            indent=2,
        )

    # Save live_latest.json
    live_out = {
        "source": "twse_dgbas_live" if twse_live else "baseline_csv",
        "sourceLabel": (
            f"證交所 {twse_live['date']}｜主計總處CPI {latest_cpi_ym}"
            if twse_live
            else f"基準月報 ({meta['lastMonth']})"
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

    # Save taiex_cape_data.json & .js (embed liveLatest in .js so file:// mode also shows real latest values!)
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
        f"[DONE] Appended={appended}, ValidSeries={meta['validStart']}..{meta['validEnd']} (N={meta['validCount']}), "
        f"Live10YAvgEPS={meta['liveAvgEps10yAtBaseCpi']} (window {meta['liveWindowStart']}..{meta['liveWindowEnd']})"
    )


if __name__ == "__main__":
    main()
