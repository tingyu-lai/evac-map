"""List distribution URLs for the data.gov.tw datasets used by the map."""
import json, sys, requests

IDS = {
    "isolated": 170259, "shelters": 73242, "ltc_abc": 88270, "pop_age": 77132,
    "debris": 167440, "landslide": 179093, "alert_now": 148402, "alert_hist": 156617,
    "alert_desc": 7284, "rain": 9177,
}
H = {"User-Agent": "Mozilla/5.0 evac-map-builder"}
out = {}
for key, did in IDS.items():
    try:
        r = requests.get(f"https://data.gov.tw/api/v2/rest/dataset/{did}", headers=H, timeout=30)
        d = r.json().get("result", {})
        dists = [{"fmt": x.get("resourceFormat"), "desc": x.get("resourceDescription"),
                  "url": x.get("resourceDownloadUrl")} for x in d.get("distribution", [])]
        out[key] = {"title": d.get("title"), "updated": d.get("updateDate") or d.get("modifiedDate"), "dist": dists}
    except Exception as e:
        out[key] = {"error": str(e)}
json.dump(out, sys.stdout, ensure_ascii=False, indent=1)
