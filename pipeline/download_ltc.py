"""Download the national elderly-care facility register (衛福部 全國老人福利機構名冊, one CSV per county)."""
from pathlib import Path
import requests

ROOT = Path(__file__).resolve().parent.parent
OUT = ROOT / "raw" / "ltc"
OUT.mkdir(parents=True, exist_ok=True)
H = {"User-Agent": "Mozilla/5.0 evac-map-builder"}

d = requests.get("https://data.gov.tw/api/v2/rest/dataset/8572", headers=H, timeout=60).json()["result"]
for x in d["distribution"]:
    county = (x.get("resourceDescription") or "").strip()
    dest = OUT / f"{county}.csv"
    if dest.exists():
        continue
    # www.opendata.mohw.gov.tw serves an expired TLS certificate; the file is public CSV text only.
    r = requests.get(x["resourceDownloadUrl"], headers=H, timeout=120, verify=False)
    r.raise_for_status()
    dest.write_bytes(r.content)
    print(county, len(r.content))
