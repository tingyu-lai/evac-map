"""Step 2b: road analysis on the OpenStreetMap road network (© OpenStreetMap contributors, ODbL).

Run after process.py. Reads raw/taiwan.osm.pbf, the raw debris / landslide / village layers and
docs/data/{shelters,settlements}.geojson. Writes:
  docs/data/crossings.geojson  where a road crosses a debris-flow stream or runs through a landslide,
                               with what would lose its road to every hospital if that spot were cut
  docs/data/routes.geojson     per isolated-prone settlement: road route to the nearest hospital
                               and to the nearest safe shelter
  docs/data/road_stats.json    per settlement / village / town numbers the page merges in
  docs/data/hospitals.geojson  OSM hospitals, with the flood depth class where one is in the >= 0.5 m flood area

Method (stated on the page):
  * graph = OSM public roads (motorway … residential; no tracks, service roads or paths),
    undirected, weight = length in metres; nodes where ways meet.
  * crossing = road crosses a debris-flow stream, or runs within SLIDE_BUF m of a mapped landslide.
  * "outward route" = shortest road route to the nearest hospital (OSM, name contains 醫院;
    nursing homes, home-care / outpatient offices, group homes, first-aid posts and 中醫醫院/中醫診所 left out).
  * a crossing "cuts off" a place when the road segment it sits on is the only link
    (a graph bridge) between that place and every hospital; places = OSM named villages/hamlets,
    the isolated-prone settlements, and villages with >= VILL_SHARE of their road nodes behind it.
  * villages: road km to the nearest hospital and crossings on the way, median over their road nodes.
"""
import json, os, sys, time
from pathlib import Path

import geopandas as gpd
import numpy as np
import pandas as pd
import shapely
from scipy.sparse import csr_matrix
from scipy.sparse.csgraph import connected_components, dijkstra

ROOT = Path(__file__).resolve().parent.parent
RAW = ROOT / "raw"
OUT = ROOT / "docs" / "data"
M, LL = "EPSG:3826", "EPSG:4326"
PBF = RAW / "taiwan.osm.pbf"
os.environ["OSM_CONFIG_FILE"] = str(Path(__file__).with_name("osmconf.ini"))
os.environ.setdefault("OSM_MAX_TMPFILE_SIZE", "4000")
os.environ.setdefault("OGR_INTERLEAVED_READING", "YES")

DRIVE = ["motorway", "motorway_link", "trunk", "trunk_link", "primary", "primary_link",
         "secondary", "secondary_link", "tertiary", "tertiary_link", "unclassified",
         "residential", "living_street", "road"]
CLASS_ZH = {"motorway": "國道", "trunk": "快速公路／省道", "primary": "省道／主要道路", "secondary": "縣道",
            "tertiary": "鄉道", "unclassified": "一般道路", "residential": "社區道路", "living_street": "社區道路",
            "road": "道路"}
SNAP_MAX = 1500   # m: a settlement farther than this from any public road is flagged
NEAR_MAX = 5000    # m: name a crossing after the nearest OSM settlement within this distance
SLIDE_BUF = 30    # m: a road this close to a mapped landslide counts as exposed (slope failure above / below)
VILL_SHARE = 0.5  # a village counts as cut off when at least this share of its road nodes is behind the cut

t0 = time.time()


def log(*a):
    print(f"[{time.time() - t0:5.0f}s]", *a, flush=True)


def shp(folder):
    files = sorted((RAW / folder).rglob("*.shp"), key=lambda p: p.stat().st_size, reverse=True)
    return gpd.read_file(files[0])


# ---------------------------------------------------------------- read OSM
def read_osm(layer, where, columns):
    return gpd.read_file(PBF, layer=layer, where=where, columns=columns)


roads = read_osm("lines", "highway IN (%s)" % ",".join(f"'{c}'" for c in DRIVE),
                 ["osm_id", "name", "highway", "ref", "bridge", "tunnel"])
roads = roads.to_crs(M).explode(index_parts=False, ignore_index=True)
roads = roads[roads.geom_type == "LineString"].reset_index(drop=True)
log("road ways:", len(roads))

hp = read_osm("points", "amenity='hospital' OR healthcare='hospital'", ["name"])
hm = read_osm("multipolygons", "amenity='hospital' OR healthcare='hospital'", ["name"])
hm["geometry"] = hm.geometry.representative_point()
hosp = pd.concat([hp, hm], ignore_index=True).to_crs(M)
hosp = hosp[hosp["name"].fillna("").str.contains("醫院") & ~hosp["name"].fillna("").str.contains("動物|寵物|獸醫")]
# names with 醫院 that are not a hospital one can be taken to: nursing homes, home-care and outpatient offices,
# group homes (…社區), first-aid posts (…站) and Chinese-medicine clinics
# (中醫醫院|中醫診所, not 中醫: 臺中醫院 contains 中醫)
hosp = hosp[~hosp["name"].str.contains("護理之家|護理所|居家|門診|社區|中醫醫院|中醫診所") & ~hosp["name"].str.endswith("站")]
hosp["k"] = hosp["name"] + (hosp.geometry.x // 300).astype(int).astype(str) + (hosp.geometry.y // 300).astype(int).astype(str)
hosp = hosp.drop_duplicates("k").reset_index(drop=True)
log("hospitals:", len(hosp))
# named settlements (部落、聚落) mapped in OSM, used to say *who* is behind a cut
places = read_osm("points", "place IN ('village','hamlet','isolated_dwelling')", None).to_crs(M)
# OSM "name" often appends a romanised name ("寶山 Ciusinlun", from name:bnn) that no official source
# confirms, so show only the Chinese: name:zh when mapped, else name without its non-Chinese tail.
zh = places[[c for c in places.columns if c in ("name_zh", "name:zh")][0]]
cjk = places["name"].fillna("").str.extract(r"^([\u3400-\u9fff\U00020000-\U0002ffff（）()·．]+)")[0]
places["name"] = zh.where(zh.fillna("").str.len() > 0, cjk)
places = places[places["name"].fillna("").str.len() > 0].reset_index(drop=True)
log("named places:", len(places))

# ---------------------------------------------------------------- build graph (nodes where ways meet)
coords, li = shapely.get_coordinates(roads.geometry.values, return_index=True)
key = np.round(coords[:, 0] * 100).astype(np.int64) * 1_000_000_000 + np.round(coords[:, 1] * 100).astype(np.int64)
uniq, vid = np.unique(key, return_inverse=True)
nL = len(roads)
pl, plc = np.unique(vid.astype(np.int64) * nL + li, return_counts=True)
ways_at = np.bincount(pl // nL, minlength=len(uniq))
loop_v = np.zeros(len(uniq), bool)
loop_v[pl[plc > 1] // nL] = True
first = np.r_[True, li[1:] != li[:-1]]
last = np.r_[li[1:] != li[:-1], True]
isnode = (ways_at >= 2)[vid] | loop_v[vid] | first | last

nv = np.flatnonzero(isnode)
same = li[nv[:-1]] == li[nv[1:]]
a, b = nv[:-1][same], nv[1:][same]
lens = b - a + 1
flat = np.arange(lens.sum()) - np.repeat(np.cumsum(lens) - lens, lens) + np.repeat(a, lens)
eg = shapely.linestrings(coords[flat], indices=np.repeat(np.arange(len(a)), lens))
node_vid, uv = np.unique(np.r_[vid[a], vid[b]], return_inverse=True)
u, v = uv[:len(a)], uv[len(a):]
first_occ = np.empty(len(uniq), np.int64)
first_occ[vid[::-1]] = np.arange(len(vid))[::-1]
node_xy = coords[first_occ[node_vid]]
N = len(node_vid)

edges = gpd.GeoDataFrame({"u": u, "v": v, "way": li[a]}, geometry=eg, crs=M)
edges["len"] = edges.length
edges = edges[(edges["u"] != edges["v"]) & (edges["len"] > 0)].reset_index(drop=True)
for c in ["name", "highway", "ref", "bridge", "tunnel"]:
    edges[c] = roads[c].fillna("").astype(str).values[edges["way"].values]
E = len(edges)
U, V, W = edges["u"].values, edges["v"].values, edges["len"].values
log(f"graph: {N} nodes, {E} edges")
del coords, li, key, uniq, vid, pl, plc

# shortest-path matrix (parallel edges -> keep the shortest)
pe = pd.DataFrame({"a": np.minimum(U, V), "b": np.maximum(U, V), "w": W, "e": np.arange(E)}).sort_values("w")
pe = pe.drop_duplicates(["a", "b"])
G = csr_matrix((np.r_[pe.w, pe.w], (np.r_[pe.a, pe.b], np.r_[pe.b, pe.a])), shape=(N, N))
pair_edge = dict(zip(zip(pe.a.tolist(), pe.b.tolist()), pe.e.tolist()))
del pe


# ---------------------------------------------------------------- graph bridges (iterative Tarjan, edge ids)
def find_bridges(N, U, V):
    src = np.r_[U, V]
    order = np.argsort(src, kind="stable")
    dst = np.r_[V, U][order].tolist()
    eid = np.r_[np.arange(len(U)), np.arange(len(U))][order].tolist()
    start = np.searchsorted(src[order], np.arange(N + 1)).tolist()
    disc, low = [-1] * N, [0] * N
    br = np.zeros(len(U), bool)
    t = 0
    for s in range(N):
        if disc[s] != -1:
            continue
        disc[s] = low[s] = t; t += 1
        stack = [[s, -1, start[s]]]
        while stack:
            top = stack[-1]
            n, pedge, i = top
            if i < start[n + 1]:
                top[2] = i + 1
                w, e = dst[i], eid[i]
                if e == pedge:
                    continue
                if disc[w] == -1:
                    disc[w] = low[w] = t; t += 1
                    stack.append([w, e, start[w]])
                elif disc[w] < low[n]:
                    low[n] = disc[w]
            else:
                stack.pop()
                if stack:
                    p = stack[-1][0]
                    if low[n] < low[p]:
                        low[p] = low[n]
                    if low[n] > disc[p]:
                        br[pedge] = True
    return br


is_bridge = find_bridges(N, U, V)
log("graph bridges:", int(is_bridge.sum()))

# 2-edge-connected components and the bridge tree
nb = ~is_bridge
_, comp = connected_components(csr_matrix((np.ones(nb.sum() * 2), (np.r_[U[nb], V[nb]], np.r_[V[nb], U[nb]])), shape=(N, N)),
                               directed=False)
nC = comp.max() + 1

# ---------------------------------------------------------------- snap places to nodes
nodes = gpd.GeoDataFrame({"n": np.arange(N)}, geometry=gpd.points_from_xy(node_xy[:, 0], node_xy[:, 1]), crs=M)


def snap(gdf):
    j = gpd.sjoin_nearest(gdf[["geometry"]], nodes, how="left", distance_col="snap")
    j = j[~j.index.duplicated()]
    return j["n"].values.astype(int), j["snap"].values


hosp["node"], hosp["snap"] = snap(hosp)
hosp_nodes = np.unique(hosp["node"].values)
has_h = np.zeros(nC, bool)
has_h[comp[hosp_nodes]] = True

# villages: full-resolution boundaries, population from the published file
vill = shp("village_shp").to_crs(M)[["VILLCODE", "COUNTYNAME", "TOWNNAME", "VILLNAME", "geometry"]]
vill.columns = ["code", "county", "town", "vill", "geometry"]
# read as plain JSON: GDAL would turn codes like "09007010001" into numbers and drop the leading zero
vpub = pd.DataFrame([f["properties"] for f in json.loads((OUT / "villages.geojson").read_text(encoding="utf-8"))["features"]])[["code", "pop"]]
vill = vill.merge(vpub.astype({"code": str}), on="code", how="inner").reset_index(drop=True)
log("villages:", len(vill))
assert len(vill) > 7000, "village code join failed"

# hospitals inside the >= 0.5 m area of the 24 h 500 mm flood-potential map (經濟部水利署); see process.py
fl = shp("flood500_shp").to_crs(M)
fl = fl[fl["Class"] >= 2][["Class", "geometry"]].explode(index_parts=False, ignore_index=True)
fl["geometry"] = shapely.make_valid(fl.geometry.values)
fl = fl.explode(index_parts=False, ignore_index=True)
fl = fl[fl.geom_type == "Polygon"].reset_index(drop=True)
hj = gpd.sjoin(hosp[["geometry"]], fl, how="left", predicate="within")
hosp["fl"] = hj.groupby(level=0)["Class"].max().reindex(hosp.index).fillna(0).astype(int)
hl = gpd.sjoin(hosp[["geometry"]], vill[["county", "town", "geometry"]], how="left", predicate="within")
hl = hl[~hl.index.duplicated()]
hosp["county"], hosp["town"] = hl["county"].fillna(""), hl["town"].fillna("")
log("hospitals in flood area (>= 0.5 m):", int((hosp["fl"] >= 2).sum()), "of", len(hosp))
ho = hosp[["name", "county", "town", "fl", "geometry"]].to_crs(LL)
hfc = json.loads(ho.to_json(drop_id=True, ensure_ascii=False))
for f in hfc["features"]:
    f["geometry"]["coordinates"] = [round(x, 5) for x in f["geometry"]["coordinates"]]
    if not f["properties"]["fl"]:
        del f["properties"]["fl"]
(OUT / "hospitals.geojson").write_text(json.dumps(hfc, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
nj = gpd.sjoin(nodes, vill[["geometry"]], how="left", predicate="within")
nj = nj[~nj.index.duplicated()]
node_vill = nj["index_right"].fillna(-1).astype(int).values
vill_nodes_total = np.bincount(node_vill[node_vill >= 0], minlength=len(vill))

st = gpd.read_file(OUT / "settlements.geojson").to_crs(M)
st["node"], st["snap"] = snap(st)
sh = gpd.read_file(OUT / "shelters.geojson").to_crs(M)
sh["node"], sh["snap"] = snap(sh)
places["node"], places["snap"] = snap(places)
places = places[places["snap"] <= 500].reset_index(drop=True)
log("snapped: settlements median", round(float(np.median(st["snap"]))), "m; >", SNAP_MAX, "m:", int((st["snap"] > SNAP_MAX).sum()))

# ---------------------------------------------------------------- bridge tree: which side of each bridge has no hospital
bi = np.flatnonzero(is_bridge)
cu, cv = comp[U[bi]], comp[V[bi]]
tsrc = np.r_[cu, cv]
order = np.argsort(tsrc, kind="stable")
tdst = np.r_[cv, cu][order].tolist()
tbr = np.r_[bi, bi][order].tolist()
tstart = np.searchsorted(tsrc[order], np.arange(nC + 1)).tolist()
tin, tout = np.full(nC, -1), np.zeros(nC, int)
parent_bridge = np.full(nC, -1)
tree_has_h = np.zeros(nC, bool)
clock = 0
roots = list(np.flatnonzero(has_h)) + list(range(nC))
for r in roots:
    if tin[r] != -1:
        continue
    members = []
    tin[r] = clock; clock += 1; members.append(r)
    stack = [[r, tstart[r]]]
    while stack:
        top = stack[-1]
        c, i = top
        if i < tstart[c + 1]:
            top[1] = i + 1
            w = tdst[i]
            if tin[w] == -1:
                tin[w] = clock; clock += 1; members.append(w)
                parent_bridge[w] = tbr[i]
                stack.append([w, tstart[w]])
        else:
            tout[c] = clock - 1
            stack.pop()
    tree_has_h[members] = has_h[r]   # root has a hospital iff the tree has one (hospital comps are tried first)

by_tin = np.empty(nC, int)
by_tin[tin] = np.arange(nC)
h_prefix = np.r_[0, np.cumsum(has_h[by_tin])]
node_t = tin[comp]
node_sorted = np.argsort(node_t, kind="stable")
node_t_sorted = node_t[node_sorted]
child_of = {int(parent_bridge[c]): c for c in np.flatnonzero(parent_bridge >= 0)}


def cut_nodes(e):
    """Nodes that lose every road to a hospital if edge e is cut (empty array if none)."""
    c = child_of.get(int(e))
    if c is None or not tree_has_h[c]:
        return None
    if h_prefix[tout[c] + 1] - h_prefix[tin[c]] > 0:
        return None
    lo = np.searchsorted(node_t_sorted, tin[c], "left")
    hi = np.searchsorted(node_t_sorted, tout[c], "right")
    return node_sorted[lo:hi]


reach_h = tree_has_h[comp]
log("nodes with no road to any hospital (data gaps, islands):", int((~reach_h).sum()))

# ---------------------------------------------------------------- crossings
debris = shp("debris_shp").to_crs(M).rename(columns={"Debrisno": "no", "Name": "dname"})[["no", "dname", "geometry"]]
debris[["no", "dname"]] = debris[["no", "dname"]].fillna("")
land = shp("landslide_shp").to_crs(M)[["DATE", "Area", "geometry"]]
land["geometry"] = land.geometry.buffer(0)
land["lid"] = np.arange(len(land))

ed = edges[["geometry"]].copy()
ed["e"] = np.arange(E)
ed = ed[~edges["tunnel"].isin(["yes", "building_passage", "culvert"]).values]   # roads inside tunnels are not exposed
jd = gpd.sjoin(ed, debris, predicate="intersects")
pts = shapely.intersection(jd.geometry.values, debris.geometry.values[jd["index_right"].values])
pts = shapely.get_geometry(pts, 0)
pts = np.where(shapely.get_type_id(pts) == 0, pts, shapely.point_on_surface(pts))
cd = pd.DataFrame({"e": jd["e"].values, "kind": "D", "hz": jd["no"].values, "hzname": jd["dname"].values,
                   "ldate": "", "larea": 0, "geometry": pts})
log("debris crossings:", len(cd))

# one point per road segment and nearby landslide: the spot on the road closest to the landslide
jl = gpd.sjoin(ed, land, predicate="dwithin", distance=SLIDE_BUF)
near = shapely.get_point(shapely.shortest_line(jl.geometry.values, land.geometry.values[jl["index_right"].values]), 0)
# DATE = date of the satellite image the landslide was mapped on (not when it slid)
lj = land.iloc[jl["index_right"].values]
cl = pd.DataFrame({"e": jl["e"].values, "kind": "L", "hz": "", "hzname": "",
                   "ldate": lj["DATE"].fillna("").astype(str).values, "larea": lj["Area"].fillna(0).round().astype(int).values,
                   "geometry": near})
log("landslide crossings:", len(cl))

cx = gpd.GeoDataFrame(pd.concat([cd, cl], ignore_index=True), geometry="geometry", crs=M)
# merge crossings of the same kind on the same segment that are within 150 m of each other
cx["cell"] = (cx.geometry.x // 150).astype(int).astype(str) + "_" + (cx.geometry.y // 150).astype(int).astype(str)
cx = cx.drop_duplicates(["e", "kind", "hz", "cell"]).reset_index(drop=True)
loc = gpd.sjoin(cx[["geometry"]], vill[["county", "town", "vill", "geometry"]], how="left", predicate="within")
loc = loc[~loc.index.duplicated()]
cx[["county", "town", "vill"]] = loc[["county", "town", "vill"]].fillna("").values
# label each crossing by the nearest named settlement, so several on one road can be told apart
nr = gpd.sjoin_nearest(cx[["geometry"]], places[["name", "geometry"]], how="left", max_distance=NEAR_MAX, distance_col="near_m")
nr = nr[~nr.index.duplicated()]
cx["near"] = nr["name"].fillna("").values
cx["near_m"] = (nr["near_m"].fillna(-1) // 100 * 100).astype(int).values
log("crossings with a settlement within", NEAR_MAX, "m:", int((cx["near"] != "").sum()), "of", len(cx))
log("crossings located in a village:", int((cx["county"] != "").sum()), "of", len(cx), cx[["county", "town"]].head(2).values.tolist())

# what each crossing would cut off
edge_cut = {}
for e in np.unique(cx["e"].values[is_bridge[cx["e"].values]]):
    n = cut_nodes(e)
    if n is None or not len(n):
        continue
    vv = node_vill[n]
    vv = vv[vv >= 0]
    cnt = np.bincount(vv, minlength=len(vill)) if len(vv) else np.zeros(len(vill), int)
    share = np.divide(cnt, vill_nodes_total, out=np.zeros(len(vill)), where=vill_nodes_total > 0)
    most = np.flatnonzero(share >= VILL_SHARE)
    nset = set(n.tolist())
    stids = [int(s) for s, nd in zip(st["stid"], st["node"]) if nd in nset]
    pl = sorted({nm for nm, nd in zip(places["name"], places["node"]) if nd in nset})
    if not (len(most) or stids or pl):
        continue
    edge_cut[int(e)] = {"most": most[np.argsort(-share[most])], "share": share, "st": stids, "pl": pl}
log("road segments whose cut isolates someone:", len(edge_cut))

# ---------------------------------------------------------------- routes from settlements
dh, ph, sh_src = dijkstra(G, directed=True, indices=hosp_nodes, min_only=True, return_predecessors=True)
hosp_by_node = hosp.sort_values("snap").drop_duplicates("node").set_index("node")["name"].to_dict()
# same candidate rules as process.py: real location, outside the hazard, registered for it, not outdoor-only
open_only = ((sh["indoor"].fillna(0) == 0) & (sh["outdoor"].fillna(0) == 1)) | sh["name"].fillna("").str.contains("室外|戶外")
safe = sh[(sh["near_hazard"] == 0) & (sh["approx"].fillna(0) == 0) & sh["hazards"].fillna("").str.contains("土石流|坡地災害") & ~open_only]
safe_nodes = np.unique(safe["node"].values)
ds_, ps_, ss_src = dijkstra(G, directed=True, indices=safe_nodes, min_only=True, return_predecessors=True)
safe_by_node = safe.sort_values("snap").drop_duplicates("node").set_index("node")
weak = safe[safe["weak_ok"] == 1]
weak_nodes = np.unique(weak["node"].values)
dw, pw, sw_src = dijkstra(G, directed=True, indices=weak_nodes, min_only=True, return_predecessors=True)
weak_by_node = weak.sort_values("snap").drop_duplicates("node").set_index("node")
# the same two searches with the flood check instead of the debris/landslide one
safe_f = sh[(sh["flood_cls"].fillna(0) < 2) & (sh["approx"].fillna(0) == 0) & sh["hazards"].fillna("").str.contains("水災") & ~open_only]
dsf, psf, ssf_src = dijkstra(G, directed=True, indices=np.unique(safe_f["node"].values), min_only=True, return_predecessors=True)
safe_f_by_node = safe_f.sort_values("snap").drop_duplicates("node").set_index("node")
weak_f = safe_f[safe_f["weak_ok"] == 1]
dwf, pwf, swf_src = dijkstra(G, directed=True, indices=np.unique(weak_f["node"].values), min_only=True, return_predecessors=True)
weak_f_by_node = weak_f.sort_values("snap").drop_duplicates("node").set_index("node")
hosp_fl_by_node = hosp.sort_values("snap").drop_duplicates("node").set_index("node")["fl"].to_dict()
log("dijkstra done")


def path_edges(n, pred):
    out = []
    while pred[n] >= 0:
        p = pred[n]
        out.append(pair_edge[(min(n, p), max(n, p))])
        n = p
    return out


cx_by_edge = cx.groupby("e").groups
cx["on_route"] = [[] for _ in range(len(cx))]
route_feats, st_stats = [], {}
for _, s in st.iterrows():
    n, sid = int(s["node"]), int(s["stid"])
    rec = {"snap": round(float(s["snap"]))}
    if s["snap"] > SNAP_MAX or not reach_h[n] or not np.isfinite(dh[n]):
        rec["no_road"] = 1
        st_stats[sid] = rec
        continue
    pe_h = path_edges(n, ph)
    hz = sorted({i for e in pe_h for i in cx_by_edge.get(e, [])})
    for i in hz:
        cx.at[i, "on_route"].append(sid)
    spof = sorted({i for i in hz if int(cx.at[i, "e"]) in edge_cut and sid in edge_cut[int(cx.at[i, "e"])]["st"]})
    rec.update({"hosp": hosp_by_node.get(int(sh_src[n]), ""), "hosp_m": round(float(dh[n] + s["snap"])),
                "hosp_hz": len(hz), "hosp_hz_d": int((cx.loc[hz, "kind"] == "D").sum()) if hz else 0,
                "spof": len(spof), "spof_ids": spof})
    if hosp_fl_by_node.get(int(sh_src[n]), 0) >= 2:
        rec["hosp_fl"] = int(hosp_fl_by_node[int(sh_src[n])])
    geoms = [("hosp", pe_h)]
    if np.isfinite(ds_[n]):
        pe_s = path_edges(n, ps_)
        tgt = safe_by_node.loc[int(ss_src[n])]
        rec.update({"shel": tgt["name"], "shel_m": round(float(ds_[n] + s["snap"] + tgt["snap"])),
                    "shel_hz": len({i for e in pe_s for i in cx_by_edge.get(e, [])})})
        geoms.append(("shel", pe_s))
    if np.isfinite(dw[n]):
        tgt = weak_by_node.loc[int(sw_src[n])]
        rec.update({"weak": tgt["name"], "weak_m": round(float(dw[n] + s["snap"] + tgt["snap"]))})
    if np.isfinite(dsf[n]):
        pe_f = path_edges(n, psf)
        tgt = safe_f_by_node.loc[int(ssf_src[n])]
        rec.update({"fshel": tgt["name"], "fshel_m": round(float(dsf[n] + s["snap"] + tgt["snap"]))})
        geoms.append(("fshel", pe_f))
    if np.isfinite(dwf[n]):
        tgt = weak_f_by_node.loc[int(swf_src[n])]
        rec.update({"fweak": tgt["name"], "fweak_m": round(float(dwf[n] + s["snap"] + tgt["snap"]))})
    st_stats[sid] = rec
    for kind, pe_ in geoms:
        g = shapely.line_merge(shapely.union_all(edges.geometry.values[pe_])) if pe_ else None
        if g is not None and not g.is_empty:
            route_feats.append({"stid": sid, "kind": kind, "geometry": g.simplify(15)})
log("routes:", len(route_feats))

# ---------------------------------------------------------------- outputs
def road_label(ref, hw):
    """OSM Taiwan refs are bare numbers ('20', '20甲'); add the usual prefix by road class."""
    out = []
    for r in [x.strip() for x in str(ref or "").split(";") if x.strip()]:
        if not r[0].isdigit():
            out.append(r)
        elif hw.startswith("motorway"):
            out.append(f"國道{r}號")
        elif hw.startswith(("trunk", "primary")):
            out.append(f"台{r}線")
        elif hw.startswith("secondary"):
            out.append(f"縣道{r}")
        else:
            out.append(r)
    return "／".join(out)


vpop = vill["pop"].values
vname = (vill["county"] + vill["town"] + vill["vill"]).values
public = set(DRIVE) - {"residential", "living_street", "road"}
rows = []
for i, c in cx.iterrows():
    e = int(c["e"])
    cut = edge_cut.get(e)
    hw = edges.at[e, "highway"] or ""
    show = hw.replace("_link", "") in public or cut is not None or c["on_route"]
    if not show:
        continue
    rows.append({
        "cid": i, "kind": c["kind"], "hz": c["hz"] or "", "hzname": "" if c["hzname"] in ("-", "") else c["hzname"],
        "road": road_label(edges.at[e, "ref"], hw) or edges.at[e, "name"], "rname": edges.at[e, "name"],
        "cls": CLASS_ZH.get(hw.replace("_link", ""), "道路"),
        "bridge": int((edges.at[e, "bridge"] or "no") not in ("no", "")),
        "county": c["county"], "town": c["town"], "vill": c["vill"],
        "near": c["near"], "near_m": int(c["near_m"]) if c["near"] else None,
        "ldate": f"{c['ldate'][:4]}-{c['ldate'][4:6]}-{c['ldate'][6:8]}" if len(c["ldate"]) == 8 else "",
        "larea": int(c["larea"]) or None,
        "cut": int(cut is not None),
        "cut_v": [str(vill.at[k, "code"]) for k in cut["most"]][:80] if cut else [],
        "cut_vn": [f"{vname[k]}（約 {round(cut['share'][k] * 100)}%）" for k in cut["most"]][:12] if cut else [],
        "cut_vn_n": int(len(cut["most"])) if cut else 0,
        "cut_pl": cut["pl"][:20] if cut else [], "cut_pl_n": len(cut["pl"]) if cut else 0,
        "cut_st": cut["st"] if cut else [], "on_route": c["on_route"],
        "geometry": c["geometry"],
    })
out = gpd.GeoDataFrame(rows, geometry="geometry", crs=M).to_crs(LL)
for col in ["cut_v", "cut_vn", "cut_pl", "cut_st", "on_route"]:
    out[col] = out[col].map(lambda x: list(x))
fc = json.loads(out.to_json(drop_id=True, ensure_ascii=False))
for f in fc["features"]:
    f["geometry"]["coordinates"] = [round(x, 5) for x in f["geometry"]["coordinates"]]
    f["properties"] = {k: v for k, v in f["properties"].items() if v not in ("", [], None) or k in ("kind", "road")}
(OUT / "crossings.geojson").write_text(json.dumps(fc, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
log("crossings.geojson:", len(rows), "points,", (OUT / "crossings.geojson").stat().st_size // 1024, "KB")

rg = gpd.GeoDataFrame(route_feats, geometry="geometry", crs=M).to_crs(LL)
rj = json.loads(rg.to_json(drop_id=True))


def rnd(c):
    return [rnd(x) for x in c] if isinstance(c[0], (list, tuple)) else [round(c[0], 5), round(c[1], 5)]


for f in rj["features"]:
    f["geometry"]["coordinates"] = rnd(f["geometry"]["coordinates"])
(OUT / "routes.geojson").write_text(json.dumps(rj, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
log("routes.geojson:", (OUT / "routes.geojson").stat().st_size // 1024, "KB")

# villages: road distance to the nearest hospital and hazard crossings passed on the way,
# propagated down the shortest-path tree, then the median over the village's road nodes
ehz = np.bincount(cx["e"].values, minlength=E)
hzc = np.zeros(N, np.int32)
fin = np.flatnonzero(np.isfinite(dh))
for n in fin[np.argsort(dh[fin])].tolist():
    p = ph[n]
    if p >= 0:
        hzc[n] = hzc[p] + ehz[pair_edge[(min(n, p), max(n, p))]]
ok = (node_vill >= 0) & np.isfinite(dh)
vdf = pd.DataFrame({"v": node_vill[ok], "km": dh[ok] / 1000, "hz": hzc[ok]}).groupby("v").median()
vstats = {str(vill.at[k, "code"]): [round(float(r.km), 1), int(round(r.hz))] for k, r in vdf.iterrows()}
vill_noroad = vill_nodes_total == 0
spof_v = sum(1 for e in edge_cut.values() if len(e["most"]))
towns = {}
for r in rows:
    k = f'{r["county"]}{r["town"]}'
    t = towns.setdefault(k, {"n": 0, "cut": 0})
    t["n"] += 1
    t["cut"] += r["cut"]
stats = {"settlements": st_stats, "villages": vstats, "towns": towns,
         "meta": {"osm_date": time.strftime("%Y-%m-%d", time.localtime(PBF.stat().st_mtime)),
                  "hospitals": len(hosp), "hospitals_flood": int((hosp["fl"] >= 2).sum()), "places": len(places), "ways": int(len(roads)), "crossings": len(rows),
                  "crossings_d": sum(1 for r in rows if r["kind"] == "D"),
                  "crossings_cut": sum(r["cut"] for r in rows),
                  "cuts_with_most_of_a_village": spof_v, "villages_noroad": int(vill_noroad.sum()),
                  "villages_with_route": len(vstats),
                  "snap_max": SNAP_MAX, "slide_buf": SLIDE_BUF, "vill_share": VILL_SHARE}}
(OUT / "road_stats.json").write_text(json.dumps(stats, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
log("road_stats:", stats["meta"])
