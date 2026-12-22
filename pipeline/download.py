"""Step 1: download the national open datasets into raw/ (not published)."""
import json, re, sys, zipfile, io
from pathlib import Path
import requests

ROOT = Path(__file__).resolve().parent.parent
RAW = ROOT / "raw"
RAW.mkdir(exist_ok=True)
H = {"User-Agent": "Mozilla/5.0 evac-map-builder"}


def dataset(did):
    r = requests.get(f"https://data.gov.tw/api/v2/rest/dataset/{did}", headers=H, timeout=60)
    return r.json()["result"]


def latest_pop_url():
    """Pick the newest monthly village population CSV (desc like '11410-村里戶數…')."""
    best = None
    for x in dataset(77132)["distribution"]:
        if x.get("resourceFormat") != "CSV":
            continue
        m = re.match(r"\s*(\d{5})", x.get("resourceDescription") or "")
        if m and (best is None or m.group(1) > best[0]):
            best = (m.group(1), x["resourceDownloadUrl"])
    return best


def fetch(name, url, unzip=False):
    dest = RAW / name
    if dest.exists() and any(dest.iterdir() if dest.is_dir() else [dest]):
        print("skip", name)
        return
    print("get ", name, url[:100], flush=True)
    if not unzip:  # stream big single files (the OSM extract is ~320 MB)
        with requests.get(url, headers=H, timeout=600, stream=True) as r:
            r.raise_for_status()
            tmp = dest.with_suffix(dest.suffix + ".part")
            with open(tmp, "wb") as f:
                for chunk in r.iter_content(1 << 20):
                    f.write(chunk)
            tmp.replace(dest)
        print("  ok", dest.stat().st_size // 1024, "KB", flush=True)
        return
    r = requests.get(url, headers=H, timeout=600)
    r.raise_for_status()
    if unzip:
        dest.mkdir(exist_ok=True)
        zipfile.ZipFile(io.BytesIO(r.content)).extractall(dest)
    else:
        dest.write_bytes(r.content)
    print("  ok", len(r.content) // 1024, "KB", flush=True)


ym, pop_url = latest_pop_url()
meta = {"pop_month": ym}
JOBS = [
    ("isolated.csv", "https://data.cip.gov.tw/API/v1/dump/datastore/A53000000A-113001-003", False),
    ("shelters.csv", "https://opdadm.moi.gov.tw/api/v1/no-auth/resource/api/dataset/ED6CF735-6C03-4573-A882-72C1BEC799CB/resource/54550E2F-4567-4C8F-BD2E-E54E9D0386B8/download", False),
    ("pop.csv", pop_url, False),
    ("village_shp", "https://www.tgos.tw/tgos/VirtualDir/Product/a04697c8-64db-450a-a105-3eb471c45abd/村里界_TWD97經緯度.zip", True),
    ("town_shp", "https://www.tgos.tw/tgos/VirtualDir/Product/3fe61d4a-ca23-4f45-8aca-4a536f40f290/鄉(鎮、市、區)界線1140318.zip", True),
    ("debris_shp", "https://data.moa.gov.tw/OpenData/GetOpenDataFile.aspx?id=I88&FileType=SHP&RID=32743", True),
    ("landslide_shp", "https://data.moa.gov.tw/GetOpenDataFile.aspx?id=J97&FileType=ZIP&RID=91625", True),
    ("alert_hist.json", "https://data.moa.gov.tw/Service/OpenData/TransService.aspx?UnitId=kRam3LShuWSv&IsTransData=1", False),
    # OpenStreetMap Taiwan extract (roads + hospitals) for pipeline/roads.py; © OpenStreetMap contributors, ODbL.
    # osmtoday.com mirror: daily extract; download.geofabrik.de/asia/taiwan-latest.osm.pbf is the same data but was throttled.
    ("taiwan.osm.pbf", "https://osmtoday.com/asia/taiwan.pbf", False),
    # 經濟部水利署 第三代淹水潛勢圖, nationwide file, design rainfall 24 h 500 mm (data.gov.tw dataset 25766).
    # 500 mm is the scenario local 水災危險潛勢地區疏散撤離 SOPs and school hazard assessments use.
    ("flood500_shp", "https://gic.wra.gov.tw/gis/gic/API/Google/DownLoad.aspx?fname=flood_500mm_24hr&filetype=SHP", True),
]
for name, url, unz in JOBS:
    try:
        fetch(name, url, unz)
    except Exception as e:
        print("FAIL", name, e, file=sys.stderr, flush=True)
(RAW / "meta.json").write_text(json.dumps(meta, ensure_ascii=False))
print("done", meta)
