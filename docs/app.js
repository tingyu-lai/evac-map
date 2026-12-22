/* 全臺防災疏散資源查詢平台
 * Pure front end: every risk / gap / road number was computed beforehand by pipeline/process.py
 * and pipeline/roads.py, and is only read and displayed here.
 */
{
  const DATA = 'data/';
  const LIVE_ALERT_URL = 'https://data.moa.gov.tw/Service/OpenData/TransService.aspx?UnitId=ofvJwoWC5wum&IsTransData=1';
  const C = { red: '#c62828', green: '#2e7d32', purple: '#6a3d9a', orange: '#d9730d', brown: '#7a4a1f', slide: '#b5651d',
    cut: '#1f1f1f', cxD: '#6b6b6b', cxS: '#b3b3b3', hosp: '#1565c0', flood: ['#9ecae1', '#4292c6', '#2171b5', '#08306b'] };
  // flood potential (24 h 500 mm): depth class 2..5 as computed in pipeline/process.py; >= 0.5 m counts as dangerous
  const DEPTH = { 2: '0.5～1 公尺', 3: '1～2 公尺', 4: '2～3 公尺', 5: '3 公尺以上' };
  const LTC_FLOOD_PCT = 10;   // self-defined: a facility is flagged when this share of its village is in the flood area
  const FL = () => state.hz === 'flood';
  // the hazard check the page is showing: debris flow / landslide (土砂) or flood (淹水)
  const hzShelter = (p) => (FL() ? p.flood_cls >= 2 : !!p.near_hazard);
  const hzSt = hzShelter;
  // institutions whose address only matched a township sit at the township centre: no village, so no hazard check
  const ltcUnk = (p) => p.loc === '鄉鎮';
  const hzLtc = (p) => !ltcUnk(p) && (FL() ? p.vill_flood >= LTC_FLOOD_PCT : !!p.vill_hazard);
  const HZ = () => (FL() ? '淹水潛勢' : '土砂潛勢');

  const $ = (id) => document.getElementById(id);
  // a source agency linked to its dataset page (download dates in the table are those of the raw/ files used for this build)
  const src = (name, url) => `<a href="${url}" target="_blank" rel="noopener">${esc(name)}</a>`;
  const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const fmt = (n) => (n == null || Number.isNaN(n) ? '—' : Number(n).toLocaleString('zh-TW'));
  const km = (m) => (m == null ? '—' : m >= 1000 ? (m / 1000).toFixed(1) + ' 公里' : Math.round(m) + ' 公尺');
  // no-cache = revalidate with the server each time, so a data update is never hidden by a stale browser copy
  const getJSON = (f) => fetch(DATA + f, { cache: 'no-cache' }).then((r) => { if (!r.ok) throw new Error(f + ' ' + r.status); return r.json(); });

  const state = { county: '', town: '', role: 'all', kind: 'st', choro: 'none', event: null, hz: 'slope' };
  const D = { meta: null, shelters: [], settlements: [], ltc: [], events: [], villages: null, road: null, crossings: null, routes: null, hosp: [] };
  const stById = new Map();

  // ------------------------------------------------------------ map
  // popups never taller than the small phone map; long ones scroll inside
  L.Popup.mergeOptions({ maxHeight: innerWidth <= 820 ? 260 : 460 });
  const map = L.map('map', { preferCanvas: true, zoomControl: true, minZoom: 6 }).setView([23.7, 121.0], 8);
  // on phones the legend and colouring box would sit on top of an open popup: hide them while it is open
  map.on('popupopen', () => document.querySelector('.mapwrap').classList.add('popup-open'));
  map.on('popupclose', () => document.querySelector('.mapwrap').classList.remove('popup-open'));
  const nlsc = (layer, label) => L.tileLayer(`https://wmts.nlsc.gov.tw/wmts/${layer}/default/GoogleMapsCompatible/{z}/{y}/{x}`,
    { maxZoom: 19, attribution: `${label}：<a href="https://maps.nlsc.gov.tw/">國土測繪中心</a>` });
  const base = { '電子地圖': nlsc('EMAP', '底圖'), '正射影像': nlsc('PHOTO2', '影像') };
  base['電子地圖'].addTo(map);
  L.control.layers(base, null, { position: 'topleft' }).addTo(map);
  L.control.scale({ imperial: false }).addTo(map);
  const renderer = L.canvas({ padding: 0.3 });

  const L_ = {
    villages: L.geoJSON(null, { renderer, style: villStyle, onEachFeature: (f, l) => l.bindPopup(() => villPopup(f.properties)) }),
    debris: L.geoJSON(null, { renderer, style: { color: C.brown, weight: 2.5, opacity: 0.85 }, onEachFeature: (f, l) => l.bindPopup(() => debrisPopup(f.properties)) }),
    landslide: L.layerGroup(),
    flood: L.layerGroup(),
    hosp: L.layerGroup(),
    shelters: L.layerGroup(),
    settlements: L.layerGroup(),
    ltc: L.layerGroup(),
    event: L.layerGroup(),
    roadhz: L.layerGroup(),          // crossings: cut-off ones always, the rest from zoom 11
    route: L.layerGroup().addTo(map),
    me: L.layerGroup().addTo(map),
  };
  const roadCut = L.layerGroup().addTo(L_.roadhz), roadOther = L.layerGroup();
  const L_alert = L.layerGroup().addTo(map);   // live alert village outlines (filled in by loadLive)
  // Polygon layers share the points' canvas, where whatever was added last is drawn on top.
  // After any polygon layer is added, push them under the points: villages lowest, then landslides, floods, alerts.
  const toBack = (g) => g.eachLayer((l) => (l.eachLayer ? toBack(l) : l.bringToBack && l.bringToBack()));
  function orderLayers() {
    if (map.hasLayer(L_alert)) toBack(L_alert);
    if (map.hasLayer(L_.flood)) toBack(L_.flood);
    if (map.hasLayer(L_.landslide)) toBack(L_.landslide);
    if (map.hasLayer(L_.villages)) L_.villages.bringToBack();
  }
  const LAYERS = [
    ['shelters', '避難收容處所', 'tri', ['background:linear-gradient(90deg,#2e7d32 50%,#c62828 50%)', 'background:repeating-linear-gradient(135deg,#000 0 1.2px,transparent 1.2px 3.5px);border-color:#000']],
    ['settlements', '易成孤島聚落', 'sw', `background:${C.purple}`],
    ['ltc', '老人福利機構', 'sw', `background:${C.orange}`],
    ['roadhz', '道路土砂潛勢交會點', 'tri', [C.cut, C.cxD, C.cxS].map((c) => `background:${c}`)],
    ['debris', '土石流潛勢溪流', 'sw line', `background:${C.brown}`],
    ['landslide', '崩塌地', 'sw box', `background:${C.slide};opacity:.6`],
    ['flood', '淹水潛勢 0.5 公尺以上', 'sw box', `background:linear-gradient(90deg,${C.flood.join(',')})`],
    ['hosp', '醫院', 'sw', `background:${C.hosp}`],
  ];
  // each hazard type has its own map layers; the roles list the 土砂 ones and they are swapped for 淹水
  const SLOPE_ONLY = ['roadhz', 'debris', 'landslide'], FLOOD_ONLY = ['flood', 'hosp'];
  const forHz = (list) => (FL() ? [...new Set(list.flatMap((k) => (k === 'debris' ? ['flood', 'hosp'] : SLOPE_ONLY.includes(k) ? [] : [k])))]
    : list.filter((k) => !FLOOD_ONLY.includes(k)));
  const ROLES = {
    all: { on: ['shelters', 'settlements', 'ltc', 'roadhz', 'debris', 'landslide'], choro: null, tip: '' },
    officer: { on: ['shelters', 'settlements', 'roadhz', 'debris', 'landslide'], choro: 'cover', tip: '收容所紅綠檢核、村里收容涵蓋率、道路土砂潛勢交會點與優先撤離清單。',
      tipF: '收容所淹水紅綠檢核、登記為水災收容所但位於淹水潛勢者、村里收容涵蓋率與優先撤離清單。' },
    chief: { on: ['shelters', 'settlements', 'roadhz', 'debris'], choro: 'hosphz', choroF: 'flpop', tip: '點選聚落可顯示通往醫院及收容所之道路路線；點選黑色交會點，可查詢該處中斷後將孤立之聚落。',
      tipF: '點選聚落可顯示通往醫院及不在淹水潛勢範圍的收容所之道路路線；村里著色為淹水潛勢範圍內的估計人口。' },
    welfare: { on: ['ltc', 'shelters', 'debris'], choro: 'pct65', tip: '機構的收容人數、所在村里是否有土石流潛勢溪流，以及最近適合安置需照護者的收容所。',
      tipF: `機構的收容人數、所在村里有多少比例位於淹水潛勢範圍（${LTC_FLOOD_PCT}% 以上標紅），以及最近適合安置需照護者的收容所。`, kind: 'ltc' },
    public: { on: ['shelters', 'debris', 'landslide'], choro: null, tip: '用「我的位置」找附近收容所；綠色是未靠近土石流、崩塌潛勢的收容所。',
      tipF: '用「我的位置」找附近收容所；綠色是不在淹水潛勢範圍（0.5 公尺以上）的收容所。' },
  };
  const visible = new Set(ROLES.all.on);

  let legendOpen = innerWidth > 820;
  // short explanations shown right under a layer's checkbox
  const LEGEND_NOTE = {
    shelters: () => (FL() ? '綠＝不在淹水潛勢範圍，紅＝位於淹水 0.5 公尺以上範圍' : '綠＝未靠近土砂潛勢，紅＝100 公尺內有土石流或崩塌潛勢') + '；白框＝適合需照護者；斜線＝無有效坐標未判定',
    ltc: () => '淡色＝地址僅能對應到鄉鎮，未判定潛勢',
    roadhz: () => '黑＝中斷將孤立聚落；深灰＝土石流；淺灰＝崩塌',
    flood: () => `淹水深度：<div class="dk">${[2, 3, 4, 5].map((c) => `<span><i style="background:${C.flood[c - 2]}"></i>${DEPTH[c]}</span>`).join('')}</div>`,
    hosp: () => '紅框＝位於淹水潛勢範圍',
  };
  function drawLegend() {
    $('legend').innerHTML = `<details ${legendOpen ? 'open' : ''}><summary>圖層與圖例</summary>` + LAYERS.filter(([k]) => !(FL() ? SLOPE_ONLY : FLOOD_ONLY).includes(k)).map(([k, label, cls, sty]) =>
      `<label class="i"><input type="checkbox" data-layer="${k}" ${visible.has(k) ? 'checked' : ''}>` +
      (cls === 'tri' ? `<span class="tri">${sty.map((s) => `<i style="${s}"></i>`).join('')}</span>` : `<span class="${cls}" style="${sty}"></span>`) +
      `${label}</label>` + (LEGEND_NOTE[k] ? `<div class="note sub">${LEGEND_NOTE[k]()}</div>` : '')).join('') + '</details>';
    $('legend').querySelector('details').addEventListener('toggle', (e) => { legendOpen = e.target.open; });
  }
  $('legend').addEventListener('change', (e) => {
    const k = e.target.dataset.layer; if (!k) return;
    e.target.checked ? visible.add(k) : visible.delete(k);
    syncLayers();
  });
  function syncLayers() {
    for (const k of FL() ? SLOPE_ONLY : FLOOD_ONLY) visible.delete(k);
    for (const [k] of LAYERS) {
      if (visible.has(k) && !map.hasLayer(L_[k])) L_[k].addTo(map);
      if (!visible.has(k) && map.hasLayer(L_[k])) map.removeLayer(L_[k]);
    }
    if (visible.has('landslide')) loadLandslides();
    if (visible.has('roadhz')) loadCrossings();
    if (visible.has('flood')) loadFlood();
    orderLayers();
  }

  // ------------------------------------------------------------ popups
  const dl = (rows) => '<dl>' + rows.filter((r) => r).map(([k, v]) => `<dt>${esc(k)}</dt><dd>${v}</dd>`).join('') + '</dl>';
  function shelterPopup(p) {
    return `<div class="pop"><h3>${esc(p.name)}</h3>
      ${p.approx ? `<div class="warn">原始資料座標與所在鄉鎮不符，地圖上暫以村里中心標示，實際位置請以地址為準；未判定${FL() ? '是否位於淹水潛勢範圍' : '是否靠近土砂潛勢'}，也不列入「最近收容所」計算。</div>`
        : FL() ? `<div class="${p.flood_cls ? 'warn' : 'ok'}">${p.flood_cls ? `位於淹水潛勢範圍：24 小時 500 毫米情境下淹水 ${DEPTH[p.flood_cls]}` : '不在淹水潛勢 0.5 公尺以上範圍（24 小時 500 毫米情境）'}</div>`
          + (p.fl_conflict ? '<div class="warn">登記為水災收容所，但位於淹水潛勢範圍，建議重新檢視是否適合作為水災收容所。</div>' : '')
        : `<div class="${p.near_hazard ? 'warn' : 'ok'}">${p.near_hazard ? '靠近土砂潛勢：' + esc(p.hazard_note) : '100 公尺內沒有土石流潛勢溪流或崩塌地'}</div>`}
      ${p.moved === 'osm' ? '<small class="m">原始資料座標與所在鄉鎮不符，位置已改用 OpenStreetMap 上同名地點。</small>' : ''}
      ${dl([['地點', esc(`${p.county ?? ''}${p.town ?? ''}${p.vill ?? ''}`)], ['地址', esc(p.addr)],
        ['預計收容', fmt(p.cap) + ' 人'], ['名冊登記適用災害', esc(p.hazards)],
        ['室內／室外', (p.indoor ? '室內' : '') + (p.indoor && p.outdoor ? '、' : '') + (p.outdoor ? '室外' : '') || '—'],
        ['適合需照護者', p.weak_ok ? '是' : '否'], ['預計收容村里', esc(p.serves)]])}</div>`;
  }
  function settlementPopup(p) {
    const causes = [p.c_road && '道路或橋梁中斷', p.c_debris && '土石流或潛勢區', p.c_flood && '水災或淹水'].filter(Boolean).join('、');
    return `<div class="pop"><h3>${esc(p.name)}</h3><div class="m">${esc(p.county + p.town)}・易成孤島地區</div>
      ${FL() ? (p.flood_cls ? `<div class="warn">位於淹水潛勢範圍：24 小時 500 毫米情境下淹水 ${DEPTH[p.flood_cls]}</div>` : '')
        : p.near_hazard ? `<div class="warn">靠近土砂潛勢：${esc(p.hazard_note)}</div>` : ''}
      ${dl([['戶數／人數', `${fmt(p.hh)} 戶／${fmt(p.pop)} 人`], ['65 歲以上', fmt(p.elder) + ' 人'], ['嬰幼兒', fmt(p.infant) + ' 人'],
        ['重大傷病者', `<b class="${p.critical ? 'warn' : ''}">${fmt(p.critical)} 人</b>`],
        ['步行到公所', p.walk_h != null ? p.walk_h + ' 小時' : '—'], ['孤島原因', esc(causes) || '—'],
        ['曾發生災例', p.history ? '是' : '否'],
        p.supplies ? ['特殊補給', esc(p.supplies)] : null])}
      ${roadBlock(p)}
      ${p.approx ? '<div class="m"><small>清冊沒有可用座標，位置為所在村里中心點。</small></div>' : ''}</div>`;
  }
  // nearest by road (pipeline/roads.py) next to nearest in a straight line (process.py)
  function nearestRow(label, roadName, roadM, hz, lineName, lineM) {
    if (!roadName) return [label, `${esc(lineName)}<br><small>直線 ${km(lineM)}</small>`];
    const same = roadName === lineName;
    return [label, `${esc(roadName)}<br><small>道路約 ${km(roadM)}${hz ? `，沿途土砂潛勢交會點 ${hz} 處` : ''}${same ? `（直線 ${km(lineM)}）` : ''}</small>` +
      (same ? '' : `<br><small class="m">直線最近：${esc(lineName)} ${km(lineM)}</small>`)];
  }
  // nearest shelters for the hazard shown: the flood version skips shelters in the flood area instead
  const nearOf = (p) => (FL()
    ? { sh: p.near_shelter_f, d: p.dist_m_f, w: p.near_weak_f, dw: p.dist_weak_f, rs: p.fshel, rsm: p.fshel_m, rw: p.fweak, rwm: p.fweak_m, hz: 0 }
    : { sh: p.near_shelter, d: p.dist_m, w: p.near_weak, dw: p.dist_weak, rs: p.shel, rsm: p.shel_m, rw: p.weak, rwm: p.weak_m, hz: p.shel_hz });
  const SAFE_LABEL = () => (FL() ? '最近淹水潛勢外收容所' : '最近未靠近潛勢收容所');
  function roadBlock(p) {
    const n = nearOf(p);
    const straight = dl([[SAFE_LABEL(), `${esc(n.sh)}<br><small>直線 ${km(n.d)}</small>`],
      ['最近適合需照護者', `${esc(n.w)}<br><small>直線 ${km(n.dw)}</small>`]]);
    if (p.no_road) return straight + `<div class="m"><small>清冊位置 ${km(p.snap)} 內沒有 OpenStreetMap 一般道路，無法做道路分析。</small></div>`;
    if (!p.hosp) return straight;
    const hospLine = FL() ? `${esc(p.hosp)}<br><small>道路約 ${km(p.hosp_m)}</small>${p.hosp_fl ? `<br><b class="warn">此醫院位於淹水潛勢範圍（${DEPTH[p.hosp_fl]}）</b>` : ''}`
      : `${esc(p.hosp)}<br><small>道路約 ${km(p.hosp_m)}，沿途土砂潛勢交會點 <b class="${p.hosp_hz ? 'warn' : ''}">${p.hosp_hz} 處</b></small>`;
    return `${!FL() && p.spof ? `<div class="warn">到醫院的路上有 ${p.spof} 處土砂潛勢交會點是唯一通路，任一處中斷就沒有道路可到醫院。</div>` : ''}
      ${dl([['到最近醫院', hospLine],
        nearestRow(SAFE_LABEL(), n.rs, n.rsm, n.hz, n.sh, n.d),
        nearestRow('最近適合需照護者', n.rw, n.rwm, 0, n.w, n.dw)])}
      <button class="ghost small" data-route="${p.stid}">在地圖上顯示路線</button>`;
  }
  // several crossings can sit on one road: tell them apart by the nearest named settlement
  const nearTxt = (p) => (p.near ? `（${esc(p.near)}附近）` : '');
  function crossingPopup(p) {
    const what = p.kind === 'D' ? `穿越土石流潛勢溪流 ${esc(p.hz)}${p.hzname ? `（${esc(p.hzname)}）` : ''}`
      : `道路 ${D.road.meta.slide_buf} 公尺內有崩塌地` + (p.ldate || p.larea
        ? `（${[p.larea ? `面積約 ${fmt(p.larea)} 平方公尺` : '', p.ldate ? `衛星影像判釋日期 ${esc(p.ldate)}，非崩塌發生時間` : ''].filter(Boolean).join('；')}）` : '');
    const sts = (p.cut_st || []).map((id) => stById.get(id)).filter(Boolean);
    const on = (p.on_route || []).map((id) => stById.get(id)).filter(Boolean);
    const body = p.cut
      ? '<div class="warn"><b>此處中斷時，下列地區將無任何道路可通達醫院：</b></div>' + dl([
        sts.length ? ['易成孤島地區', sts.map((f) => `${esc(f.properties.name)}（${fmt(f.properties.pop)} 人）`).join('、')] : null,
        p.cut_pl ? ['部落／聚落', esc(p.cut_pl.join('、')) + (p.cut_pl_n > p.cut_pl.length ? ` 等 ${p.cut_pl_n} 處` : '')] : null,
        p.cut_vn ? ['大部分道路受影響的村里', esc(p.cut_vn.join('、'))] : null])
      : '<div class="ok">僅此處中斷時，仍有其他道路可繞行通達醫院。</div>';
    return `<div class="pop"><h3>${esc(p.road || p.cls)}${p.bridge ? '（橋梁）' : ''}${nearTxt(p)}</h3>
      <div class="m">${esc(p.cls)}${p.rname && p.rname !== p.road ? '・' + esc(p.rname) : ''}・${esc((p.county || '') + (p.town || '') + (p.vill || ''))}</div>
      <p>${what}</p>${body}
      ${on.length ? `<p class="m"><small>${on.length} 個易成孤島地區到醫院的最短路線經過這裡：${esc(on.slice(0, 6).map((f) => f.properties.name).join('、'))}${on.length > 6 ? ' 等' : ''}</small></p>` : ''}
      <small class="m">依 OpenStreetMap 道路網分析，只考慮單一地點中斷。</small></div>`;
  }
  function ltcPopup(p) {
    return `<div class="pop"><h3>${esc(p.name)}</h3><div class="m">${esc(p.type)}・${esc(p.addr)}</div>
      ${ltcUnk(p) ? `<div class="warn">名冊地址無法對應到村里，位置僅到鄉鎮中心點，<b>未判定</b>${FL() ? '所在村里淹水潛勢' : '所在村里是否有土石流潛勢溪流'}；下列最近收容所距離自鄉鎮中心起算，僅供參考。</div>`
        : FL() ? (p.vill_flood ? `<div class="${hzLtc(p) ? 'warn' : 'm'}">所在村里約 ${p.vill_flood}% 面積位於淹水潛勢範圍（0.5 公尺以上）</div>` : '')
        : p.vill_hazard ? '<div class="warn">所在村里內有土石流潛勢溪流</div>' : ''}
      ${dl([['核定床位', fmt(p.beds) + ' 床'], ['實際收容', `<b>${fmt(p.residents)} 人</b>`], ['長照／失智／管路床', `${fmt(p.ltc_beds)}／${fmt(p.dementia)}／${fmt(p.tube)}`],
        ['評鑑', esc(p.grade) || '—'], [SAFE_LABEL(), `${esc(nearOf(p).sh)}<br><small>直線 ${km(nearOf(p).d)}</small>`],
        ['最近適合需照護者', `${esc(nearOf(p).w)}<br><small>直線 ${km(nearOf(p).dw)}</small>`]])}
      ${ltcUnk(p) ? '' : `<div class="m"><small>位置為${esc(p.loc)}中心點（名冊沒有座標），僅供參考。</small></div>`}</div>`;
  }
  function villPopup(p) {
    return `<div class="pop"><h3>${esc(p.county + p.town + p.vill)}</h3>${dl([
      ['人口', fmt(p.pop) + ' 人'], ['65 歲以上', `${fmt(p.pop65)} 人（${p.pct65 ?? '—'}%）`],
      ['預計收容量', fmt(p.cap) + ' 人'], ['收容涵蓋率', p.cover != null ? p.cover + '%' : '—'],
      ['收容量缺口', p.gap > 0 ? `<b class="warn">差 ${fmt(p.gap)} 人</b><br><small>假設全村撤離</small>` : '<span class="ok">足夠（全村撤離也容納得下）</span>'],
      ...(FL() ? [['淹水潛勢範圍', p.fl_pct ? `村里面積約 ${p.fl_pct}%` : '無'],
        p.fl_pct ? ['範圍內估計人口', `${fmt(p.fl_pop)} 人（65 歲以上 ${fmt(p.fl_65)} 人）`] : null]
        : [['土石流潛勢溪流', p.debris_n ? '村里內有' : '無']]),
      p.hosp_km != null ? ['到最近醫院', `道路約 ${p.hosp_km} 公里${FL() ? '' : `，沿途土砂潛勢交會點 ${p.hosp_hz} 處`}`] : null])}
      <small class="m">收容量：收容所依「預計收容村里」平均分配。${p.hosp_km != null ? '到醫院：村里內道路各點的中位數。' : ''}${FL() && p.fl_pct ? '估計人口：假設人口平均分布在村里內，依淹水面積比例推估。' : ''}</small></div>`;
  }
  const hospPopup = (p) => `<div class="pop"><h3>${esc(p.name)}</h3><div class="m">${esc((p.county || '') + (p.town || ''))}・醫院（OpenStreetMap）</div>
    ${p.fl ? `<div class="warn">位於淹水潛勢範圍：24 小時 500 毫米情境下淹水 ${DEPTH[p.fl]}。淹水時可能無法進出或需撤離病人。</div>` : '<div class="ok">不在淹水潛勢 0.5 公尺以上範圍</div>'}
    <small class="m">依 OpenStreetMap 標示位置判斷，未考慮建物樓層與防水設施。</small></div>`;
  const debrisPopup = (p) => `<div class="pop"><h3>土石流潛勢溪流 ${esc(p.no)}</h3>${dl([p.name ? ['名稱', esc(p.name)] : null, ['位置', esc(`${p.county}${p.town}${p.vill}`)], ['風險等級', esc(p.risk)]])}</div>`;

  // ------------------------------------------------------------ choropleth
  const RAMPS = {
    cover: { stops: [10, 30, 60, 100], colors: ['#8e1b1b', '#d9534f', '#f0ad4e', '#cfe8b4', '#2e7d32'], labels: ['<10%', '', '', '', '≥100%'], field: 'cover', title: '收容量÷人口' },
    pct65: { stops: [15, 20, 25, 30], colors: ['#f2ecf7', '#d4c2e6', '#a988cc', '#7b4fae', '#4a2373'], labels: ['<15%', '', '', '', '≥30%'], field: 'pct65', title: '65 歲以上比例' },
    hospkm: { stops: [10, 20, 40, 60], colors: ['#eef5fb', '#c6dbef', '#6baed6', '#2171b5', '#08306b'], labels: ['<10 公里', '', '', '', '≥60 公里'], field: 'hosp_km', title: '到醫院道路距離' },
    hosphz: { stops: [1, 3, 6, 11], colors: ['#f4f4f4', '#fdd49e', '#fc8d59', '#d7301f', '#7f0000'], labels: ['0 處', '', '', '', '≥11 處'], field: 'hosp_hz', title: '到醫院沿途土砂潛勢交會點' },
    flpct: { stops: [0.1, 5, 15, 30], colors: ['#f4f4f4', '#c7e9b4', '#41b6c4', '#225ea8', '#0c2c84'], labels: ['0%', '', '', '', '≥30%'], field: 'fl_pct', title: '淹水潛勢面積比例', fadeZero: true },
    flpop: { stops: [1, 100, 500, 1500], colors: ['#f4f4f4', '#c7e9b4', '#41b6c4', '#225ea8', '#0c2c84'], labels: ['0 人', '', '', '', '≥1,500 人'], field: 'fl_pop', title: '淹水潛勢範圍內估計人口', fadeZero: true },
  };
  const rampColor = (r, v) => { if (v == null) return '#ccc'; let i = 0; while (i < r.stops.length && v >= r.stops[i]) i++; return r.colors[i]; };
  function villStyle(f) {
    const ev = state.event && evVillSet.has(f.properties.county + f.properties.town + f.properties.vill);
    if (state.choro === 'none') return { color: ev ? C.red : '#555', weight: ev ? 3 : 0.6, opacity: ev ? 1 : 0.5, fillColor: C.red, fillOpacity: ev ? 0.25 : 0 };
    const r = RAMPS[state.choro];
    const v = f.properties[r.field];
    // flood colourings: most villages are 0, so those are drawn faint and the exposed ones stand out
    return { color: ev ? C.red : '#fff', weight: ev ? 3 : 0.4, fillColor: rampColor(r, v), fillOpacity: r.fadeZero && !(v > 0) ? 0.12 : r.fadeZero ? 0.8 : 0.65 };
  }
  async function setChoro(v) {
    state.choro = v; $('choro-sel').value = v;
    const r = RAMPS[v];
    $('choro-legend').innerHTML = r ? `<div class="ramp">${r.colors.map((c) => `<span style="background:${c}"></span>`).join('')}</div>
      <div class="ramp-l"><span>${r.labels[0]}</span><span>${r.labels[4]}</span></div>` : '';
    if (v === 'none' && !state.event) { map.removeLayer(L_.villages); return; }
    await loadVillages();
    L_.villages.setStyle(villStyle);
    if (!map.hasLayer(L_.villages)) { L_.villages.addTo(map); L_.villages.bringToBack(); }
  }
  $('choro-sel').addEventListener('change', (e) => setChoro(e.target.value));

  let villPromise = null;
  function loadVillages() {
    if (!villPromise) {
      busy(true, '載入全臺村里界…');
      villPromise = getJSON('villages.geojson').then((g) => {
        for (const f of g.features) {
          const v = D.road?.villages[f.properties.code];
          if (v) { f.properties.hosp_km = v[0]; f.properties.hosp_hz = v[1]; }
        }
        D.villages = g; L_.villages.addData(g); busy(false);
      });
    }
    return villPromise;
  }

  // road hazard crossings (pipeline/roads.py): loaded the first time the layer is shown
  let cxPromise = null;
  function loadCrossings() {
    if (!cxPromise) {
      busy(true, '載入道路土砂潛勢交會點…');
      cxPromise = getJSON('crossings.geojson').then((g) => {
        D.crossings = g.features;
        for (const f of g.features) {
          const p = f.properties, [x, y] = f.geometry.coordinates;
          f.marker = L.circleMarker([y, x], { renderer, radius: p.cut ? 6 : 4.5, weight: p.cut ? 2 : 1, color: '#fff',
            fillColor: p.cut ? C.cut : p.kind === 'D' ? C.cxD : C.cxS, fillOpacity: 0.95 })
            .bindPopup(() => crossingPopup(p)).addTo(p.cut ? roadCut : roadOther);
        }
        syncRoadZoom(); busy(false);
      }).catch((e) => { busy(false); cxPromise = null; throw e; });
    }
    return cxPromise;
  }
  function syncRoadZoom() {
    const on = map.getZoom() >= 11;
    if (on && !L_.roadhz.hasLayer(roadOther)) roadOther.addTo(L_.roadhz);
    if (!on && L_.roadhz.hasLayer(roadOther)) L_.roadhz.removeLayer(roadOther);
  }
  map.on('zoomend', syncRoadZoom);

  // routes from a settlement to the nearest hospital and safe shelter
  let routesPromise = null;
  const loadRoutes = () => (routesPromise ||= getJSON('routes.geojson').then((g) => (D.routes = g.features)));
  async function showRoute(stid) {
    await loadRoutes();
    L_.route.clearLayers();
    const fs = D.routes.filter((f) => f.properties.stid === stid && (f.properties.kind === 'hosp' || f.properties.kind === (FL() ? 'fshel' : 'shel')));
    const f = stById.get(stid);
    if (!fs.length || !f) return;
    // same canvas as everything else: a second canvas on top would swallow clicks on the markers below
    const g = L.geoJSON({ type: 'FeatureCollection', features: fs }, {
      renderer,
      style: (x) => x.properties.kind === 'hosp' ? { color: C.hosp, weight: 5, opacity: 0.85 } : { color: C.green, weight: 5, opacity: 0.95, dashArray: '8 7' },
      interactive: false,
    }).addTo(L_.route);
    const p = f.properties;
    $('routebox').innerHTML = `<div class="row"><b>${esc(p.name)}</b><button class="ghost small" id="route-clear">清除</button></div>
      <div><span class="k" style="border-top:5px solid ${C.hosp}"></span>到 ${esc(p.hosp)}：約 ${km(p.hosp_m)}${FL() ? (p.hosp_fl ? '（醫院在淹水潛勢內）' : '') : `，土砂潛勢交會點 ${p.hosp_hz} 處`}</div>
      ${nearOf(p).rs ? `<div><span class="k" style="border-top:5px dashed ${C.green}"></span>到 ${esc(nearOf(p).rs)}：約 ${km(nearOf(p).rsm)}</div>` : ''}
      <small class="m">依 OpenStreetMap 道路網的最短路線，不代表實際通行狀況。</small>`;
    $('routebox').hidden = false;
    $('route-clear').onclick = clearRoute;
    if (!FL()) visible.add('roadhz');
    drawLegend(); syncLayers();
    map.fitBounds(g.getBounds(), { padding: [40, 40] });
  }
  function clearRoute() { L_.route.clearLayers(); $('routebox').hidden = true; }
  document.addEventListener('click', (e) => {
    const b = e.target.closest('[data-route]');
    if (b) { map.closePopup(); showRoute(+b.dataset.route); }
  });

  // landslides: one file per county, loaded when zoomed in
  const slideLoaded = new Set();
  function loadLandslides() {
    if (!D.meta || map.getZoom() < 11 || !visible.has('landslide')) return;
    const view = map.getBounds();
    for (const c of D.meta.counties) {
      if (!c.landslide || slideLoaded.has(c.id)) continue;
      const [x1, y1, x2, y2] = c.bbox;
      if (!view.intersects(L.latLngBounds([y1, x1], [y2, x2]))) continue;
      slideLoaded.add(c.id);
      busy(true, `載入${c.county}崩塌地…`);
      getJSON(`landslide/${c.id}.geojson`).then((g) => {
        L.geoJSON(g, { renderer, interactive: false, style: { color: C.slide, weight: 0.5, fillColor: C.slide, fillOpacity: 0.45 } }).addTo(L_.landslide);
        orderLayers(); busy(false);
      }).catch(() => busy(false));
    }
  }
  map.on('moveend', loadLandslides);

  // flood potential (>= 0.5 m): one file per county, loaded when zoomed in
  const floodLoaded = new Set();
  function loadFlood() {
    if (!D.meta || map.getZoom() < 11 || !visible.has('flood')) return;
    const view = map.getBounds();
    for (const c of D.meta.counties) {
      if (!c.flood || floodLoaded.has(c.id)) continue;
      const [x1, y1, x2, y2] = c.bbox;
      if (!view.intersects(L.latLngBounds([y1, x1], [y2, x2]))) continue;
      floodLoaded.add(c.id);
      busy(true, `載入${c.county}淹水潛勢…`);
      getJSON(`flood/${c.id}.geojson`).then((g) => {
        L.geoJSON(g, { renderer, interactive: false, style: (f) => ({ stroke: false, fillColor: C.flood[f.properties.c - 2], fillOpacity: 0.55 }) }).addTo(L_.flood);
        orderLayers(); busy(false);
      }).catch(() => { floodLoaded.delete(c.id); busy(false); });
    }
  }
  map.on('moveend', loadFlood);

  let busyN = 0;
  function busy(on, text) {
    busyN = Math.max(0, busyN + (on ? 1 : -1));
    if (text) $('loading').textContent = text;
    $('loading').hidden = busyN === 0;
  }

  // ------------------------------------------------------------ point layers
  // marker size grows with zoom so the national view stays readable
  const zf = () => { const z = map.getZoom(); return z < 9 ? 0.4 : z < 11 ? 0.65 : z < 13 ? 0.85 : 1; };
  const sizeOf = {
    sh: () => 5,
    st: (p) => 5 + Math.min(10, Math.sqrt(p.pop) / 4),
    ltc: (p) => 4 + Math.min(8, Math.sqrt(p.residents) / 2),
  };
  // black diagonal hatching on a transparent ground (a canvas pattern as fill): shelters without valid coordinates, not assessed
  const HATCH = (() => {
    const c = document.createElement('canvas'); c.width = c.height = 5;
    const x = c.getContext('2d'); x.strokeStyle = '#000'; x.lineWidth = 1.2; x.beginPath();
    for (const o of [-5, 0, 5]) { x.moveTo(o, 5); x.lineTo(o + 5, 0); }
    x.stroke(); return x.createPattern(c, 'repeat');
  })();
  const shFill = (p) => (p.approx ? HATCH : hzShelter(p) ? C.red : C.green);
  function addPoints() {
    const k = zf();
    for (const f of D.shelters) {
      const p = f.properties, [x, y] = f.geometry.coordinates;
      f.size = sizeOf.sh(p);
      f.marker = L.circleMarker([y, x], { renderer, radius: f.size * k, weight: p.approx ? 1.5 : p.weak_ok ? 2 : 1, color: p.approx ? '#000' : p.weak_ok ? '#fff' : '#0006',
        fillColor: shFill(p), fillOpacity: p.approx ? 1 : 0.9 }).bindPopup(() => shelterPopup(p)).addTo(L_.shelters);
    }
    for (const f of D.hosp) {
      const p = f.properties, [x, y] = f.geometry.coordinates;
      f.size = 5;
      f.marker = L.circleMarker([y, x], { renderer, radius: f.size * k, weight: p.fl ? 3 : 1.5, color: p.fl ? C.red : '#fff',
        fillColor: C.hosp, fillOpacity: 0.9 }).bindPopup(() => hospPopup(p)).addTo(L_.hosp);
    }
    for (const f of D.settlements) {
      const p = f.properties, [x, y] = f.geometry.coordinates;
      f.size = sizeOf.st(p);
      f.marker = L.circleMarker([y, x], { renderer, radius: f.size * k, weight: 1.5, color: '#fff',
        fillColor: C.purple, fillOpacity: 0.85 }).bindPopup(() => settlementPopup(p)).addTo(L_.settlements);
    }
    for (const f of D.ltc) {
      const p = f.properties, [x, y] = f.geometry.coordinates;
      f.size = sizeOf.ltc(p);
      // township-located institutions are drawn pale with an orange ring: position and hazard status unknown
      f.marker = L.circleMarker([y, x], { renderer, radius: f.size * k, weight: ltcUnk(p) ? 1.5 : 1, color: ltcUnk(p) ? C.orange : '#fff',
        fillColor: C.orange, fillOpacity: ltcUnk(p) ? 0.3 : 0.85 }).bindPopup(() => ltcPopup(p)).addTo(L_.ltc);
    }
    // hazardous shelters drawn last so red is never hidden under green
    for (const f of D.shelters) if (hzShelter(f.properties)) f.marker.bringToFront();
  }
  function restyleShelters() {
    for (const f of D.shelters) f.marker.setStyle({ fillColor: shFill(f.properties) });
    for (const f of D.shelters) if (hzShelter(f.properties)) f.marker.bringToFront();
  }
  let lastK = null;
  map.on('zoomend', () => {
    const k = zf(); if (k === lastK) return; lastK = k;
    for (const a of [D.ltc, D.shelters, D.settlements, D.hosp]) for (const f of a) f.marker?.setRadius(Math.max(2, f.size * k));
  });

  // ------------------------------------------------------------ area selection & summary
  // one summary tile: number, its unit, label
  const stat = (v, unit, l, w) => `<div class="stat${w ? ' warn' : ''}"><b>${v}<small class="u">${unit}</small></b><span>${l}</span></div>`;
  const inArea = (p) => (!state.county || p.county === state.county) && (!state.town || p.town === state.town);
  function fillCounties() {
    const ORDER = '基隆市臺北市新北市桃園市新竹市新竹縣苗栗縣臺中市彰化縣南投縣雲林縣嘉義市嘉義縣臺南市高雄市屏東縣宜蘭縣花蓮縣臺東縣澎湖縣金門縣連江縣';
    const counties = [...new Set(D.meta.towns.map((t) => t.county))].sort((a, b) => ORDER.indexOf(a) - ORDER.indexOf(b));
    $('sel-county').innerHTML = '<option value="">全臺</option>' + counties.map((c) => `<option>${esc(c)}</option>`).join('');
  }
  function setArea(county, town, fly = true) {
    state.county = county || ''; state.town = town || '';
    $('sel-county').value = state.county;
    const towns = D.meta.towns.filter((t) => t.county === state.county);
    $('sel-town').disabled = !state.county;
    $('sel-town').innerHTML = '<option value="">全部</option>' + towns.map((t) => `<option>${esc(t.town)}</option>`).join('');
    $('sel-town').value = state.town;
    if (fly) {
      let b = null;
      if (state.town) b = towns.find((t) => t.town === state.town)?.bbox;
      else if (state.county) b = D.meta.counties.find((c) => c.county === state.county)?.bbox;
      if (b) map.fitBounds([[b[1], b[0]], [b[3], b[2]]], { padding: [20, 20] });
      else map.setView([23.7, 121.0], 8);
    }
    renderSummary(); renderPrio();
  }
  $('sel-county').addEventListener('change', (e) => setArea(e.target.value, ''));
  $('sel-town').addEventListener('change', (e) => setArea(state.county, e.target.value));

  function renderSummary() {
    const towns = D.meta.towns.filter(inArea);
    const pop = towns.reduce((s, t) => s + t.pop, 0), p65 = towns.reduce((s, t) => s + t.pop65, 0);
    const sh = D.shelters.filter((f) => inArea(f.properties));
    const cap = sh.reduce((s, f) => s + f.properties.cap, 0);
    const risky = sh.filter((f) => hzShelter(f.properties)).length;
    const st = D.settlements.filter((f) => inArea(f.properties));
    const lt = D.ltc.filter((f) => inArea(f.properties));
    const rt = towns.map((t) => D.road?.towns[t.county + t.town]).filter(Boolean);
    const rn = rt.reduce((s, t) => s + t.n, 0), rc = rt.reduce((s, t) => s + t.cut, 0);
    $('summary').innerHTML = [
      stat(fmt(pop), '人', '人口'), stat(fmt(p65), '人', `65 歲以上（${pop ? (p65 / pop * 100).toFixed(1) : 0}%）`),
      stat(fmt(sh.length), '處', '避難收容處所'), stat(fmt(cap), '人', '預計收容人數'),
      stat(fmt(risky), '處', FL() ? '位於淹水潛勢的收容所' : '靠近土砂潛勢的收容所', risky > 0), stat(fmt(st.length), '處', '易成孤島地區'),
      stat(fmt(st.reduce((s, f) => s + f.properties.critical, 0)), '人', '孤島地區重大傷病者'), stat(fmt(lt.reduce((s, f) => s + f.properties.residents, 0)), '人', '老人福利機構收容人數'),
      ...(FL() ? [stat(fmt(towns.reduce((s, t) => s + (t.fl_pop || 0), 0)), '人', '淹水潛勢範圍內估計人口'),
        stat(fmt(D.hosp.filter((f) => inArea(f.properties) && f.properties.fl).length), '家', '位於淹水潛勢的醫院', D.hosp.some((f) => inArea(f.properties) && f.properties.fl))]
        : D.road ? [stat(fmt(rn), '處', '道路土砂潛勢交會點'), stat(fmt(rc), '處', '中斷將孤立聚落之交會點', rc > 0)] : []),
    ].join('');
    renderFloodCheck();
    const name = state.town ? state.county + state.town : state.county || '全臺';
    $('summary-note').textContent = `${name}｜人口為 ${D.meta.pop_month.slice(0, 3)} 年 ${+D.meta.pop_month.slice(3)} 月戶政資料。` +
      (FL() ? '淹水潛勢範圍內人口為假設人口平均分布於村里內的估計值。' : '');
  }

  // flood check lists (淹水 only): shelters registered for floods but in the flood area, and hospitals in the flood area
  let flRows = { sh: [], hosp: [] };
  function renderFloodCheck() {
    $('flood-block').hidden = !FL();
    if (!FL()) return;
    flRows.sh = D.shelters.filter((f) => inArea(f.properties) && f.properties.fl_conflict).sort((a, b) => b.properties.flood_cls - a.properties.flood_cls || b.properties.cap - a.properties.cap);
    flRows.hosp = D.hosp.filter((f) => inArea(f.properties) && f.properties.fl).sort((a, b) => b.properties.fl - a.properties.fl);
    const li = (f, i, k, meta) => `<li><button data-k="${k}" data-i="${i}"><span class="t">${esc(f.properties.name)}</span><span class="m">${esc(meta)}</span></button></li>`;
    $('flood-sh').innerHTML = flRows.sh.length ? flRows.sh.slice(0, 100).map((f, i) => li(f, i, 'sh',
      `${f.properties.county}${f.properties.town}・淹水 ${DEPTH[f.properties.flood_cls]}・收容 ${fmt(f.properties.cap)} 人`)).join('') +
      (flRows.sh.length > 100 ? `<li class="note">僅顯示前 100 處（共 ${fmt(flRows.sh.length)} 處），完整清單請下載 CSV。</li>` : '') : '<li class="note">這個範圍沒有。</li>';
    $('flood-sh-n').textContent = `（${fmt(flRows.sh.length)} 處）`;
    $('flood-hosp').innerHTML = flRows.hosp.length ? flRows.hosp.map((f, i) => li(f, i, 'hosp',
      `${f.properties.county}${f.properties.town}・淹水 ${DEPTH[f.properties.fl]}`)).join('') : '<li class="note">這個範圍沒有。</li>';
    $('flood-hosp-n').textContent = `（${fmt(flRows.hosp.length)} 家）`;
  }
  $('flood-block').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-k]'); if (!b) return;
    const f = flRows[b.dataset.k][+b.dataset.i];
    if (b.dataset.k === 'hosp' && !visible.has('hosp')) { visible.add('hosp'); drawLegend(); syncLayers(); }
    focusFeature(f);
  });
  $('flood-csv').addEventListener('click', () => {
    const cols = [['name', '收容所'], ['county', '縣市'], ['town', '鄉鎮市區'], ['vill', '村里'], ['addr', '地址'], ['cap', '預計收容人數'], ['hazards', '名冊登記適用災害'], ['flood_cls', '淹水深度']];
    const rows = flRows.sh.map((f) => ({ ...f.properties, flood_cls: DEPTH[f.properties.flood_cls] }));
    downloadCSV(cols, rows, `登記為水災收容所但位於淹水潛勢_${state.county}${state.town || ''}${state.county ? '' : '全臺'}.csv`);
  });

  // ------------------------------------------------------------ hazard type switch (土砂／淹水)
  const SCOPE = {
    slope: '目前顯示<b>土砂災害</b>判斷：颱風、豪雨引發的土石流與崩塌。',
    flood: '目前顯示<b>淹水</b>判斷：經濟部水利署第三代淹水潛勢圖，<b>24 小時累積雨量 500 毫米</b>情境、淹水深度 0.5 公尺以上。這是情境模擬，不是預報。',
  };
  function setHazard(hz) {
    if (hz === state.hz) return;
    state.hz = hz;
    for (const x of $('hz-seg').children) x.setAttribute('aria-pressed', x.dataset.hz === hz);
    $('scope').innerHTML = SCOPE[hz] + '地震、海嘯不在本平台範圍。';
    const r = ROLES[state.role];
    visible.clear(); forHz(r.on).forEach((k) => visible.add(k));
    restyleShelters(); drawLegend(); syncLayers(); clearRoute();
    $('role-tip').textContent = (FL() && r.tipF) || r.tip;
    const onlyOther = { slope: ['flpct', 'flpop'], flood: ['hosphz'] }[hz];
    for (const o of $('choro-sel').options) o.hidden = onlyOther.includes(o.value);
    const def = (f) => (f && r.choroF) || r.choro || 'none';   // the role's colouring for each hazard
    if (state.choro === def(!FL()) || onlyOther.includes(state.choro)) setChoro(def(FL()));
    map.closePopup(); renderSummary(); renderPrio();
    if (lastNear) nearby(...lastNear, false);
  }
  $('hz-seg').addEventListener('click', (e) => { const b = e.target.closest('button'); if (b) setHazard(b.dataset.hz); });

  // ------------------------------------------------------------ priority list + CSV
  function prioRows() {
    if (state.kind === 'st') {
      const k = FL() ? 'priority_f' : 'priority';
      return D.settlements.filter((f) => inArea(f.properties)).sort((a, b) => b.properties[k] - a.properties[k]);
    }
    return D.ltc.filter((f) => inArea(f.properties))
      .sort((a, b) => (hzLtc(b.properties) - hzLtc(a.properties)) || (ltcUnk(b.properties) - ltcUnk(a.properties)) || (b.properties.residents - a.properties.residents));
  }
  function renderPrio() {
    $('prio-note').textContent = (state.kind === 'st'
      ? `依重大傷病者、長者、嬰幼兒、步行時間與是否${FL() ? '位於淹水潛勢' : '靠近土砂潛勢'}排序。`
      : `先列${FL() ? `所在村里 ${LTC_FLOOD_PCT}% 以上面積位於淹水潛勢` : '所在村里有土石流潛勢溪流'}者，其次為位置僅到鄉鎮、未判定者，各組再依實際收容人數排序。`) +
      '只涵蓋易成孤島地區（原住民族地區）與老人福利機構。';
    const all = prioRows(), rows = all.slice(0, 200);
    $('prio').innerHTML = rows.length ? rows.map((f, i) => {
      const p = f.properties;
      const meta = state.kind === 'st'
        ? `${p.county}${p.town}・${fmt(p.pop)} 人，長者 ${fmt(p.elder)}，重大傷病 ${fmt(p.critical)}，步行 ${p.walk_h ?? '—'} 小時` +
          (p.hosp ? `，到醫院 ${km(p.hosp_m)}${FL() ? (p.hosp_fl ? '（醫院在淹水潛勢內）' : '') : `（土砂潛勢 ${p.hosp_hz} 處）`}` : '')
        : `${p.county}${p.town}・收容 ${fmt(p.residents)} 人／${fmt(p.beds)} 床`;
      const tag = ((state.kind === 'st' ? hzSt(p) : hzLtc(p)) ? `<span class="tag red">${HZ()}</span>` : '') +
        (state.kind === 'ltc' && ltcUnk(p) ? '<span class="tag gray">位置僅到鄉鎮・未判定</span>' : '') +
        (state.kind === 'st' && !FL() && p.spof ? '<span class="tag red">唯一通路</span>' : '');
      return `<li><button data-i="${i}"><span class="t">${esc(p.name)}${tag}</span><span class="m">${esc(meta)}</span></button></li>`;
    }).join('') + (all.length > 200 ? `<li class="note">僅顯示前 200 筆（共 ${fmt(all.length)} 筆），完整清單請下載 CSV。</li>` : '') : '<li class="note">這個範圍沒有資料。</li>';
    $('prio').onclick = (e) => { const b = e.target.closest('button'); if (b) focusFeature(rows[+b.dataset.i]); };
  }
  $('list-kind').addEventListener('click', (e) => {
    const b = e.target.closest('button'); if (!b) return;
    state.kind = b.dataset.kind;
    for (const x of $('list-kind').children) x.setAttribute('aria-pressed', x === b);
    renderPrio();
  });
  $('csv').addEventListener('click', () => {
    const rows = prioRows().map((f) => f.properties);
    if (!rows.length) return;
    const cols = FL() ? (state.kind === 'st'
      ? [['name', '聚落'], ['county', '縣市'], ['town', '鄉鎮市區'], ['hh', '戶數'], ['pop', '人數'], ['elder', '65歲以上'], ['infant', '嬰幼兒'], ['critical', '重大傷病者'], ['walk_h', '步行到公所(小時)'], ['priority_f', '優先分數(淹水)'], ['flood_d', '淹水潛勢深度'],
        ['near_shelter_f', '最近淹水潛勢外收容所'], ['dist_m_f', '直線距離(公尺)'], ['near_weak_f', '最近淹水潛勢外且適合需照護者收容所'], ['dist_weak_f', '直線距離(公尺)'],
        ['hosp', '最近醫院(道路)'], ['hosp_m', '到醫院道路距離(公尺)'], ['hosp_fl_d', '醫院淹水潛勢深度'],
        ['fshel', '道路最近淹水潛勢外收容所'], ['fshel_m', '道路距離(公尺)'], ['fweak', '道路最近淹水潛勢外且適合需照護者收容所'], ['fweak_m', '道路距離(公尺)']]
      : [['name', '機構'], ['type', '屬性'], ['county', '縣市'], ['town', '鄉鎮市區'], ['addr', '地址'], ['beds', '核定床位'], ['residents', '實際收容'], ['loc_p', '定位精度'], ['vill_flood', '所在村里淹水潛勢面積(%)'], ['near_shelter_f', '最近淹水潛勢外收容所'], ['dist_m_f', '直線距離(公尺)'], ['near_weak_f', '最近淹水潛勢外且適合需照護者收容所'], ['dist_weak_f', '直線距離(公尺)']])
      : state.kind === 'st'
      ? [['name', '聚落'], ['county', '縣市'], ['town', '鄉鎮市區'], ['hh', '戶數'], ['pop', '人數'], ['elder', '65歲以上'], ['infant', '嬰幼兒'], ['critical', '重大傷病者'], ['walk_h', '步行到公所(小時)'], ['near_hazard', '靠近土砂潛勢'], ['hazard_note', '土砂潛勢說明'], ['near_shelter', '最近未靠近潛勢收容所'], ['dist_m', '直線距離(公尺)'], ['near_weak', '最近適合需照護者收容所'], ['dist_weak', '直線距離(公尺)'],
        ['hosp', '最近醫院(道路)'], ['hosp_m', '到醫院道路距離(公尺)'], ['hosp_hz', '到醫院沿途土砂潛勢交會點'], ['spof', '唯一通路上的土砂潛勢交會點'],
        ['shel', '道路最近未靠近潛勢收容所'], ['shel_m', '道路距離(公尺)'], ['weak', '道路最近適合需照護者收容所'], ['weak_m', '道路距離(公尺)']]
      : [['name', '機構'], ['type', '屬性'], ['county', '縣市'], ['town', '鄉鎮市區'], ['addr', '地址'], ['beds', '核定床位'], ['residents', '實際收容'], ['loc_p', '定位精度'], ['vill_hazard', '村里內有土石流潛勢溪流'], ['near_shelter', '最近未靠近潛勢收容所'], ['dist_m', '直線距離(公尺)'], ['near_weak', '最近適合需照護者收容所'], ['dist_weak', '直線距離(公尺)']];
    const out = state.kind === 'st'
      ? (FL() ? rows.map((r) => ({ ...r, flood_d: DEPTH[r.flood_cls] || '', hosp_fl_d: DEPTH[r.hosp_fl] || '' })) : rows)
      : rows.map((r) => ltcUnk(r) ? { ...r, loc_p: '鄉鎮中心（未判定潛勢，距離僅供參考）', vill_hazard: '未判定', vill_flood: '未判定' } : { ...r, loc_p: '村里中心' });
    downloadCSV(cols, out, `優先撤離清單_${FL() ? '淹水' : '土砂'}_${state.kind === 'st' ? '聚落' : '機構'}_${state.county}${state.town || ''}${state.county ? '' : '全臺'}.csv`);
  });
  function downloadCSV(cols, rows, name) {
    if (!rows.length) return;
    const cell = (v) => { const s = String(v ?? ''); return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; };
    const csv = '\ufeff' + cols.map((c) => c[1]).join(',') + '\n' + rows.map((r) => cols.map(([k]) => cell(r[k])).join(',')).join('\n');
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }));
    a.download = name;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }

  function focusFeature(f) {
    const [x, y] = f.geometry.coordinates;
    // a point picked from a list must be visible even if its layer was switched off
    const k = D.shelters.includes(f) ? 'shelters' : D.settlements.includes(f) ? 'settlements' : D.ltc.includes(f) ? 'ltc'
      : D.crossings?.includes(f) ? 'roadhz' : null;
    if (k && !visible.has(k)) { visible.add(k); drawLegend(); syncLayers(); }
    // collapse the phone panel first so the map has its final size before centring on the point
    if (innerWidth <= 820) setCollapsed(true);
    map.setView([y, x], Math.max(map.getZoom(), 13));
    if (f.marker) setTimeout(() => f.marker.openPopup(), 250);
  }

  // ------------------------------------------------------------ roles
  $('roles').addEventListener('click', (e) => {
    const b = e.target.closest('button'); if (!b) return;
    const r = ROLES[b.dataset.role]; state.role = b.dataset.role;
    for (const x of $('roles').children) x.setAttribute('aria-pressed', x === b);
    visible.clear(); forHz(r.on).forEach((k) => visible.add(k));
    drawLegend(); syncLayers();
    setChoro((FL() && r.choroF) || r.choro || 'none');
    if (r.kind) $('list-kind').querySelector(`[data-kind="${r.kind}"]`).click();
    $('role-tip').textContent = (FL() && r.tipF) || r.tip;
  });

  // ------------------------------------------------------------ nearby shelters
  const dist = (a, b) => { // metres, equirectangular is fine at these distances
    const R = 6371000, toR = Math.PI / 180, x = (b[0] - a[0]) * toR * Math.cos((a[1] + b[1]) / 2 * toR), y = (b[1] - a[1]) * toR;
    return Math.sqrt(x * x + y * y) * R;
  };
  const openOnly = (p) => (!p.indoor && p.outdoor) || /室外|戶外/.test(p.name);
  const shOk = (p) => !p.approx && !openOnly(p) && (FL() ? p.hazards.includes('水災') : /土石流|坡地災害/.test(p.hazards));
  let lastNear = null;   // last point asked about, so the list can be redone when the hazard changes
  function nearby(lat, lng, fit = true) {
    lastNear = [lat, lng];
    L_.me.clearLayers();
    L.circleMarker([lat, lng], { renderer, radius: 8, color: '#fff', weight: 3, fillColor: '#1565c0', fillOpacity: 1 }).addTo(L_.me);
    // same rules as the "nearest shelter" of the analysis: trusted location, registered for this hazard, not outdoor-only
    const list = D.shelters.filter((f) => shOk(f.properties)).map((f) => ({ f, d: dist([lng, lat], f.geometry.coordinates) })).sort((a, b) => a.d - b.d).slice(0, 6);
    $('nearby').innerHTML = list.map(({ f, d }, i) => {
      const p = f.properties;
      return `<li><button data-i="${i}"><span class="t">${esc(p.name)}<span class="tag ${hzShelter(p) ? `red">${FL() ? '淹水潛勢內' : '近土砂潛勢'}` : `green">${FL() ? '未在淹水潛勢' : '未靠近潛勢'}`}</span>${p.weak_ok ? '<span class="tag gray">適合需照護者</span>' : ''}</span>
        <span class="m">直線 ${km(d)}・收容 ${fmt(p.cap)} 人・${esc(p.hazards)}</span></button></li>`;
    }).join('') + `<li class="note">只列名冊「適用災害類別」含${FL() ? '水災' : '土石流或坡地災害'}、非僅有室外空間，且座標可信的收容所。</li>`;
    $('nearby').onclick = (e) => { const b = e.target.closest('button'); if (b) focusFeature(list[+b.dataset.i].f); };
    const b = L.latLngBounds([[lat, lng], ...list.slice(0, 3).map(({ f }) => [f.geometry.coordinates[1], f.geometry.coordinates[0]])]);
    if (fit) map.fitBounds(b, { padding: [40, 40], maxZoom: 15 });
  }
  $('locate').addEventListener('click', () => {
    if (!navigator.geolocation) { $('nearby').innerHTML = '<li class="note">這個瀏覽器不支援定位，請在地圖上按右鍵或長按。</li>'; return; }
    $('locate').textContent = '定位中…';
    navigator.geolocation.getCurrentPosition(
      (pos) => { $('locate').textContent = '用我的位置找收容所'; nearby(pos.coords.latitude, pos.coords.longitude); },
      () => { $('locate').textContent = '用我的位置找收容所'; $('nearby').innerHTML = '<li class="note">無法取得位置（可能未允許定位）。請在地圖上按右鍵或長按選一個點。</li>'; },
      { enableHighAccuracy: true, timeout: 10000 });
  });
  map.on('contextmenu', (e) => { showMode('daily'); nearby(e.latlng.lat, e.latlng.lng); });

  // ------------------------------------------------------------ live alerts (optional, may be blocked by CORS)
  // Same record format as the alert history: County/Town/Vill, AlertLevel r|y, AlertType D(土石流)|L(大規模崩塌).
  // With no alert the service returns one placeholder row whose County is "-".
  async function loadLive() {
    const link = '<a href="https://246.ardswc.gov.tw/" target="_blank" rel="noopener">土石流防災資訊網</a>';
    try {
      const ctl = new AbortController(); setTimeout(() => ctl.abort(), 10000);
      // demo: ?alerts=alert_sample.json replays a past alert from data/ (only plain file names are accepted)
      const demo = new URLSearchParams(location.search).get('alerts');
      const src = demo && /^[\w-]+\.json$/.test(demo) ? DATA + demo : LIVE_ALERT_URL;
      const res = await fetch(src, { signal: ctl.signal });
      if (!res.ok) throw new Error('alerts ' + res.status);
      const j = await res.json();
      // anything but a list of alert records is treated as unreadable, never as "no alert"
      if (!Array.isArray(j) || !j.length || !j.every((o) => o && typeof o.County === 'string')) throw new Error('alerts: unexpected format');
      const demoTag = src !== LIVE_ALERT_URL ? '<p class="tag red">示範模式：這是過去的警戒紀錄，不是即時資料</p>' : '';
      const rows = j.filter((o) => o.County && o.County !== '-');
      const when = (j[0].LastUpdateDate || '').replace('T', ' ').slice(0, 16);
      if (!rows.length) {
        // the service marks "no alert" with a placeholder row whose County is "-"
        if (!j.some((o) => o.County === '-')) throw new Error('alerts: no placeholder row');
        $('live').innerHTML = `${demoTag}<span class="tag green">目前無警戒</span> 沒有發布土石流或大規模崩塌警戒。<p class="note">農村水保署，更新 ${esc(when || '時間不明')}。詳見${link}。</p>`;
        return;
      }
      // one entry per village, red wins over yellow
      const byVill = new Map();
      for (const o of rows) {
        const key = o.County.replace('台', '臺') + o.Town + o.Vill;
        const cur = byVill.get(key) || { county: o.County.replace('台', '臺'), town: o.Town, vill: o.Vill, red: false, what: new Set() };
        cur.red ||= o.AlertLevel === 'r';
        cur.what.add(o.AlertType === 'L' ? '大規模崩塌 ' + (o.LandslideName || '') : '土石流 ' + (o.DebrisNo || ''));
        byVill.set(key, cur);
      }
      await loadVillages();
      const vf = new Map(D.villages.features.map((f) => [f.properties.county + f.properties.town + f.properties.vill, f]));
      L_alert.clearLayers();
      let pop = 0;
      const list = [...byVill.entries()].sort((a, b) => b[1].red - a[1].red).map(([k, a]) => {
        const f = vf.get(k); const p = f?.properties;
        if (f) {
          pop += p.pop;
          L.geoJSON(f, { renderer, style: { color: a.red ? C.red : '#e0a800', weight: 3, fillColor: a.red ? C.red : '#e0a800', fillOpacity: 0.2 } })
            .bindPopup(() => `<div class="pop"><h3>${a.red ? '紅色' : '黃色'}警戒：${esc(k)}</h3>${dl([['警戒對象', esc([...a.what].join('、'))],
              ['村里人口', fmt(p.pop) + ' 人'], ['65 歲以上', fmt(p.pop65) + ' 人'], ['預計收容量', fmt(p.cap) + ' 人']])}
              <small class="m">${a.red ? '紅色警戒：應勸告或強制撤離。' : '黃色警戒：應勸告疏散。'}依政府公告為準。</small></div>`).addTo(L_alert);
        }
        const label = a.vill === '-' ? `${a.county}${a.town}（鄉鎮層級，${[...a.what].join('、')}）` : k;
        return `<li><span class="tag ${a.red ? 'red">紅色' : 'gray">黃色'}</span> ${esc(label)}${p ? `・${fmt(p.pop)} 人` : ''}</li>`;
      });
      orderLayers();
      const nT = [...byVill.values()].filter((a) => a.vill === '-').length, nV = byVill.size - nT;   // town-level alerts have no village
      $('live').innerHTML = `${demoTag}
        <b>${nV} 個村里${nT ? `、${nT} 個鄉鎮` : ''}發布警戒，村里人口共 ${fmt(pop)} 人</b><ul>${list.slice(0, 40).join('')}</ul>
        ${list.length > 40 ? `<p class="note">僅列前 40 筆，其餘村里仍在地圖上標示。</p>` : ''}
        ${nT ? `<p class="note">鄉鎮層級警戒無法對應到村里，地圖上未標示，人口也未計入。</p>` : ''}
        <p class="note">地圖上以紅框、黃框標出。更新 ${esc(when)}，詳見${link}。</p>`;
    } catch (e) {
      $('live').innerHTML = `無法從網頁直接讀取即時警戒，請到${link}查看。`;
    }
  }

  // ------------------------------------------------------------ events
  let evVillSet = new Set();
  function renderEventCards() {
    $('event-cards').innerHTML = D.events.map((e) => `<button class="card" data-id="${esc(e.id)}" aria-pressed="${state.event === e.id}">
      <span class="where">${esc(e.county + e.town)}</span><span class="tt">${esc(e.title)}</span>
      <span class="when">${esc(e.start)}${e.end ? ' ～ ' + esc(e.end) : ''}</span></button>`).join('');
  }
  $('event-cards').addEventListener('click', (e) => { const b = e.target.closest('.card'); if (b) openEvent(b.dataset.id); });

  async function openEvent(id) {
    const ev = D.events.find((e) => e.id === id); if (!ev) return;
    if (FL()) setHazard('slope');   // these cases are debris-flow / landslide events
    state.event = id; renderEventCards(); clearRoute();
    if (location.hash !== '#ev-' + id) history.replaceState(null, '', '#ev-' + id);
    evVillSet = new Set(ev.isolated_vills.map((v) => ev.county + ev.town + v));
    await loadVillages();
    L_.villages.setStyle(villStyle);
    if (!map.hasLayer(L_.villages)) { L_.villages.addTo(map); L_.villages.bringToBack(); }
    const t = D.meta.towns.find((x) => x.county === ev.county && x.town === ev.town);
    map.invalidateSize();
    if (t) map.fitBounds([[t.bbox[1], t.bbox[0]], [t.bbox[3], t.bbox[2]]], { padding: [20, 20] });
    ['shelters', 'settlements', 'roadhz', 'debris', 'landslide'].forEach((k) => visible.add(k)); drawLegend(); syncLayers();
    if (D.road) await loadCrossings().catch(() => null);
    const cxs = (D.crossings || []).filter((f) => f.properties.county === ev.county && f.properties.town === ev.town);
    const cxCut = cxs.filter((f) => f.properties.cut);

    const vf = D.villages.features.filter((f) => evVillSet.has(f.properties.county + f.properties.town + f.properties.vill)).map((f) => f.properties);
    const inTown = (p) => p.county === ev.county && p.town === ev.town;
    const sh = D.shelters.filter((f) => inTown(f.properties)).map((f) => f.properties);
    const st = D.settlements.filter((f) => inTown(f.properties)).map((f) => f.properties).sort((a, b) => b.priority - a.priority);
    const lt = D.ltc.filter((f) => inTown(f.properties)).map((f) => f.properties);
    const sum = (a, k) => a.reduce((s, x) => s + (x[k] || 0), 0);
    const shIn = sh.filter((p) => evVillSet.has(p.county + p.town + p.vill));
    const alerts = ev.alerts || [];

    $('event-detail').innerHTML = `
      <div class="block"><h2>${esc(ev.title)}</h2><p>${esc(ev.summary)}</p>
        <p class="note">受影響：${esc(ev.isolated_vills.join('、'))}｜${esc(ev.people)}</p></div>
      <div class="block"><h2>受影響村里現況（依 ${D.meta.pop_month.slice(0, 3)} 年 ${+D.meta.pop_month.slice(3)} 月人口資料）</h2>
        <div class="stats">
          ${stat(fmt(sum(vf, 'pop')), '人', '受影響村里人口')}${stat(fmt(sum(vf, 'pop65')), '人', '其中 65 歲以上')}
          ${stat(fmt(shIn.length), '處', '村里內收容所')}${stat(fmt(shIn.filter((p) => p.near_hazard).length), '處', '其中靠近土砂潛勢', shIn.some((p) => p.near_hazard))}
          ${stat(fmt(sum(shIn, 'cap')), '人', '村里內預計收容人數')}${stat(fmt(vf.filter((p) => p.debris_n).length) + ' / ' + vf.length, '個村里', '村里內有土石流潛勢溪流')}
        </div>
        <p class="note">人口為 ${D.meta.pop_month.slice(0, 3)} 年 ${+D.meta.pop_month.slice(3)} 月戶政資料，不是事件當時的數字。</p></div>
      <div class="block"><h2>時間軸</h2><ol class="timeline">${ev.timeline.map((x) => `<li><time>${esc(x.date)}</time>${esc(x.text)}
        ${ev.sources[x.src] ? ` <a href="${esc(ev.sources[x.src].url)}" target="_blank" rel="noopener">［${esc(ev.sources[x.src].outlet)}］</a>` : ''}</li>`).join('')}</ol></div>
      <div class="block"><h2>斷路位置（依報導）</h2><ul>${ev.roads.map((r) => `<li>${esc(r)}</li>`).join('')}</ul>
        <p class="note">新聞沒有精確座標，所以不在地圖上畫斷點，只標出受影響村里（紅框）。</p></div>
      ${D.road ? `<div class="block"><h2>道路土砂潛勢交會點（依 ${+D.road.meta.osm_date.slice(0, 4) - 1911} 年路網套疊）</h2>
        <p>${esc(ev.town)}的道路有 <b>${cxs.length}</b> 處穿越土石流潛勢溪流或緊鄰崩塌地（土石流 ${cxs.filter((f) => f.properties.kind === 'D').length}、崩塌 ${cxs.filter((f) => f.properties.kind === 'L').length}）。
        ${st.some((p) => p.hosp) ? `本${ev.town.slice(-1)}易成孤島地區到最近醫院，道路距離 ${km(Math.min(...st.filter((p) => p.hosp).map((p) => p.hosp_m)))}～${km(Math.max(...st.filter((p) => p.hosp).map((p) => p.hosp_m)))}，沿途最多經過 ${Math.max(...st.filter((p) => p.hosp).map((p) => p.hosp_hz))} 處交會點。` : ''}</p>
        ${cxCut.length ? `<p>其中 <b class="warn">${cxCut.length} 處</b>屬中斷將孤立聚落之交會點，任一處中斷即致後方聚落無道路可通達醫院：</p>
          <ul class="list">${cxCut.slice(0, 12).map((f) => {
            const p = f.properties, i = D.crossings.indexOf(f);
            const who = [...(p.cut_st || []).map((id) => stById.get(id)?.properties.name).filter(Boolean), ...(p.cut_pl || [])];
            return `<li><button data-cx="${i}"><span class="t">${esc(p.road || p.cls)}・${p.kind === 'D' ? '土石流 ' + esc(p.hz) : '崩塌地'}${nearTxt(p)}</span>
              <span class="m">會孤立：${esc([...new Set(who)].slice(0, 8).join('、'))}${who.length > 8 ? ' 等' : ''}</span></button></li>`;
          }).join('')}</ul>`
          : `<p>依路網模型，本${ev.town.slice(-1)}無中斷將孤立聚落之交會點，單一地點中斷時仍有替代道路；但多處同時中斷時，仍可能形成孤島。</p>`}
        <p class="note">颱風豪雨常是多處同時坍方，比單一地點中斷嚴重；這裡只找出「斷一處就孤立」的最脆弱位置（地圖上的黑點）。依 OpenStreetMap 道路網估算。</p></div>` : ''}
      <div class="block"><h2>需照護者</h2><p>${esc(ev.vulnerable)}</p></div>
      ${alerts.length ? `<div class="block"><h2>事件期間土石流警戒紀錄（${alerts.length} 筆）</h2><table class="t"><thead><tr><th>時間</th><th>村里</th><th>警戒</th></tr></thead><tbody>
        ${alerts.slice(0, 40).map((a) => `<tr><td>${esc(a.time)}</td><td>${esc(a.vill)}</td><td>${esc(a.level)}</td></tr>`).join('')}</tbody></table>
        ${alerts.length > 40 ? '<p class="note">僅列前 40 筆。</p>' : ''}
        <p class="note">資料來源：農村水保署「土石流及大規模崩塌警戒發布紀錄」。</p></div>`
        : `<div class="block"><h2>事件期間土石流警戒紀錄</h2><p class="note">水保署開放的警戒紀錄只保留最近約一萬筆（${esc(ev.alert_window?.[0])} ～ ${esc(ev.alert_window?.[1])}），涵蓋不到這次事件。</p></div>`}
      ${(ev.later_alerts || []).length ? `<div class="block"><h2>事件之後的警戒</h2><ul>${ev.later_alerts.map((a) => `<li><b>${esc(a.name)}</b>（${esc(a.first)}～${esc(a.last)}）：
        ${a.red.length ? `<span class="tag red">紅色</span>${esc(a.red.join('、'))} ` : ''}${a.yellow.length ? `<span class="tag gray">黃色</span>${esc(a.yellow.join('、'))}` : ''}</li>`).join('')}</ul>
        <p class="note">這些警戒期間沒有查到孤島或斷路的新聞報導，所以「最近一次孤島事件」仍是上面這一場。</p></div>` : ''}
      <div class="block"><h2>${esc(ev.town)}的易成孤島地區（${st.length} 處）</h2>
        ${st.length ? `<table class="t"><thead><tr><th>地區</th><th class="c">人數</th><th class="c">長者</th><th class="c">重大傷病</th><th>到醫院</th><th>最近未靠近潛勢收容所</th></tr></thead><tbody>
        ${st.map((p) => `<tr><td>${esc(p.name)}${p.near_hazard ? '<span class="tag red">土砂潛勢</span>' : ''}</td><td class="c">${fmt(p.pop)}</td><td class="c">${fmt(p.elder)}</td><td class="c">${fmt(p.critical)}</td>
          <td>${p.hosp ? `${km(p.hosp_m)}<br><small>土砂潛勢 ${p.hosp_hz} 處</small>` : '—'}</td>
          <td>${esc(p.shel || p.near_shelter)}<br><small>${p.shel ? '道路 ' + km(p.shel_m) : '直線 ' + km(p.dist_m)}</small></td></tr>`).join('')}</tbody></table>`
        : `<p class="note">清冊中沒有本${ev.town.slice(-1)}的資料。</p>`}
        <p class="note">全${ev.town.slice(-1)}收容所 ${sh.length} 處，其中 ${sh.filter((p) => p.near_hazard).length} 處靠近土砂潛勢；老人福利機構 ${lt.length} 家，收容 ${fmt(sum(lt, 'residents'))} 人。</p></div>
      <div class="block"><h2>從這次事件學到的</h2><ul>${ev.lessons.map((x) => `<li>${esc(x)}</li>`).join('')}</ul></div>
      <div class="block"><h2>資料來源</h2><ul>${ev.sources.map((s) => `<li><a href="${esc(s.url)}" target="_blank" rel="noopener">${esc(s.title)}</a>（${esc(s.outlet)}，${esc(s.date)}）</li>`).join('')}</ul></div>`;
    $('side').scrollTop = 0;
  }
  $('event-detail').addEventListener('click', (e) => {
    const b = e.target.closest('[data-cx]');
    if (b && D.crossings) focusFeature(D.crossings[+b.dataset.cx]);
  });
  function closeEvent() {
    state.event = null; evVillSet = new Set();
    if (D.villages) { L_.villages.setStyle(villStyle); if (state.choro === 'none') map.removeLayer(L_.villages); }
  }

  // ------------------------------------------------------------ about
  function renderAbout() {
    const m = D.meta;
    $('about').innerHTML = `
      <h2>適用災害</h2>
      <p>「一般查詢」上方可切換兩種災害：<b>土砂</b>（颱風、豪雨引發的土石流與崩塌）與<b>淹水</b>（豪雨造成的淹水），地震、海嘯不在本平台範圍。切換後收容所分級、優先撤離排序、最近收容所、圖層與統計都跟著改變。「近期災害事件」呈現近期災害案例。</p>
      <h3>土砂</h3>
      <table class="t"><thead><tr><th>項目</th><th>判斷依據</th></tr></thead><tbody>
      <tr><td>靠近土砂潛勢（收容所、聚落）</td><td>${m.buffer_m} 公尺內有土石流潛勢溪流或崩塌地</td></tr>
      <tr><td>道路土砂潛勢交會點、中斷將孤立聚落之交會點</td><td>道路穿越土石流潛勢溪流，或 ${D.road ? D.road.meta.slide_buf : 30} 公尺內有崩塌地</td></tr>
      <tr><td>到醫院沿途土砂潛勢交會點</td><td>同上，沿著到醫院的道路路線累計</td></tr>
      <tr><td>優先撤離分數</td><td>以重大傷病者、長者、嬰幼兒、步行時間為主；靠近土砂潛勢加 50 分</td></tr>
      <tr><td>易成孤島地區</td><td>原民會清冊，颱風豪雨時容易因道路中斷而對外隔絕的部落</td></tr>
      <tr><td>土石流警戒</td><td>農業部農村發展及水土保持署發布的警戒</td></tr>
      </tbody></table>
      <h3>淹水</h3>
      <table class="t"><thead><tr><th>項目</th><th>判斷依據</th></tr></thead><tbody>
      <tr><td>位於淹水潛勢（收容所、聚落、醫院）</td><td>點位落在 24 小時 500 毫米情境淹水深度 0.5 公尺以上的範圍</td></tr>
      <tr><td>登記為水災收容所，但位於淹水潛勢</td><td>名冊「適用災害類別」含水災，且點位位於上述範圍</td></tr>
      <tr><td>村里淹水潛勢面積、範圍內估計人口</td><td>村里面積落在上述範圍的比例；人口與 65 歲以上人口依此比例推估</td></tr>
      <tr><td>老人福利機構</td><td>所在村里有 ${LTC_FLOOD_PCT}% 以上面積位於上述範圍（機構沒有座標，只能用村里判斷）</td></tr>
      <tr><td>最近淹水潛勢外收容所</td><td>不在上述範圍、名冊「適用災害類別」含水災、非僅有室外空間且座標可信的收容所中，直線距離最近的一處</td></tr>
      <tr><td>優先撤離分數</td><td>同土砂，改為位於淹水潛勢加 50 分</td></tr>
      </tbody></table>
      <p class="note">收容涵蓋率、65 歲以上比例、到醫院道路距離是人口與道路資料，不分災害類型。收容所說明中的「名冊登記適用災害」（例如水災、震災、海嘯）是原始名冊填寫的內容；淹水模式會拿它和淹水潛勢比對，列出不一致的收容所。</p>
      <h2>核心問題</h2>
      <p>災前疏散撤離決策須同時考量撤離對象、收容配置與聯外路網，但相關資訊分散於人口、社福機構、避難收容處所及災害潛勢等不同資料，難以快速交叉判讀。本平台整合全臺相關空間資訊，聚焦以下三項核心問題：</p>
      <ul><li><b>保全對象難以即時盤點</b>：針對易成孤島地區，彙整人口數、65 歲以上長者、重大傷病者及老人福利機構收容人數，以評估撤離規模與優先順序。</li>
      <li><b>收容量能與區位適宜性不易檢核</b>：檢視各村里收容涵蓋率，以及收容量是否足以容納全村撤離人口（收容量缺口）；檢核收容處所是否鄰近土砂潛勢區或位於淹水潛勢區、是否適合需照護者。登記為水災收容所但位於淹水潛勢者，另列清單供追蹤。</li>
      <li><b>聯外道路中斷與孤島風險難以預判</b>：辨識鄰近土石流潛勢溪流或崩塌地之聚落與收容處所；以路網套疊找出道路土砂潛勢交會點及中斷將孤立聚落之交會點，並計算通往醫院與收容處所路線沿途經過的交會點數；淹水情境下另標示位於淹水潛勢之醫院。另輔以孤島災例回顧（高雄桃源、臺東海端、桃園復興），供實務參照。</li></ul>
      <h2>資料（整理日期 ${esc(m.built)}）</h2>
      <table class="t"><tbody>
      <tr><td>避難收容處所點位檔<br><small>資料集更新 2025-12-16，下載 2026-12-21</small></td><td>${src('內政部消防署', 'https://data.gov.tw/dataset/73242')}</td><td class="n">${fmt(m.counts.shelters)}</td></tr>
      <tr><td>盤點易成孤島地區暨防救災整備情形一覽表<br><small>${esc(m.isolated_year)} 年度，下載 2026-12-21</small></td><td>${src('原住民族委員會', 'https://data.gov.tw/dataset/151008')}</td><td class="n">${fmt(m.counts.settlements)}</td></tr>
      <tr><td>全國老人福利機構名冊<br><small>資料集更新 2026-11-18，下載 2026-12-21</small></td><td>${src('衛生福利部社會及家庭署', 'https://data.gov.tw/dataset/8572')}</td><td class="n">${fmt(m.counts.ltc)}</td></tr>
      <tr><td>村里戶數、單一年齡人口<br><small>${m.pop_month.slice(0, 3)} 年 ${+m.pop_month.slice(3)} 月，下載 2026-12-21</small></td><td>${src('內政部戶政司', 'https://data.gov.tw/dataset/77132')}</td><td class="n">${fmt(m.counts.villages)}</td></tr>
      <tr><td>村里界、鄉鎮市區界<br><small>村里界 115 年 11 月 26 日版、鄉鎮市區界 114 年 3 月 18 日版，下載 2026-12-21</small></td><td>國土測繪中心（${src('村里界', 'https://data.gov.tw/dataset/7438')}、${src('鄉鎮市區界', 'https://data.gov.tw/dataset/7441')}）</td><td></td></tr>
      <tr><td>土石流潛勢溪流<br><small>113 年度 1,736 條，下載 2026-12-21</small></td><td>${src('農業部農村發展及水土保持署', 'https://data.gov.tw/dataset/167440')}</td><td class="n">${fmt(m.counts.debris)}</td></tr>
      <tr><td>全臺崩塌地圖層<br><small>114 年度，下載 2026-12-21</small></td><td>${src('農業部農村發展及水土保持署', 'https://data.gov.tw/dataset/179093')}</td><td class="n">${fmt(m.counts.landslide)}</td></tr>
      <tr><td>土石流及大規模崩塌警戒發布紀錄<br><small>用於近期災害事件，下載 2026-12-21；即時警戒另由網頁直接讀取</small></td><td>${src('農業部農村發展及水土保持署', 'https://data.gov.tw/dataset/156617')}</td><td></td></tr>
      <tr><td>淹水潛勢圖<br><small>第三代，24 小時 500 毫米，下載 2026-12-22</small></td><td>${src('經濟部水利署', 'https://data.gov.tw/dataset/25766')}</td><td class="n">${fmt(m.counts.flood_km2)} 平方公里</td></tr>
      ${D.road ? `<tr><td>道路、醫院、部落地名<br><small>${esc(D.road.meta.osm_date)} 版，下載 2026-12-21</small></td><td>© <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">OpenStreetMap</a> 貢獻者（ODbL）</td><td class="n">${fmt(D.road.meta.ways)}</td></tr>` : ''}
      </tbody></table>
      <p class="note">政府機關資料依<a href="https://data.gov.tw/license" target="_blank" rel="noopener">政府資料開放授權條款第 1 版</a>使用；底圖為國土測繪中心電子地圖，依該中心圖資使用規範使用。OpenStreetMap 資料依 ODbL 授權，本平台據以產製之道路交會點、路線與醫院資料（含下載檔案）同依 ODbL 提供。「下載」為本平台取得資料之日期。</p>
      <h2>收容與撤離分析方法</h2>
      <ul>
      <li>「靠近土砂潛勢」：點位周邊 ${m.buffer_m} 公尺範圍內有土石流潛勢溪流或崩塌地者。此距離門檻為本平台自訂，<b>未標示者仍可能發生災害</b>。</li>
      <li>「最近未靠近潛勢收容所」：直線距離最近，且同時符合下列條件之收容所：未靠近土砂潛勢；名冊「適用災害類別」含土石流或坡地災害；非僅有室外空間（「室內」「室外」欄位為僅室外，或名稱標示室外、戶外者，均排除）；座標可信（暫以村里中心標示者不列入）。淹水模式之「最近淹水潛勢外收容所」條件相同，惟改為未位於淹水潛勢範圍，且「適用災害類別」含水災。山區實際道路距離可能為直線距離之數倍，故易成孤島地區另列依道路距離計算之最近收容所。</li>
      <li>「需照護者」：避難時需他人協助或特別照顧者，如長者、身心障礙者、孕婦、嬰幼兒及病患。收容所是否「適合需照護者」，依內政部消防署避難收容處所名冊「適合避難弱者安置」欄位判定；該欄位僅填「是」或「否」，名冊未附定義，本平台改採中性用詞，上述範圍依一般防災用語界定。「最近適合需照護者收容所」為適合安置需照護者之收容所中距離最近者。</li>
      <li>「村里收容量」：各收容所之預計收容人數，平均分配予其「預計收容村里」欄位所列村里；該欄位未填者，計入收容所所在村里。「收容涵蓋率」＝村里收容量÷村里人口。</li>
      <li>「收容量缺口」＝村里人口－村里收容量，即假設全村（里）人口撤離時，收容空間不足之人數；收容量足以容納全村人口者標示為「足夠」。實務上全村（里）撤離情形少見，此數值代表最不利情境下之收容壓力，並非預估短缺人數。此外，村里收容量係依前項方式分配，並非村里內實際收容空間，鄰近村里之收容所亦可能提供收容。</li>
      <li>老人福利機構：名冊未提供座標，以地址所在村里之中心點定位；土砂潛勢改以「所在村里內是否有土石流潛勢溪流」判定，淹水潛勢以所在村里淹水面積比例判定。地址無法對應村里者（共 ${fmt(D.ltc.filter((f) => ltcUnk(f.properties)).length)} 家）以鄉鎮市區中心點定位，不進行潛勢判定，地圖以淡色標示，清單與下載檔註明「未判定」，其最近收容所距離自鄉鎮市區中心起算，僅供參考。</li>
      <li>「優先撤離分數」＝重大傷病者人數×10＋長者人數＋嬰幼兒人數＋步行時間（小時）×20，靠近土砂潛勢者另加 50 分（淹水模式改為位於淹水潛勢者）；此分數僅供排序參考。</li>
      </ul>
      <h2>淹水分析方法</h2>
      <ul>
      <li>圖資性質：淹水潛勢圖係假設特定降雨情境，以數值模式模擬可能之淹水範圍與深度，<b>並非淹水預報</b>，亦不代表實際必然淹水或不淹水。依水利署說明，該圖供防災整備使用，不作為土地使用管制或不動產價格之參考。</li>
      <li>情境設定：採 <b>24 小時累積雨量 500 毫米</b>情境，此情境為地方政府「水災危險潛勢地區疏散撤離」計畫及學校災害潛勢評估所常用，500 毫米亦為中央氣象署「超大豪雨」之門檻。淹水深度 <b>0.5 公尺以上</b>視為危險，與地方疏散撤離作業常用標準一致。</li>
      <li>圖資版本：採第三代淹水潛勢圖，各縣市圖資多於民國 103～105 年製作（全國合併檔於 2022 年彙整），其後之排水改善工程與新開發區未反映於圖中。第四代圖資陸續發布中（高雄市已於 2025 年發布），本平台尚未納入。</li>
      <li>判定方式：收容所、聚落及醫院均以點位判定是否位於淹水潛勢範圍，未考量建物樓層與防水設施；位於淹水範圍內之多樓層建物，高樓層仍可能可供使用。</li>
      <li>「淹水潛勢範圍內估計人口」＝村里人口×村里淹水面積比例，係假設人口均勻分布；農地比例高或住宅集中之村里，可能有高估或低估情形。</li>
      <li>醫院：取 OpenStreetMap 名稱含「醫院」之地點（排除條件同「道路分析方法」）共 ${D.road ? fmt(D.road.meta.hospitals) : ''} 處，其中 ${fmt(D.road?.meta.hospitals_flood)} 處位於淹水潛勢範圍。</li>
      </ul>
      ${D.road ? `<h2>道路分析方法</h2>
      <ul>
      <li>路網建置：採 OpenStreetMap 之國道、省道、縣道、鄉道、一般道路及社區道路，於道路交會處連接成網；標示為簡易道路（track）之產業道路與林道，以及服務道路、步道均不納入。距離以道路長度計算，未考量車速與單行道。</li>
      <li>「道路土砂潛勢交會點」：道路穿越土石流潛勢溪流，或道路 ${D.road.meta.slide_buf} 公尺範圍內有崩塌地之處，全臺共 ${fmt(D.road.meta.crossings)} 處（其中土石流 ${fmt(D.road.meta.crossings_d)} 處）。社區道路上之交會點，僅於位在聚落至醫院之路線上，或屬中斷將孤立聚落之交會點時列出。</li>
      <li>「到最近醫院」：沿道路最短路徑至最近醫院之距離。醫院係取 OpenStreetMap 名稱含「醫院」之地點，並排除名稱含護理之家、護理所、居家、門診、社區、中醫醫院、中醫診所或以「站」結尾者（如附設護理之家、門診中心、團體家屋、醫療站），共 ${fmt(D.road.meta.hospitals)} 處，不含診所與衛生所。部分精神專科醫院仍列入，實際急診與收治能力請以衛生福利部資料為準。</li>
      <li>「中斷將孤立聚落之交會點」：該路段為唯一通路，一旦此處中斷，後方聚落即無任何道路可通達醫院，全臺共 ${fmt(D.road.meta.crossings_cut)} 處。交會點名稱後之「（X 附近）」為 5 公里內最近之 OpenStreetMap 聚落，用以區分同一道路上之多處交會點。後方聚落名稱取自 OpenStreetMap 地名，僅顯示中文名稱；部分地名附有志願者標註之羅馬拼音，因無官方資料可供查證，故不採用。</li>
      <li>分析限制：僅分析<b>單點中斷</b>情形。颱風期間常有多處同時坍方，如南橫公路、台 7 線等兩端皆可通行之道路，單點中斷不致孤立，但兩端同時中斷時仍可能形成孤島。</li>
      <li>村里之「到最近醫院」距離，取村里內各道路點之中位數。易成孤島地區若 ${fmt(D.road.meta.snap_max)} 公尺範圍內無一般道路，則不進行道路分析。</li>
      <li>資料限制：OpenStreetMap 為志願者協作繪製之地圖，山區道路可能缺漏或已不通行，分析結果僅供整備參考。</li>
      </ul>` : ''}
      <h2>個人資料保護</h2>
      <p>易成孤島地區清冊之聯絡窗口姓名與電話、避難收容處所管理人姓名與電話，以及老人福利機構負責人姓名，均於資料處理階段移除，不會出現於網頁或下載檔案中。收容所名冊之「預計收容村里」欄位原為自由填寫，部分內容夾帶村里長姓名與手機號碼，故僅保留可比對之正式村里名稱。</p>
      <h2>資料品質與處理說明</h2>
      <ul><li>收容所座標異常：名冊中有 ${fmt(m.counts.shelters_moved_osm + m.counts.shelters_approx)} 筆座標位於所列鄉鎮市區界外 1 公里以上（例如多筆苗栗縣、嘉義縣之收容所共用臺北市大安區同一點位，或緯度誤植致點位落於海上）。其中 ${fmt(m.counts.shelters_moved_osm)} 筆改採 OpenStreetMap 同名地點之位置；其餘 ${fmt(m.counts.shelters_approx)} 筆暫以村里中心點標示，不進行土砂潛勢判定，亦不納入「最近收容所」計算。</li>
      <li>罕用字缺漏：收容所名冊與易成孤島地區清冊之原始檔案中，部分罕用字顯示為「?」（例如土坂村之「坂」、興化廍之「廍」）。已依內政部村里名稱及 OpenStreetMap 地名補正可確認之字；無法確認者以「□」表示，請以原提供機關資料為準。</li>
      <li>易成孤島地區清冊座標格式錯誤：計 7 筆（含度分秒格式、TWD97 坐標、缺少小數點及空白值），已自動轉換；無座標者（共 ${fmt(D.settlements.filter((f) => f.properties.approx).length)} 筆）以清冊所列村里之中心點代替。</li>
      <li>其他：老人福利機構名冊未提供座標（定位方式詳見「收容與撤離分析方法」）；收容所所在村里，以其點位所落入之村里界判定。</li></ul>
      <h2>使用聲明</h2>
      <p>本平台為防災整備參考與分析展示工具，非即時救災指揮依據；各圖層資料更新存有時間落差，實際疏散撤離作業及收容資訊，請以中央與地方政府最新公告為準。</p>`;
  }

  // ------------------------------------------------------------ search
  let index = [];
  function buildIndex() {
    index = [
      ...D.meta.counties.map((c) => ({ label: c.county, kind: '縣市', go: () => setArea(c.county, '') })),
      ...D.meta.towns.map((t) => ({ label: t.county + t.town, kind: '鄉鎮市區', go: () => setArea(t.county, t.town) })),
      ...D.shelters.map((f) => ({ label: f.properties.name, kind: '收容所・' + (f.properties.town || ''), go: () => focusFeature(f) })),
      ...D.settlements.map((f) => ({ label: f.properties.name, kind: '孤島地區・' + f.properties.town, go: () => focusFeature(f) })),
      ...D.ltc.map((f) => ({ label: f.properties.name, kind: '機構・' + f.properties.town, go: () => focusFeature(f) })),
    ];
  }
  let hits = [];
  $('q').addEventListener('input', () => {
    const q = $('q').value.trim().replace(/台/g, '臺');
    if (!q) { $('results').hidden = true; return; }
    hits = index.filter((x) => x.label.replace(/台/g, '臺').includes(q)).slice(0, 12);
    $('results').innerHTML = hits.length ? hits.map((h, i) => `<li><button data-i="${i}">${esc(h.label)}<small>${esc(h.kind)}</small></button></li>`).join('') : '<li class="note" style="padding:8px">找不到</li>';
    $('results').hidden = false;
  });
  $('results').addEventListener('click', (e) => {
    const b = e.target.closest('button'); if (!b) return;
    showMode('daily'); hits[+b.dataset.i].go(); $('results').hidden = true; $('q').value = '';
  });
  document.addEventListener('click', (e) => { if (!e.target.closest('.search')) $('results').hidden = true; });

  // ------------------------------------------------------------ modes / hash
  function showMode(mode) {
    for (const b of document.querySelectorAll('.tabs button')) b.setAttribute('aria-selected', b.dataset.mode === mode);
    for (const m of ['daily', 'events', 'about']) $('panel-' + m).hidden = m !== mode;
    if (mode !== 'events') closeEvent();
    if (mode === 'events' && !state.event) { $('event-detail').innerHTML = ''; renderEventCards(); }
    const h = mode === 'events' ? (state.event ? '#ev-' + state.event : '#events') : '#' + mode;
    if (location.hash !== h) history.replaceState(null, '', h);
    setCollapsed(false);
  }
  document.querySelector('.tabs').addEventListener('click', (e) => { const b = e.target.closest('button'); if (b) showMode(b.dataset.mode); });
  function route() {
    const h = location.hash.slice(1);
    if (h.startsWith('ev-')) { showMode('events'); openEvent(h.slice(3)); }
    else if (h === 'events' || h === 'about') showMode(h);
    else showMode('daily');
  }
  window.addEventListener('hashchange', route);
  // one place sets the phone panel state, so the button text and aria-expanded always match it
  function setCollapsed(c) {
    $('side').classList.toggle('collapsed', c);
    $('sheet').textContent = c ? '展開面板' : '收合面板';
    $('sheet').setAttribute('aria-expanded', !c);
    map.invalidateSize();   // the map area grew or shrank: redraw the canvas to the new size
  }
  $('sheet').addEventListener('click', () => setCollapsed(!$('side').classList.contains('collapsed')));

  // ------------------------------------------------------------ boot
  (async () => {
    busy(true, '載入資料中…');
    try {
      const [meta, sh, st, lt, deb, evs, road] = await Promise.all([getJSON('meta.json'), getJSON('shelters.geojson'),
        getJSON('settlements.geojson'), getJSON('ltc.geojson'), getJSON('debris.geojson'), getJSON('events.json'),
        getJSON('road_stats.json').catch(() => null)]);
      D.hosp = (await getJSON('hospitals.geojson').catch(() => ({ features: [] }))).features;
      D.meta = meta; D.shelters = sh.features; D.settlements = st.features; D.ltc = lt.features; D.events = evs; D.road = road;
      for (const f of D.settlements) {
        stById.set(f.properties.stid, f);
        if (road) Object.assign(f.properties, road.settlements[f.properties.stid] || {});
      }
      if (road) map.attributionControl.addAttribution('道路：© <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> 貢獻者');
      L_.debris.addData(deb);
      addPoints(); fillCounties(); buildIndex(); renderAbout(); drawLegend(); syncLayers();
      setArea('', '', false); renderEventCards();
      $('foot-dates').textContent = ` 資料整理日期 ${meta.built}。`;
      // phones hide the page footer, so the same notice is repeated at the end of the side panel
      $('foot-m').textContent = document.querySelector('.foot').textContent.trim();
      route();
      loadLive();
    } catch (e) {
      $('loading').textContent = '資料載入失敗：' + e.message + '（請用網頁伺服器開啟，不要直接雙擊檔案）';
      busyN = 1; return;
    }
    busy(false);
  })();
}
