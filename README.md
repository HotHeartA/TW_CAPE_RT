# 台股 P/E & CAPE 席勒本益比即時計算機

專為簡報聽眾設計的響應式網頁 App（支援手機掃碼即開、免安裝），完整對齊《CAPE 席勒本益比與台股配置實證》簡報方法論：

- **雙重滯後無前視 10Y CAPE 計算**：內建 2011/01–2026/10 完整 190 個月歷史序列，依據最新已知 CPI 平減前 120 個月實質平均 EPS。
- **歷史百分位 & 2×2 象限落點圖**：互動式散佈圖呈現全樣本 P50 中位數切分、P75 警戒線與 10 年預期年化報酬等高線。
- **雙變數對數複迴歸 10 年預期年化報酬**：$\hat{y} = 93.91 - 18.42\ln(\text{CAPE}) - 10.28\ln(\text{P/E})$，內建 $\pm 1\text{ RMSE}$ 區間與樣本上限（25.9x）外插風控提醒。
- **10 年以上全自動長效運行（2026 → 2036+）**：
  - **主計總處總體統計資料庫 CPI 自動串接**：透過政府資料開放平臺 `data.gov.tw` 資料集 `6019`（`pr0101a1m.xml`）動態取得最新官方 `總指數`（1981M01 至今），未來主計總處每 5 年更換 CPI 基期（如民國 110 年=100 → 115 年=100 → 120 年=100）時，會自動將 2001 年起全期歷史 CPI 同步重對齊至最新基期，完全避免基期斷層。
  - **證交所每日與月度自動滾動入庫**：透過 TWSE OpenAPI（`FMTQIK`、`BWIBBU_ALL`、`STOCK_DAY_ALL`、`t187ap03_L`）即時抓取加權指數與市值加權大盤 P/E；每跨過一個完整月份自動追加月報至 `data/monthly_history.json`，並重算滾動 120 個月無前視 10Y CAPE、動態分位數與未來報酬。
- **簡報 QR Code 產生器**：點擊右上角「簡報 QR」即可取得 QR Code 貼至簡報結尾。

---

## 本機預覽

在 `cape-app` 資料夾執行：

```bash
python -m http.server 8080
```

打開瀏覽器前往 `http://localhost:8080` 即可預覽。

---

## 免費部署方式（二選一）

### 方案 A：Vercel（推薦，支援即時 `/api/twse` 連線證交所）
1. 將 `cape-app` 資料夾推送至 GitHub Repository。
2. 登入 [Vercel](https://vercel.com/) → **Add New Project** → 匯入該 Repository → 點選 **Deploy**（零設定、無須建置指令）。
3. 部署完成後，網頁會自動透過內建的 `api/twse.js` Serverless Function 即時抓取臺灣證券交易所 OpenAPI (`FMTQIK`) 最新收盤指數。

### 方案 B：GitHub Pages（純靜態 + GitHub Actions 每日盤後自動更新）
1. 將 `cape-app` 資料夾推送至 GitHub Repository。
2. 到 Repository 的 **Settings → Pages**，選擇 `main` 分支根目錄啟用 GitHub Pages。
3. 內建的 `.github/workflows/update-market-data.yml` 會在每個交易日下午 15:30 自動執行 `scripts/update_twse_data.py` 更新 `data/live_latest.json`。
