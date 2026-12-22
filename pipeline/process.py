"""Step 2: replaces the QGIS steps of the plan. Reads raw/, writes docs/data/.

Everything risky or derived (near_hazard, nearest safe shelter, village gaps) is
computed here once, so the web page only displays fields.
Personal data (contact names, phones, facility owner names) is never written out.
"""
import glob, json, os, re
from datetime import date
from pathlib import Path

import geopandas as gpd
import numpy as np
import shapely
import pandas as pd

ROOT = Path(__file__).resolve().parent.parent
RAW = ROOT / "raw"
OUT = ROOT / "docs" / "data"
(OUT / "landslide").mkdir(parents=True, exist_ok=True)
M = "EPSG:3826"          # TWD97 / TM2, metres
LL = "EPSG:4326"
BUF = 100                # metres: self-defined hazard threshold (stated on the page)


def shp(folder, pattern="*.shp"):
    files = [f for f in glob.glob(str(RAW / folder / "**" / pattern), recursive=True)]
    files.sort(key=lambda f: Path(f).stat().st_size, reverse=True)   # biggest = national layer
    return gpd.read_file(files[0])


def num(s):
    return pd.to_numeric(s, errors="coerce").fillna(0).astype(int)


# not inside a longer digit run, so codes such as village code 65000020119 are left alone
PHONE = re.compile(r"(?<!\d)(\+?886[-\s]?)?\(?0\d{1,3}\)?[-\s]?\d{3,4}[-\s]?\d{3,4}(#\d+)?(?!\d)")
NO_SCRUB = {"code"}


def scrub(v):
    """Safety net for every published text field: drop anything shaped like a phone number.
    (Contact names are removed by dropping their columns and by cleaning 預計收容村里 above.)"""
    return PHONE.sub("", v).strip() if isinstance(v, str) else v


def write(gdf, name, keep, precision=5):
    g = gdf[keep + ["geometry"]].to_crs(LL)
    cty = g["county"] if "county" in g else pd.Series(None, index=g.index)
    twn = g["town"] if "town" in g else pd.Series(None, index=g.index)
    for c in keep:
        if c not in NO_SCRUB and (g[c].dtype == object or pd.api.types.is_string_dtype(g[c])):
            g[c] = g[c].map(scrub)
            g[c] = [fix_q(v, a, b) for v, a, b in zip(g[c], cty, twn)]
    (OUT / name).write_text(g.to_json(drop_id=True, ensure_ascii=False)
                            .replace("NaN", "null"), encoding="utf-8")
    # round coordinates to shrink files
    txt = (OUT / name).read_text(encoding="utf-8")
    txt = re.sub(r"(-?\d+\.\d{%d})\d+" % precision, r"\1", txt)
    (OUT / name).write_text(txt, encoding="utf-8")
    print(f"{name}: {len(g)} features, {len(txt)//1024} KB")


# ---------------------------------------------------------------- villages
vill = shp("village_shp").to_crs(M)
vill = vill[["VILLCODE", "COUNTYNAME", "TOWNNAME", "VILLNAME", "geometry"]].rename(
    columns={"VILLCODE": "code", "COUNTYNAME": "county", "TOWNNAME": "town", "VILLNAME": "vill"})
vill = vill[vill["vill"].notna() & (vill["vill"] != "")]

pop = pd.read_csv(RAW / "pop.csv", dtype=str, encoding="utf-8-sig")
pop = pop[pop["區域別代碼"].str.match(r"^\d+$", na=False)]
age_cols = [c for c in pop.columns if re.match(r"^(\d+)歲", c) and int(re.match(r"^(\d+)", c).group(1)) >= 65]
pop["pop"] = num(pop["人口數"])
pop["pop65"] = pop[age_cols].apply(num).sum(axis=1)
pop["code"] = pop["區域別代碼"].str.strip()
pop_month = pop["統計年月"].iloc[0]
vill = vill.merge(pop[["code", "pop", "pop65"]], on="code", how="left")
# fallback match on names where codes differ
miss = vill["pop"].isna()
if miss.any():
    pop["county_town"] = pop["區域別"].str.strip()
    by_name = pop.set_index(pop["county_town"] + pop["村里"].str.strip())[["pop", "pop65"]]
    by_name = by_name[~by_name.index.duplicated()]
    key = vill.loc[miss, "county"] + vill.loc[miss, "town"] + vill.loc[miss, "vill"]
    vill.loc[miss, "pop"] = key.map(by_name["pop"]).values
    vill.loc[miss, "pop65"] = key.map(by_name["pop65"]).values
print("villages without population:", int(vill["pop"].isna().sum()), "of", len(vill))
vill[["pop", "pop65"]] = vill[["pop", "pop65"]].fillna(0).astype(int)

# ---------------------------------------------------------------- repair characters lost as "?"
# The shelter list and the isolated-area register were exported through a legacy encoding, so rare
# characters (土坂村's 坂, 興化廍's 廍 …) arrived as a literal "?". Put them back by matching the text
# against official village names and OpenStreetMap place names of the same town, then county, then
# nationwide (long names only); anything still unknown becomes "□".
def _names():
    rows = [(r.county, r.town, r.vill) for r in vill.itertuples()]
    rows += [(r.county, r.town, r.vill[:-1]) for r in vill.itertuples() if len(r.vill) >= 3]
    pbf = RAW / "taiwan.osm.pbf"
    if pbf.exists():
        import os
        os.environ["OSM_CONFIG_FILE"] = str(Path(__file__).with_name("osmconf.ini"))
        pl = gpd.read_file(pbf, layer="points", where="place IS NOT NULL", columns=["name"]).to_crs(M)
        pl["name"] = pl["name"].fillna("").str.extract(r"^([\u3400-\u9fff\U00020000-\U0002ffff]{2,8})")[0]
        pl = pl.dropna(subset=["name"])
        j = gpd.sjoin(pl, vill[["county", "town", "geometry"]], how="inner", predicate="within")
        rows += list(zip(j["county"], j["town"], j["name"]))
    by_town, by_county, nation = {}, {}, set()
    for c, t, n in rows:
        if len(n) >= 2:
            by_town.setdefault((c, t), set()).add(n)
            by_county.setdefault(c, set()).add(n)
            nation.add(n)
    return by_town, by_county, nation


Q_TOWN, Q_COUNTY, Q_NATION = _names()


def _lost_in_big5(ch):
    """Only characters the legacy encoding cannot hold could have turned into "?"."""
    try:
        ch.encode("cp950")
        return False
    except UnicodeEncodeError:
        return True


def _fill(text, names, min_len):
    for i in [k for k, ch in enumerate(text) if ch == "?"]:
        best, cands = 0, set()
        for n in names:
            if len(n) < min_len:
                continue
            for j, ch in enumerate(n):
                s = i - j
                if s < 0 or s + len(n) > len(text):
                    continue
                seg = text[s:s + len(n)]
                if _lost_in_big5(ch) and all(a == b or (k == j and a == "?") for k, (a, b) in enumerate(zip(seg, n))):
                    if len(n) > best:
                        best, cands = len(n), {ch}
                    elif len(n) == best:
                        cands.add(ch)
        if len(cands) == 1:
            text = text[:i] + cands.pop() + text[i + 1:]
    return text


Q_LOG = {}


def fix_q(text, county=None, town=None):
    if not isinstance(text, str) or "?" not in text:
        return text
    county = county if isinstance(county, str) else None
    town = town if isinstance(town, str) else None
    # a nearest-shelter field copies a shelter name that may lie in the next town: reuse that repair
    done = [v for (c, t, a), v in Q_LOG.items() if a == text and "□" not in v]
    if done:
        return done[0]
    out = _fill(text, Q_TOWN.get((county, town), ()), 2)
    if "?" in out:
        out = _fill(out, Q_COUNTY.get(county, ()), 3)
    if "?" in out:
        out = _fill(out, Q_NATION, 4)
    out = out.replace("?", "□")
    Q_LOG[(county, town, text)] = out
    return out


# ---------------------------------------------------------------- hazards
debris = shp("debris_shp").to_crs(M)
debris = debris.rename(columns={"Debrisno": "no", "Name": "name", "Risk": "risk",
                                "County01": "county", "Town01": "town", "Vill01": "vill"})
debris = debris[["no", "name", "risk", "county", "town", "vill", "geometry"]]
# unnamed streams carry a bare "-" in the source: keep them blank so pages do not show "名稱 -" or "（-）"
debris["name"] = debris["name"].fillna("").str.strip().replace({"-": "", "－": ""})

land = shp("landslide_shp").to_crs(M)
land = land[["geometry"]].copy()
land["geometry"] = land.geometry.buffer(0)
print("landslide polygons:", len(land))

# flood potential: 經濟部水利署 第三代淹水潛勢圖, design rainfall 24 h 500 mm. Class 1..5 =
# 0.3-0.5 / 0.5-1 / 1-2 / 2-3 / >3 m ("Class" is reliable; the flood_dept text has merge glitches in
# 金門/連江). Depth >= 0.5 m (Class >= 2) is what local 水災危險潛勢地區 evacuation SOPs call dangerous.
FLOOD_MIN = 2
fl = shp("flood500_shp").to_crs(M)
fl = fl[fl["Class"] >= FLOOD_MIN][["Class", "geometry"]].explode(index_parts=False, ignore_index=True)
fl["geometry"] = shapely.make_valid(fl.geometry.values)
fl = fl.explode(index_parts=False, ignore_index=True)
fl = fl[fl.geom_type == "Polygon"].reset_index(drop=True)
fl = fl[fl.area > 0].reset_index(drop=True)
print("flood polygons (>= 0.5 m):", len(fl), "area km2:", round(fl.area.sum() / 1e6, 1))


def flood_at(points):
    """Adds flood_cls (deepest class whose >= 0.5 m area contains the point, 0 = none) and flood_hz (0/1)."""
    j = gpd.sjoin(points[["geometry"]], fl, how="left", predicate="within")
    points = points.copy()
    points["flood_cls"] = j.groupby(level=0)["Class"].max().reindex(points.index).fillna(0).astype(int)
    points["flood_hz"] = (points["flood_cls"] >= FLOOD_MIN).astype(int)
    return points


def near_hazard(points):
    """Adds near_hazard (0/1) and hazard_note: nearest debris stream or landslide within BUF m."""
    p = points[["geometry"]].copy()
    d = gpd.sjoin_nearest(p, debris[["no", "name", "geometry"]], how="left",
                          max_distance=BUF, distance_col="d_debris")
    d = d[~d.index.duplicated()]
    l = gpd.sjoin_nearest(p, land, how="left", max_distance=BUF, distance_col="d_land")
    l = l[~l.index.duplicated()]
    note = []
    for i in points.index:
        parts = []
        if pd.notna(d.at[i, "d_debris"]):
            nm = f"（{d.at[i, 'name']}）" if d.at[i, 'name'] else ""
            parts.append(f"土石流潛勢溪流 {d.at[i, 'no']}{nm}約 {int(d.at[i, 'd_debris'])} 公尺")
        if pd.notna(l.at[i, "d_land"]):
            parts.append(f"崩塌地約 {int(l.at[i, 'd_land'])} 公尺")
        note.append("；".join(parts))
    points = points.copy()
    points["hazard_note"] = note
    points["near_hazard"] = (points["hazard_note"] != "").astype(int)
    return points


# ---------------------------------------------------------------- shelters
sh = pd.read_csv(RAW / "shelters.csv", dtype=str, encoding="utf-8-sig")
sh["lon"] = pd.to_numeric(sh["經度"], errors="coerce")
sh["lat"] = pd.to_numeric(sh["緯度"], errors="coerce")


# Some 300 records put the point outside the shelter's own listed district: one default point in
# 臺北市大安區 shared by ~40 shelters from 苗栗/嘉義/臺東, latitude typos (桃園新屋 at 26.9°N, in the
# sea), 0 or rounded degrees, a 臺中 school at 臺東 海端. Such a point is moved to the OSM feature of
# the same name inside the listed district; failing that, to the listed village's centre, marked
# approx=1: shown on the map, but left out of every nearest-shelter distance.
def _norm(name, county="", town=""):
    n = str(name or "").replace("台", "臺")
    for pre in (county + town, county, town):
        if pre and n.startswith(pre):
            n = n[len(pre):]
    n = re.sub(r"[〈（(［\[【].*?[〉）)］\]】]", "", n)
    n = re.sub(r"[-－]?(室內|室外|備用)$", "", n)
    return re.sub(r"\s", "", n)


def relocate_shelters(sh):
    key = sh["縣市及鄉鎮市區"].fillna("").str.strip().str.replace("台", "臺")
    tg = vill.dissolve(by=["county", "town"]).reset_index()
    tg = tg.set_index(tg["county"] + tg["town"]).geometry
    ok = sh["lon"].between(118, 123.5) & sh["lat"].between(21.5, 26.5)
    pts = gpd.GeoSeries(gpd.points_from_xy(sh["lon"].where(ok, 0), sh["lat"].where(ok, 0)), crs=LL).to_crs(M)
    d = shapely.distance(tg.reindex(key.values).values, pts.values)
    known = key.isin(tg.index).values
    bad = known & (~ok.values | ~(d <= 1000))
    # OSM features with a name, located by district
    os.environ["OSM_CONFIG_FILE"] = str(Path(__file__).with_name("osmconf.ini"))
    pbf = RAW / "taiwan.osm.pbf"
    osm = pd.concat([gpd.read_file(pbf, layer=lyr, where="name IS NOT NULL AND amenity IS NOT NULL", columns=["name"])
                     for lyr in ("points", "multipolygons")], ignore_index=True).to_crs(M)
    osm["geometry"] = osm.geometry.representative_point()
    oj = gpd.sjoin(osm, vill[["county", "town", "geometry"]], how="inner", predicate="within")
    lookup = {}
    for n, c, t, g in zip(oj["name"], oj["county"], oj["town"], oj.geometry):
        lookup.setdefault((c + t, _norm(n, c, t)), []).append(g)
    vc = {(c + t, v): g for c, t, v, g in zip(vill["county"], vill["town"], vill["vill"], vill.geometry.representative_point())}
    tc = tg.representative_point()
    geom, approx, how = list(pts.values), np.zeros(len(sh), int), [""] * len(sh)
    names = sh["避難收容處所名稱"].copy()
    for i in np.flatnonzero(bad):
        k = key.iat[i]
        cty = vill.loc[(vill["county"] + vill["town"]) == k, "county"].iat[0]
        nm = fix_q(sh["避難收容處所名稱"].iat[i], cty, k[len(cty):])   # repair lost characters first
        nn = _norm(nm, cty, k[len(cty):])
        hit = [(nn, g) for g in lookup.get((k, nn), [])]
        if not hit and "□" in nn:   # a lost character matches any one character of an OSM name in the district
            pat = re.compile("^" + re.escape(nn).replace("□", ".") + "$")
            hit = [(on, g) for (kk, on), gs in lookup.items() if kk == k and pat.match(on) for g in gs]
        if len(hit) == 1:
            geom[i], how[i] = hit[0][1], "osm"
            names.iat[i] = nm.replace(nn, hit[0][0])   # "坪林國小坪□分校〈…〉" takes the OSM spelling 坪廍
        elif (k, str(sh["村里"].iat[i]).strip()) in vc:
            geom[i], approx[i], how[i] = vc[(k, str(sh["村里"].iat[i]).strip())], 1, "village"
        else:
            geom[i], approx[i], how[i] = tc[k], 1, "town"
    out = gpd.GeoDataFrame(sh.drop(columns=["lon", "lat"]).assign(避難收容處所名稱=names.values), geometry=geom, crs=M)
    out["approx"], out["moved"] = approx, [h for h in how]
    keep = ok.values | bad          # unknown district and no usable coordinates: cannot be placed
    out = out[keep].copy()
    print("shelters outside their listed district:", int(bad.sum()), "→ OSM match", how.count("osm"),
          "village centre", how.count("village"), "town centre", how.count("town"), "| dropped:", int((~keep).sum()))
    (RAW / "shelters_moved.tsv").write_text("".join(
        f"{key.iat[i]}\t{sh['避難收容處所名稱'].iat[i]}\t{sh['經度'].iat[i]},{sh['緯度'].iat[i]}\t{how[i]}\n"
        for i in np.flatnonzero(bad)), encoding="utf-8")
    return out


sh = relocate_shelters(sh)
sh = sh.rename(columns={"避難收容處所名稱": "name", "避難收容處所地址": "addr",
                        "預計收容村里": "serves", "適用災害類別": "hazards"})
sh["cap"] = num(sh["預計收容人數"])
sh["indoor"] = (sh["室內"].str.strip() == "是").astype(int)
sh["outdoor"] = (sh["室外"].str.strip() == "是").astype(int)
sh["weak_ok"] = (sh["適合避難弱者安置"].str.strip() == "是").astype(int)
# where the point really is (the county/town text column is sometimes incomplete)
loc = gpd.sjoin(sh[["geometry"]], vill[["county", "town", "vill", "geometry"]], how="left", predicate="within")
loc = loc[~loc.index.duplicated()]
sh[["county", "town", "vill"]] = loc[["county", "town", "vill"]]
# points just outside the (simplified) village boundary, e.g. on small islands' coasts: nearest village within 2 km
miss = sh["county"].isna()
if miss.any():
    nn = gpd.sjoin_nearest(sh.loc[miss, ["geometry"]], vill[["county", "town", "vill", "geometry"]],
                           how="left", max_distance=2000)
    nn = nn[~nn.index.duplicated()]
    sh.loc[nn.index, ["county", "town", "vill"]] = nn[["county", "town", "vill"]].values
    print("shelters outside every village polygon:", int(miss.sum()), "assigned to a village within 2 km:",
          int(sh.loc[miss, "county"].notna().sum()))
sh = near_hazard(sh)
# a point placed at a village centre says nothing about the hazards around the real building
sh.loc[sh["approx"] == 1, ["near_hazard", "hazard_note"]] = [0, "座標有誤，暫以村里中心標示，未判定是否靠近潛勢"]
sh = flood_at(sh)
sh.loc[sh["approx"] == 1, ["flood_cls", "flood_hz"]] = [0, 0]
# registered for floods (適用災害 lists 水災) yet inside the >= 0.5 m flood area: a list for the county to re-check
sh["fl_conflict"] = ((sh["flood_hz"] == 1) & sh["hazards"].fillna("").str.contains("水災")).astype(int)
print("shelters in flood area:", int(sh["flood_hz"].sum()), "registered for 水災 but in flood area:", int(sh["fl_conflict"].sum()))
sh["sid"] = np.arange(len(sh))
for c in ["name", "addr", "serves", "hazards"]:
    sh[c] = sh[c].fillna("").str.strip()

# capacity per village: each shelter's capacity split evenly over the villages it plans to serve
# The free-text 預計收容村里 column sometimes holds village chiefs' names and mobile numbers,
# so it is never published as typed: only the official village names found in it are kept.
town_vills = vill.groupby(["county", "town"])["vill"].apply(lambda s: sorted(set(s), key=len, reverse=True)).to_dict()
cap, serves_clean = {}, []
for _, r in sh.iterrows():
    if not isinstance(r["town"], str):
        serves_clean.append("")
        continue
    found = [v for v in town_vills.get((r["county"], r["town"]), []) if v in r["serves"]]
    serves_clean.append("、".join(found))
    names = found or ([r["vill"]] if isinstance(r["vill"], str) else [])
    for n in names:
        k = r["county"] + r["town"] + n
        cap[k] = cap.get(k, 0) + r["cap"] / len(names)
sh["serves"] = serves_clean
vill["cap"] = (vill["county"] + vill["town"] + vill["vill"]).map(cap).fillna(0).round().astype(int)
vill["gap"] = vill["pop"] - vill["cap"]
vill["cover"] = np.where(vill["pop"] > 0, (vill["cap"] / vill["pop"] * 100).round(1), np.nan)
vill["pct65"] = np.where(vill["pop"] > 0, (vill["pop65"] / vill["pop"] * 100).round(1), np.nan)
# does the village contain debris streams / landslides?
hz_v = gpd.sjoin(vill[["geometry"]], debris[["geometry"]], how="inner", predicate="intersects").index.unique()
vill["debris_n"] = vill.index.isin(hz_v).astype(int)
# share of the village inside the >= 0.5 m flood area, and the people that share would hold if they were
# spread evenly over the village (an estimate: the page says so)
fj = gpd.sjoin(fl[["geometry"]], vill[["geometry"]], how="inner", predicate="intersects")
fa = shapely.area(shapely.intersection(fl.geometry.values[fj.index.values], vill.geometry.values[fj["index_right"].values]))
fshare = (pd.Series(fa).groupby(fj["index_right"].values).sum().reindex(vill.index).fillna(0) / vill.area).clip(0, 1)
vill["fl_pct"] = (fshare * 100).round(1)
vill["fl_pop"] = (vill["pop"] * fshare).round().astype(int)
vill["fl_65"] = (vill["pop65"] * fshare).round().astype(int)
print("villages touching flood area:", int((vill["fl_pct"] > 0).sum()), "estimated people:", int(vill["fl_pop"].sum()))

# "nearest shelter" candidates: a real location (approximate points never count), outside the hazard,
# registered for that hazard in 適用災害類別, and not an outdoor-only open space (no use in a typhoon or flood)
reg_slope = sh["hazards"].str.contains("土石流|坡地災害")
reg_flood = sh["hazards"].str.contains("水災")
# outdoor-only by the 室內/室外 flags, or by 室外/戶外 anywhere in the name (some flags contradict the name)
not_open_only = ~(((sh["indoor"] == 0) & (sh["outdoor"] == 1)) | sh["name"].str.contains("室外|戶外"))
safe = sh[(sh["near_hazard"] == 0) & (sh["approx"] == 0) & reg_slope & not_open_only]
safe_f = sh[(sh["flood_hz"] == 0) & (sh["approx"] == 0) & reg_flood & not_open_only]
print("nearest-shelter candidates: slope", len(safe), "flood", len(safe_f), "of", len(sh))


def nearest_safe(points, pool=None, sfx=""):
    """Nearest shelter (and nearest one fit for vulnerable people) from pool; sfx "_f" = the flood version."""
    pool = safe if pool is None else pool
    j = gpd.sjoin_nearest(points[["geometry"]], pool[["name", "weak_ok", "geometry"]],
                          how="left", distance_col="dist_m")
    j = j[~j.index.duplicated()]
    points = points.copy()
    points["near_shelter" + sfx] = j["name"]
    points["dist_m" + sfx] = j["dist_m"].round().astype("Int64")
    jw = gpd.sjoin_nearest(points[["geometry"]], pool[pool["weak_ok"] == 1][["name", "geometry"]],
                           how="left", distance_col="dist_w")
    jw = jw[~jw.index.duplicated()]
    points["near_weak" + sfx] = jw["name"]
    points["dist_weak" + sfx] = jw["dist_w"].round().astype("Int64")
    return points


# ---------------------------------------------------------------- isolated settlements
iso = pd.read_csv(RAW / "isolated.csv", dtype=str, encoding="utf-8-sig")
from pyproj import Transformer
_tm2 = Transformer.from_crs(M, LL, always_xy=True)


def fix_coord(xs, ys):
    """The register mixes formats: decimal degrees, DDDMMSS.ss, TWD97 metres (x/y swapped), missing dot."""
    try:
        x, y = float(xs), float(ys)
    except (TypeError, ValueError):
        return None
    if 118 <= x <= 123 and 21.5 <= y <= 26.5:
        return x, y
    if 1180000 <= x <= 1230000 and 213000 <= y <= 263000:            # DDDMMSS.ss
        lon = int(x // 10000) + int(x // 100 % 100) / 60 + (x % 100) / 3600
        lat = int(y // 10000) + int(y // 100 % 100) / 60 + (y % 100) / 3600
        return lon, lat
    for a, b in ((x, y), (y, x)):                                        # TWD97 TM2 metres
        if 140000 <= a <= 360000 and 2420000 <= b <= 2800000:
            return _tm2.transform(a, b)
    if 118e6 <= x <= 123e6 and 21.5 <= y <= 26.5:                        # missing decimal point
        return x / 1e6, y
    return None


vill_rep = {k: g for k, g in zip(vill["county"] + vill["town"] + vill["vill"], vill.geometry.representative_point().to_crs(LL))}
lons, lats, approx = [], [], []
for _, r in iso.iterrows():
    c = fix_coord(r["該處易成孤島地區代表中心點位座標WGS84經度"], r["該處易成孤島地區代表中心點位座標WGS84緯度"])
    if c is None:   # fall back to the centre of the village named in the record
        name = str(r["易成孤島地區名稱"])
        # 台/臺 normalised on both sides: the village layer keeps some official 台 spellings (霧台村)
        pre = (str(r["縣市"]).strip() + str(r["鄉鎮市區"]).strip()).replace("台", "臺")
        nm = name.replace("台", "臺")
        hit = next((g for k, g in vill_rep.items() if (kn := k.replace("台", "臺")).startswith(pre)
                    and kn[len(pre):] and kn[len(pre):] in nm), None)
        c = (hit.x, hit.y) if hit is not None else (None, None)
        approx.append(1)
    else:
        approx.append(0)
    lons.append(c[0]); lats.append(c[1])
iso["lon"], iso["lat"], iso["approx"] = lons, lats, approx
print("settlement coordinates fixed/approximated:", int(iso["approx"].sum()), "dropped:", int(iso["lon"].isna().sum()))
iso = iso[pd.to_numeric(iso["lon"], errors="coerce").between(118, 123)].copy()
st = gpd.GeoDataFrame(pd.DataFrame({
    "name": iso["易成孤島地區名稱"].str.strip(),
    "county": iso["縣市"].str.strip(), "town": iso["鄉鎮市區"].str.strip(),
    "hh": num(iso["孤島地區總戶數"]), "pop": num(iso["孤島地區總人數"]),
    "elder": num(iso["年齡65歲以上長者人數"]), "infant": num(iso["嬰幼兒人數"]),
    "critical": num(iso["需緊急就醫重大傷病者人數"]),
    "walk_h": pd.to_numeric(iso["距離公所或相鄰公所步行時間_小時"], errors="coerce"),
    "c_flood": num(iso["可能形成孤島原因_水災或淹水"]),
    "c_debris": num(iso["可能形成孤島原因_土石流或潛勢區"]),
    "c_road": num(iso["可能形成孤島原因_道路或橋梁中斷"]),
    "history": num(iso["是否曾發生災例"]),
    "supplies": iso["形成孤島時所需外界支援特殊補給品及醫材"].fillna("").str.strip().replace("0", ""),
    "year": iso["年度"].str.strip(), "approx": iso["approx"].astype(int),
}), geometry=gpd.points_from_xy(iso["lon"], iso["lat"]), crs=LL).to_crs(M)
st = nearest_safe(near_hazard(st))
st = nearest_safe(flood_at(st), safe_f, "_f")
# priority score for the evacuation list: vulnerable people first, then remoteness and hazard
st["priority"] = (st["critical"] * 10 + st["elder"] + st["infant"] +
                  st["walk_h"].fillna(0) * 20 + st["near_hazard"] * 50).round().astype(int)
st["priority_f"] = (st["critical"] * 10 + st["elder"] + st["infant"] +      # the same, with the flood check
                    st["walk_h"].fillna(0) * 20 + st["flood_hz"] * 50).round().astype(int)
iso_year = st["year"].mode().iloc[0] if len(st) else ""

# ---------------------------------------------------------------- elderly / long-term care facilities
rows = []
for f in glob.glob(str(RAW / "ltc" / "*.csv")):
    for enc in ("utf-8-sig", "cp950"):
        try:
            rows.append(pd.read_csv(f, dtype=str, encoding=enc))
            break
        except Exception:
            continue
ltc = pd.concat(rows, ignore_index=True)
ltc["area"] = ltc["區域別"].fillna("").str.replace("台", "臺").str.strip()
ltc["addr"] = ltc["地址"].fillna("").str.strip()
towns_df = vill[["county", "town"]].drop_duplicates()
area2ct = {c + t: (c, t) for c, t in zip(towns_df["county"], towns_df["town"])}
vill_pts = vill.copy()
vill_pts["geometry"] = vill.geometry.representative_point()
vpt = {k: g for k, g in zip(vill_pts["county"] + vill_pts["town"] + vill_pts["vill"], vill_pts.geometry)}
town_pts = vill.dissolve(by=["county", "town"]).geometry.representative_point()
geo, prec, cty, twn, vl = [], [], [], [], []
for a, ad in zip(ltc["area"], ltc["addr"]):
    ct = area2ct.get(a)
    if not ct:
        geo.append(None); prec.append(""); cty.append(""); twn.append(""); vl.append(""); continue
    # the address starts with the village name: match it against this town's real village names (longest first),
    # so names that themselves contain 村 or 里 (三村里, 仁里里) are not cut short
    adn = ad.replace("台", "臺")
    v = next((v for v in town_vills.get(ct, []) if adn.startswith(v.replace("台", "臺"))), None)
    if v:
        geo.append(vpt[a + v]); prec.append("村里"); vl.append(v)
    else:
        geo.append(town_pts.get(ct)); prec.append("鄉鎮"); vl.append("")
    cty.append(ct[0]); twn.append(ct[1])
lt = gpd.GeoDataFrame(pd.DataFrame({
    "name": ltc["機構名稱"].str.strip(), "type": ltc["機構屬性"].fillna("").str.strip(),
    "county": cty, "town": twn, "vill": vl, "addr": ltc["area"] + ltc["addr"],
    "beds": num(ltc["核定總床位數"]), "residents": num(ltc["實際收容總人數"]),
    "ltc_beds": num(ltc["長照床數"]), "dementia": num(ltc["失智床數"]),
    "tube": num(ltc["管路養護床數"]), "grade": ltc["評鑑"].fillna("").str.strip(),
    "loc": prec}), geometry=geo, crs=M)
lt = lt[lt.geometry.notna()]
# location is only a village/town centre, so the hazard check is "is there a hazard in its village"
lt = lt.merge(vill[["county", "town", "vill", "debris_n", "fl_pct"]], on=["county", "town", "vill"], how="left")
lt = gpd.GeoDataFrame(lt, geometry="geometry", crs=M)
lt["vill_hazard"] = lt["debris_n"].fillna(0).astype(int)
lt["vill_flood"] = lt["fl_pct"].fillna(0).round(1)   # % of its village in the >= 0.5 m flood area (village-level only)
lt = nearest_safe(lt)
lt = nearest_safe(lt, safe_f, "_f")
print("ltc facilities:", len(lt), "located at village:", int((lt["loc"] == "村里").sum()))

# ---------------------------------------------------------------- write docs data
vs = vill.copy()
vs["geometry"] = vs.geometry.simplify(70, preserve_topology=True)
write(vs, "villages.geojson", ["code", "county", "town", "vill", "pop", "pop65", "pct65",
                               "cap", "gap", "cover", "debris_n", "fl_pct", "fl_pop", "fl_65"], precision=4)
write(sh, "shelters.geojson", ["sid", "name", "addr", "county", "town", "vill", "cap", "serves",
                               "hazards", "indoor", "outdoor", "weak_ok", "near_hazard", "hazard_note", "approx", "moved",
                               "flood_cls", "fl_conflict"])
st["stid"] = np.arange(len(st))  # stable key for pipeline/roads.py outputs
write(st, "settlements.geojson", ["stid", "name", "county", "town", "hh", "pop", "elder", "infant", "critical",
                                  "walk_h", "c_flood", "c_debris", "c_road", "history", "supplies",
                                  "near_hazard", "hazard_note", "near_shelter", "dist_m",
                                  "near_weak", "dist_weak", "priority", "approx",
                                  "flood_cls", "near_shelter_f", "dist_m_f", "near_weak_f", "dist_weak_f", "priority_f"])
write(lt, "ltc.geojson", ["name", "type", "county", "town", "vill", "addr", "beds", "residents",
                          "ltc_beds", "dementia", "tube", "grade", "loc", "vill_hazard",
                          "near_shelter", "dist_m", "near_weak", "dist_weak",
                          "vill_flood", "near_shelter_f", "dist_m_f", "near_weak_f", "dist_weak_f"])
ds = debris.copy()
ds["geometry"] = ds.geometry.simplify(10)
write(ds, "debris.geojson", ["no", "name", "risk", "county", "town", "vill"])

# landslides: one file per county, loaded on demand
county_poly = vill.dissolve(by="county")[["geometry"]].reset_index()
lc = land.copy()
lc["geometry"] = lc.geometry.simplify(8, preserve_topology=True)
lc["pt"] = land.geometry.representative_point()
lj = gpd.sjoin(gpd.GeoDataFrame(lc[["pt"]], geometry="pt", crs=M), county_poly, how="left", predicate="within")
lj = lj[~lj.index.duplicated()]
lc["county"] = lj["county"]
counties = {}
for cname, g in lc.dropna(subset=["county"]).groupby("county"):
    g = gpd.GeoDataFrame(g[["geometry"]], geometry="geometry", crs=M)
    g = g[g.area > 0]
    if len(g):
        cid = vill[vill["county"] == cname]["code"].iloc[0][:5]
        write(g, f"landslide/{cid}.geojson", [], precision=5)
        counties[cname] = {"id": cid, "n": len(g)}

# flood areas (>= 0.5 m) for the map: one file per county, loaded on demand, depth class as "c"
(OUT / "flood").mkdir(parents=True, exist_ok=True)
fc = fl.copy()
fc["geometry"] = fc.geometry.simplify(10, preserve_topology=True)
fc["pt"] = fl.geometry.representative_point()
fc = fc[fc.area > 400]                       # drop slivers smaller than one 20 m model cell
fj2 = gpd.sjoin(gpd.GeoDataFrame(fc[["pt"]], geometry="pt", crs=M), county_poly, how="left", predicate="within")
fj2 = fj2[~fj2.index.duplicated()]
fc["county"] = fj2["county"]
flood_counties = {}
for cname, g in fc.dropna(subset=["county"]).groupby("county"):
    g = gpd.GeoDataFrame(g[["Class", "geometry"]].rename(columns={"Class": "c"}), geometry="geometry", crs=M)
    cid = vill[vill["county"] == cname]["code"].iloc[0][:5]
    write(g, f"flood/{cid}.geojson", ["c"], precision=5)
    flood_counties[cname] = {"id": cid, "n": len(g)}
print("flood files:", len(flood_counties), "polygons:", sum(v["n"] for v in flood_counties.values()))

# search index: towns with bounding boxes and summary numbers
tw = vill.dissolve(by=["county", "town"], aggfunc={"pop": "sum", "pop65": "sum", "cap": "sum", "fl_pop": "sum", "fl_65": "sum"}).reset_index()
tw = tw.to_crs(LL)
b = tw.bounds
towns = [{"county": r["county"], "town": r["town"], "pop": int(r["pop"]), "pop65": int(r["pop65"]), "cap": int(r["cap"]),
          "fl_pop": int(r["fl_pop"]), "fl_65": int(r["fl_65"]),
          "bbox": [round(b.at[i, "minx"], 4), round(b.at[i, "miny"], 4), round(b.at[i, "maxx"], 4), round(b.at[i, "maxy"], 4)]}
         for i, r in tw.iterrows()]
cb = county_poly.to_crs(LL).bounds
county_list = [{"county": r.county, "id": vill[vill["county"] == r.county]["code"].iloc[0][:5],
                "landslide": counties.get(r.county, {}).get("n", 0),
                "flood": flood_counties.get(r.county, {}).get("n", 0),
                "bbox": [round(cb.at[i, c], 4) for c in ("minx", "miny", "maxx", "maxy")]}
               for i, r in county_poly.iterrows()]
meta = {
    "built": date.today().isoformat(), "pop_month": pop_month, "isolated_year": iso_year,
    "buffer_m": BUF, "counts": {"shelters": len(sh), "shelters_near_hazard": int(sh["near_hazard"].sum()),
                                "shelters_moved_osm": int((sh["moved"] == "osm").sum()), "shelters_approx": int(sh["approx"].sum()),
                                "settlements": len(st), "ltc": len(lt), "villages": len(vill),
                                "debris": len(debris), "landslide": len(land),
                                "shelters_flood": int(sh["flood_hz"].sum()), "shelters_fl_conflict": int(sh["fl_conflict"].sum()),
                                "flood_km2": float(round(fl.area.sum() / 1e6, 1)), "flood_pop": int(vill["fl_pop"].sum())},
    "flood": {"scenario": "24 小時 500 毫米", "min_depth_m": 0.5, "source": "經濟部水利署第三代淹水潛勢圖"},
    "towns": towns, "counties": county_list,
}
(OUT / "meta.json").write_text(json.dumps(meta, ensure_ascii=False), encoding="utf-8")
print("meta:", meta["counts"], "pop month", pop_month)
# review file for the "?" repair (raw/ is not published)
(RAW / "fix_q_log.tsv").write_text(
    "".join(f"{c}\t{t}\t{a}\t{b}\n" for (c, t, a), b in sorted(Q_LOG.items(), key=lambda kv: (str(kv[0][0]), str(kv[0][1])))),
    encoding="utf-8")
print("'?' repaired:", sum("□" not in v for v in Q_LOG.values()), "of", len(Q_LOG), "texts; see raw/fix_q_log.tsv")
