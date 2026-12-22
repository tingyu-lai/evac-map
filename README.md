# 全臺防災疏散資源查詢平台

疏散對象、收容據點與土砂、淹水、孤島風險整合查詢

**網站：<https://tingyu-lai.github.io/evac-map/>**

純前端平台：全臺避難收容處所、易成孤島地區、老人福利機構、土石流潛勢溪流與崩塌地、淹水潛勢（24 小時 500 毫米），
並回顧高雄桃源、臺東海端、桃園復興最近一次孤島事件。網頁在 `docs/`，由 GitHub Pages 提供。

## 資料夾

| 路徑 | 內容 |
|---|---|
| `docs/` | 網頁（index.html、app.js、style.css）與處理好的資料 `docs/data/` |
| `pipeline/download.py`、`download_ltc.py` | 下載政府開放資料到 `raw/`（不上傳） |
| `pipeline/process.py` | 取代 QGIS：裁切、土砂潛勢 100 公尺檢核、淹水潛勢（0.5 公尺以上）檢核與村里淹水暴露、最近收容所、村里收容量，刪除個資，輸出 GeoJSON |
| `pipeline/roads.py` | OpenStreetMap 道路網分析：道路潛勢交會點、聚落到醫院與收容所（土砂、淹水各一組）的道路路線、單點中斷會孤立的部落、醫院淹水檢核（設定檔 `osmconf.ini`） |
| `pipeline/events_source.json` | 三鄉事件的新聞整理（每一條都附出處） |
| `pipeline/build_events.py` | 合併事件與水保署警戒紀錄，輸出 `docs/data/events.json` |

## 更新資料

```powershell
conda activate evacmap
python pipeline\download.py
python pipeline\download_ltc.py
python pipeline\process.py
python pipeline\roads.py
python pipeline\build_events.py
```

`process.py` 約需 2–3 分鐘，`roads.py` 約需 1–2 分鐘。`roads.py` 讀取 `process.py` 的輸出，所以要依上面的順序執行。淹水潛勢圖（約 21 MB）由 `download.py` 下載到 `raw/flood500_shp/`。

## 本機預覽

```powershell
python -m http.server 8765 --directory docs
```

再開 http://localhost:8765 。示範警戒模式：http://localhost:8765/?alerts=alert_sample.json

## 注意

- 不放個資：孤島清冊聯絡窗口、收容所管理人、機構負責人的姓名與電話都在 `process.py` 刪除。
- 「靠近潛勢」是自訂的 100 公尺門檻；標「直線」的距離是直線距離，標「道路」的是依 OpenStreetMap 道路網估算。
- 淹水潛勢是情境模擬，不是預報；採用經濟部水利署第三代淹水潛勢圖（政府資料開放授權條款第 1 版），各縣市圖資多為民國 103–105 年製作。
- 道路、醫院、部落地名：© OpenStreetMap 貢獻者，ODbL 授權。
- 撤離以政府公告為準。
