"""Step 3: docs/data/events.json = curated news timeline (events_source.json)
+ debris-flow / landslide alert records (水保署 警戒發布紀錄) for the same town."""
import json
from collections import defaultdict
from datetime import date, timedelta
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
events = json.loads((ROOT / "pipeline" / "events_source.json").read_text(encoding="utf-8"))
rows = json.loads((ROOT / "raw" / "alert_hist.json").read_bytes().decode("utf-8-sig"))
for r in rows:
    r["County"] = r["County"].replace("台", "臺")
window = [min(r["LastUpdateDate"] for r in rows)[:10], max(r["LastUpdateDate"] for r in rows)[:10]]
LEVEL = {"r": "紅色", "y": "黃色"}
TYPE = {"D": "土石流", "L": "大規模崩塌"}

for ev in events:
    mine = [r for r in rows if r["County"] == ev["county"] and r["Town"] == ev["town"]]
    lo = (date.fromisoformat(ev["start"]) - timedelta(days=1)).isoformat()
    hi = (date.fromisoformat(ev["end"] or ev["start"]) + timedelta(days=2)).isoformat()
    during = {}
    for r in sorted(mine, key=lambda r: r["LastUpdateDate"]):
        if lo <= r["LastUpdateDate"][:10] <= hi:
            key = (r["Vill"], r["AlertType"], r["DebrisNo"], r["LandslideID"])
            during.setdefault(key, {"time": r["LastUpdateDate"], "vill": r["Vill"] if r["Vill"] != "-" else "（未指定村里）",
                                    "level": "", "levels": set(), "what": ""})
            d = during[key]
            d["levels"].add(r["AlertLevel"])
            d["what"] = f"{TYPE.get(r['AlertType'], '')} {r['DebrisNo'] if r['DebrisNo'] != '-' else r['LandslideName']}"
    alerts = []
    for d in during.values():
        d["level"] = "紅色" if "r" in d["levels"] else "黃色"
        d["level"] += f"（{d['what'].strip()}）"
        del d["levels"], d["what"]
        alerts.append(d)
    alerts.sort(key=lambda d: (not d["level"].startswith("紅"), d["time"]))
    ev["alerts"] = alerts
    # alerts in this town after the event (the record only covers the window below)
    later = defaultdict(lambda: {"first": "9", "last": "0", "red": set(), "yellow": set()})
    for r in mine:
        if r["LastUpdateDate"][:10] > hi:
            g = later[r["DisasterName"]]
            g["first"] = min(g["first"], r["LastUpdateDate"][:10]); g["last"] = max(g["last"], r["LastUpdateDate"][:10])
            (g["red"] if r["AlertLevel"] == "r" else g["yellow"]).add(r["Vill"])
    ev["later_alerts"] = [{"name": k, "first": g["first"], "last": g["last"],
                           "red": sorted(g["red"] - {"-"}), "yellow": sorted(g["yellow"] - g["red"] - {"-"})}
                          for k, g in sorted(later.items(), key=lambda kv: kv[1]["first"])]
    ev["alert_window"] = window
    print(ev["id"], "alerts during:", len(alerts), "later:", [x["name"] for x in ev["later_alerts"]])

# sample for the page's demo mode (?alerts=alert_sample.json): latest report of the 巴威颱風 alerts
bw = [r for r in rows if r["DisasterName"] == "巴威颱風"]
if bw:
    last = max(r["ReportID"] for r in bw if r["LastUpdateDate"][:10] == "2026-07-11") if any(
        r["LastUpdateDate"][:10] == "2026-07-11" for r in bw) else max(r["ReportID"] for r in bw)
    sample = [r for r in bw if r["ReportID"] == last]
    (ROOT / "docs" / "data" / "alert_sample.json").write_text(json.dumps(sample, ensure_ascii=False), encoding="utf-8")
    print("alert sample:", last, len(sample), "rows")

(ROOT / "docs" / "data" / "events.json").write_text(json.dumps(events, ensure_ascii=False, indent=1), encoding="utf-8")
