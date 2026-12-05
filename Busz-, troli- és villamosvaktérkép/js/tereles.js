/* Terelés – akadály kijelölése, az érintett vonalak a GTFS-ből, terelési útvonalak berajzolása. */
(function () {
  'use strict';

  const NET = window.STREET_NETWORK;
  const DATA = window.TERELES_ROUTES;
  const ROUTES = DATA.routes;
  const BY_ID = new Map(ROUTES.map((r) => [r.id, r]));
  const BY_NAME = new Map(ROUTES.map((r) => [r.name.toUpperCase(), r]));

  const COLORS = {
    ...BaseMap.COLORS,
    closure: '#d40000',
    pen: '#1d4ed8',
    label: '#262626',
    near: '#8a8f98',
  };
  // Terelési útvonalak színei: a busz kékjétől, a troli és a lezárás pirosától jól elváljanak.
  const DETOUR_COLORS = ['#15803d', '#e07b00', '#7c3aed', '#0f8a80', '#c026d3', '#8b5a2b', '#5b7f0f', '#1e3a8a'];
  const DETOUR_NAMES = ['zöld', 'narancs', 'lila', 'türkiz', 'magenta', 'barna', 'olíva', 'sötétkék'];

  const SNAP_PX = 26;
  const MIN_RUN = 40;          // ennyi métert kell a lezárt szakaszon haladnia a vonalnak
  const EMPTY = { type: 'FeatureCollection', features: [] };
  // ------------------------------------------------------------------ segédek

  const $ = (id) => document.getElementById(id);
  const line = (coords, props = {}) => ({ type: 'Feature', properties: props, geometry: { type: 'LineString', coordinates: coords } });
  const point = (coords, props = {}) => ({ type: 'Feature', properties: props, geometry: { type: 'Point', coordinates: coords } });
  const fc = (features) => ({ type: 'FeatureCollection', features });
  const project = window.projectMeters;
  const fmtDist = (m) => (m < 1000 ? `${Math.round(m / 10) * 10} m` : `${(m / 1000).toFixed(1).replace('.', ',')} km`);
  const art = (s) => (/^[aáeéiíoóöőuúüű]/i.test(s) || /^(1|5)/.test(s) ? 'az' : 'a');
  const uid = () => Math.random().toString(36).slice(2, 9);

  function lineLength(l) {
    let m = 0;
    for (let i = 1; i < l.length; i++) {
      const [x1, y1] = project(l[i - 1][0], l[i - 1][1]), [x2, y2] = project(l[i][0], l[i][1]);
      m += Math.hypot(x2 - x1, y2 - y1);
    }
    return m;
  }

  // Értesítés, megerősítés, fájlba mentés: js/ui.js (közös a tervező oldallal).
  const { toast, ask } = UI;

  const DISCARD = 'Az aktuális eset nem mentett változásai elvesznek.';

  function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }

  /** Vonalszám-csempe a vonal saját színében. */
  function tile(route, tag = 'span', cls = '') {
    const e = el(tag, `tile ${cls}`.trim(), route.name);
    e.style.setProperty('--route', route.color);
    if (tag === 'button') e.type = 'button';
    return e;
  }

  // Megnevezett utcák (js/streetnames.js): térképi feliratok, és a rajzolt útvonalak leírása utcanevekkel.
  const Streets = window.StreetNames;

  // ------------------------------------------------------------------ állapot

  const STORE_KEY = 'tereles.current.v1';
  const CASES_KEY = 'tereles.cases.v1';
  const PREFS_KEY = 'tereles.prefs.v1';
  const load = (key, fallback) => {
    try { return JSON.parse(localStorage.getItem(key)) || fallback; } catch (e) { return fallback; }
  };
  const save = (key, value) => {
    try { localStorage.setItem(key, JSON.stringify(value)); } catch (e) { /* privát mód */ }
  };
  const prefs = Object.assign({ snap: true, showRoutes: true }, load(PREFS_KEY, {}));

  function blankCase() {
    return {
      id: null,
      title: '',
      obstacle: { kind: 'section', point: null, radius: 35, oneway: false, segments: [], startNew: true },
      detours: [],
      assign: {},   // 'vonal:irány' → '' | terelés-azonosító | 'short' | 'cancel' | 'none'
      extra: [],    // kézzel hozzáadott vonalak azonosítója
    };
  }

  let state = blankCase();
  let tool = 'obstacle';      // mit rajzol a kattintás: 'obstacle', egy terelés azonosítója vagy null
  let focusRoute = null;      // a listában rámutatott vonal (kiemelés a térképen)
  let hits = [];              // [{ route, dirs: Map(irány → { share, partial }), stops, manual }]
  let near = [];

  const graph = new StreetGraph(NET);

  // ------------------------------------------------------------------ térkép

  function startBounds() {
    // Kezdőnézet: a belváros és a trolibuszhálózat környéke.
    let w = 180, s = 90, e = -180, n = -90;
    for (const r of ROUTES) {
      if (r.mode !== 'troli') continue;
      for (const d of r.directions) for (const [x, y] of d.shape) {
        w = Math.min(w, x); e = Math.max(e, x); s = Math.min(s, y); n = Math.max(n, y);
      }
    }
    return [[w, s], [e, n]];
  }

  const round = { 'line-cap': 'round', 'line-join': 'round' };

  function closureStripes(id, geometry, widths) {
    const filter = ['==', ['geometry-type'], geometry];
    return [
      { id: `closure-${id}-casing`, type: 'line', source: 'closure', filter, layout: round,
        paint: { 'line-color': COLORS.ink, 'line-width': widths[0] } },
      { id: `closure-${id}`, type: 'line', source: 'closure', filter, layout: round,
        paint: { 'line-color': COLORS.closure, 'line-width': widths[1] } },
      { id: `closure-${id}-dash`, type: 'line', source: 'closure', filter,
        paint: { 'line-color': COLORS.paper, 'line-dasharray': [1, 1.4], 'line-width': widths[2] } },
    ];
  }

  function overlay() {
    const zw = BaseMap.zoomWidth;
    const sources = {
      names: { type: 'geojson', data: Streets.geojson(), tolerance: 0.4 },
      near: { type: 'geojson', data: EMPTY },
      routes: { type: 'geojson', data: EMPTY },
      closure: { type: 'geojson', data: EMPTY },
      detours: { type: 'geojson', data: EMPTY },
      detourLabels: { type: 'geojson', data: EMPTY },
      stops: { type: 'geojson', data: EMPTY },
      anchors: { type: 'geojson', data: EMPTY },
      preview: { type: 'geojson', data: EMPTY },
      hover: { type: 'geojson', data: EMPTY },
    };
    const detourWidth = zw(11, 3, 14, 4.5, 16, 7, 18.5, 11);
    const arrowLayout = {
      'symbol-placement': 'line',
      'icon-rotation-alignment': 'map',
      'icon-allow-overlap': true,
      'icon-ignore-placement': true,
      'icon-size': zw(11, 0.8, 14, 1, 18.5, 1.4),
    };
    const layers = [
      { id: 'near', type: 'line', source: 'near', layout: round,
        paint: { 'line-color': COLORS.near, 'line-opacity': 0.7, 'line-width': zw(11, 1.4, 14, 2.2, 17, 3.5) } },
      { id: 'routes', type: 'line', source: 'routes', layout: round,
        paint: { 'line-color': ['get', 'color'], 'line-opacity': 0.55, 'line-width': zw(11, 2.4, 14, 3.4, 16, 5, 18.5, 8) } },
      { id: 'routes-hl', type: 'line', source: 'routes', layout: round, filter: ['==', ['get', 'id'], ''],
        paint: { 'line-color': ['get', 'color'], 'line-width': zw(11, 4, 14, 6, 16, 8, 18.5, 12) } },

      // Az akadály: piros-fehér csíkos sáv fekete kontúrral; pontnál áttetsző kör is.
      { id: 'closure-fill', type: 'fill', source: 'closure', filter: ['==', ['geometry-type'], 'Polygon'],
        paint: { 'fill-color': COLORS.closure, 'fill-opacity': 0.16 } },
      ...closureStripes('road', 'LineString', [zw(11, 8, 14, 11, 17, 18), zw(11, 6, 14, 9, 17, 15), zw(11, 2.5, 14, 4, 17, 7)]),
      ...closureStripes('edge', 'Polygon', [zw(11, 4, 15, 6), zw(11, 2.5, 15, 4), zw(11, 1.2, 15, 2)]),
      { id: 'closure-arrows', type: 'symbol', source: 'closure', filter: ['==', ['get', 'oneway'], true],
        layout: { ...arrowLayout, 'icon-image': 'arrow-ink', 'symbol-spacing': 60 } },

      { id: 'detour-halo', type: 'line', source: 'detours', layout: round,
        paint: { 'line-color': COLORS.paper, 'line-width': zw(11, 6, 14, 8.5, 16, 12, 18.5, 18) } },
      { id: 'detour', type: 'line', source: 'detours', layout: round,
        paint: { 'line-color': ['get', 'color'], 'line-width': detourWidth,
          'line-opacity': ['case', ['get', 'active'], 1, 0.9] } },
      { id: 'detour-arrows', type: 'symbol', source: 'detours', filter: ['==', ['get', 'both'], false],
        layout: { ...arrowLayout, 'icon-image': ['concat', 'arrow-', ['get', 'ci']], 'symbol-spacing': 90 } },

      ...Streets.layers({ color: COLORS.label, halo: COLORS.paper }),

      // A terelés vonalszámai a vonal felénél, a terelés színében (a hosszú lista a kanyargó
      // vonal mentén nem férne el). Mindig látszik, az utcanevek kikerülik.
      { id: 'detour-label', type: 'symbol', source: 'detourLabels',
        layout: {
          'text-field': ['get', 'label'], 'text-font': ['Noto Sans Medium'],
          'text-size': zw(11, 11.5, 15, 13.5, 18, 15.5), 'text-max-width': 11, 'text-line-height': 1.25,
          'text-allow-overlap': true,
        },
        paint: { 'text-color': ['get', 'color'], 'text-halo-color': COLORS.paper, 'text-halo-width': 2.6 } },

      { id: 'stops', type: 'circle', source: 'stops', minzoom: 13,
        filter: ['!', ['get', 'skip']],
        paint: {
          'circle-radius': zw(13, 2, 15, 3.2, 17, 5.5),
          'circle-color': COLORS.paper, 'circle-stroke-color': COLORS.ink, 'circle-stroke-width': 1.3,
        } },
      { id: 'stops-skip', type: 'circle', source: 'stops', filter: ['get', 'skip'],
        paint: {
          'circle-radius': zw(11, 3.5, 15, 5.5, 17, 8),
          'circle-color': COLORS.paper, 'circle-stroke-color': COLORS.closure, 'circle-stroke-width': 2.5,
        } },

      { id: 'preview', type: 'line', source: 'preview', layout: round,
        paint: { 'line-color': ['get', 'color'], 'line-opacity': 0.6, 'line-width': detourWidth, 'line-dasharray': [1, 1.6] } },
      { id: 'anchors', type: 'circle', source: 'anchors',
        paint: {
          'circle-radius': ['case', ['get', 'start'], 5, 3.5],
          'circle-color': ['case', ['get', 'start'], ['get', 'color'], COLORS.paper],
          'circle-stroke-color': ['get', 'color'], 'circle-stroke-width': 2,
        } },
      { id: 'hover', type: 'circle', source: 'hover',
        paint: { 'circle-radius': 7, 'circle-color': 'rgba(0,0,0,0)', 'circle-stroke-color': ['get', 'color'], 'circle-stroke-width': 1.5 } },
    ];
    return { sources, layers };
  }

  const map = BaseMap.create({ container: 'map', net: NET, graph, bounds: startBounds(), glyphs: Streets.GLYPHS, ...overlay() });
  window.terelesMap = map; // hibakereséshez a böngésző konzoljából

  /** Jobbra mutató nyílhegy (a vonal haladási irányába forgatja a térkép). */
  function addArrowImage(id, fill, outline) {
    const size = 44;
    const c = document.createElement('canvas');
    c.width = c.height = size;
    const ctx = c.getContext('2d');
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.beginPath();
    ctx.moveTo(14, 9); ctx.lineTo(29, 22); ctx.lineTo(14, 35);
    ctx.strokeStyle = outline; ctx.lineWidth = 13; ctx.stroke();
    ctx.strokeStyle = fill; ctx.lineWidth = 5.5; ctx.stroke();
    map.addImage(id, ctx.getImageData(0, 0, size, size), { pixelRatio: 2 });
  }
  addArrowImage('arrow-ink', COLORS.ink, COLORS.paper);
  DETOUR_COLORS.forEach((c, i) => addArrowImage(`arrow-${i}`, COLORS.paper, c));

  function setData(source, data) {
    const src = map.getSource(source);
    if (src) src.setData(data);
  }

  function metersPerPixel() {
    const lat = map.getCenter().lat;
    return (40075016.686 * Math.cos(lat * Math.PI / 180)) / (512 * Math.pow(2, map.getZoom()));
  }

  // ------------------------------------------------------------------ rajzolás (akadály és terelések)

  /** Az éppen rajzolt objektum: { segments, startNew, color }, vagy null. */
  function drawable() {
    if (tool === 'obstacle') return state.obstacle.kind === 'section' ? state.obstacle : null;
    return state.detours.find((d) => d.id === tool) || null;
  }
  const toolColor = () => (tool === 'obstacle' ? COLORS.closure : (detourById(tool) ? DETOUR_COLORS[detourById(tool).ci] : COLORS.pen));
  const detourById = (id) => state.detours.find((d) => d.id === id) || null;

  function makeAnchor(lngLat) {
    const node = prefs.snap ? graph.nearest(lngLat.lng, lngLat.lat, SNAP_PX * metersPerPixel()) : -1;
    return node >= 0 ? { node, ll: graph.ll(node) } : { node: -1, ll: [lngLat.lng, lngLat.lat] };
  }

  function makeLeg(from, to) {
    if (prefs.snap && from.node >= 0 && to.node >= 0) {
      const path = graph.route(from.node, to.node);
      if (path) return path.map((i) => graph.ll(i));
    }
    return [from.ll, to.ll];
  }

  function segLines(segments) {
    return segments
      .filter((s) => s.legs.length)
      .map((s) => s.legs.reduce((acc, leg) => acc.concat(acc.length ? leg.slice(1) : leg), []));
  }

  function addAnchor(obj, lngLat) {
    const anchor = makeAnchor(lngLat);
    const seg = obj.startNew ? null : obj.segments[obj.segments.length - 1];
    if (!seg) {
      obj.segments.push({ anchors: [anchor], legs: [] });
      obj.startNew = false;
    } else {
      const last = seg.anchors[seg.anchors.length - 1];
      if (anchor.node >= 0 && anchor.node === last.node) return;
      seg.legs.push(makeLeg(last, anchor));
      seg.anchors.push(anchor);
    }
    changed(obj === state.obstacle);
  }

  function undoAnchor(obj) {
    if (obj.startNew && obj.segments.length) {
      obj.startNew = false;
    } else {
      const seg = obj.segments[obj.segments.length - 1];
      if (!seg) return;
      if (seg.anchors.length > 1) { seg.anchors.pop(); seg.legs.pop(); } else obj.segments.pop();
      if (!obj.segments.length) obj.startNew = true;
    }
    changed(obj === state.obstacle);
  }

  function newPiece(obj) {
    if (!obj || obj.startNew) return;
    obj.startNew = true;
    clearPreview();
    toast('Új darab: kattints oda, ahol kezdődjön.');
  }

  function setTool(t) {
    tool = t;
    clearPreview();
    renderMapDrawing();
    renderPanel();
  }

  function onMapClick(e) {
    if (!tool) {
      // Rajzolás nélkül: a terelésre kattintva az lesz a kiválasztott.
      const box = [[e.point.x - 5, e.point.y - 5], [e.point.x + 5, e.point.y + 5]];
      const f = map.getLayer('detour') ? map.queryRenderedFeatures(box, { layers: ['detour'] })[0] : null;
      if (f) {
        const card = document.querySelector(`[data-detour="${f.properties.id}"]`);
        if (card) { card.scrollIntoView({ block: 'nearest', behavior: 'smooth' }); card.classList.add('flash'); setTimeout(() => card.classList.remove('flash'), 900); }
      } else {
        toast('Válaszd ki, mit rajzolsz: az akadályt vagy egy terelési útvonalat (Rajzolás gomb).');
      }
      return;
    }
    if (tool === 'obstacle' && state.obstacle.kind === 'point') {
      const a = makeAnchor(e.lngLat);
      state.obstacle.point = a.ll;
      changed(true);
      return;
    }
    const obj = drawable();
    if (obj) addAnchor(obj, e.lngLat);
  }

  // Előnézet: szaggatott vonal az utolsó ponttól a kurzorig (képkockánként legfeljebb egyszer számolva).
  let hoverReq = null, hoverPos = null, lastHoverNode = -2;
  function onHover(lngLat) {
    hoverPos = lngLat;
    if (hoverReq === null) hoverReq = requestAnimationFrame(updatePreview);
  }
  function updatePreview() {
    hoverReq = null;
    if (!hoverPos || !tool) { setData('hover', EMPTY); setData('preview', EMPTY); return; }
    const color = toolColor();
    const anchor = makeAnchor(hoverPos);
    setData('hover', anchor.node >= 0 ? fc([point(anchor.ll, { color })]) : EMPTY);
    const obj = drawable();
    const seg = obj && !obj.startNew ? obj.segments[obj.segments.length - 1] : null;
    if (!seg) { setData('preview', EMPTY); return; }
    if (anchor.node >= 0 && anchor.node === lastHoverNode) return;
    lastHoverNode = anchor.node;
    const last = seg.anchors[seg.anchors.length - 1];
    setData('preview', fc([line(makeLeg(last, anchor), { color })]));
  }
  function clearPreview() {
    lastHoverNode = -2;
    setData('preview', EMPTY);
    if (!hoverPos || !tool) setData('hover', EMPTY);
  }

  // ------------------------------------------------------------------ akadály és érintett vonalak

  /** Az akadály az Incident modul formájában, vagy null, ha még nincs bejelölve. */
  function obstacleInc() {
    const o = state.obstacle;
    if (o.kind === 'point') return o.point ? { kind: 'junction', point: o.point, radius: o.radius } : null;
    const lines = segLines(o.segments).filter((l) => lineLength(l) > 5);
    return lines.length ? { kind: 'section', lines, oneway: o.oneway, minRun: MIN_RUN } : null;
  }

  // Vonalankénti befoglaló téglalap (méterben) az előszűréshez.
  const routeBox = new Map(ROUTES.map((r) => {
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const d of r.directions) for (const p of d.shape) {
      const [x, y] = project(p[0], p[1]);
      x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y);
    }
    return [r, [x0, y0, x1, y1]];
  }));
  function candidates(inc, margin) {
    const [a0, b0, a1, b1] = Incident.prepare(inc).bbox;
    return ROUTES.filter((r) => {
      const [x0, y0, x1, y1] = routeBox.get(r);
      return x1 >= a0 - margin && x0 <= a1 + margin && y1 >= b0 - margin && y0 <= b1 + margin;
    });
  }

  /** Irányonként a változatok együttes aránya (a gyakori változatokból). */
  function dirTotals(route) {
    const t = new Map();
    for (const d of route.directions) t.set(d.dir, (t.get(d.dir) || 0) + d.share);
    return t;
  }

  function computeHits() {
    const inc = obstacleInc();
    const auto = inc ? Incident.affected(inc, candidates(inc, 60)) : [];
    hits = auto.map((h) => {
      const totals = dirTotals(h.route), dirs = new Map();
      for (const i of h.dirs) {
        const v = h.route.directions[i];
        const cur = dirs.get(v.dir) || { share: 0, variants: [] };
        cur.share += v.share;
        cur.variants.push(i);
        dirs.set(v.dir, cur);
      }
      for (const [d, v] of dirs) v.partial = v.share < totals.get(d) - 0.001 ? v.share : null;
      return { route: h.route, dirs, stops: h.stops, terminus: h.terminus, manual: false };
    });
    const have = new Set(hits.map((h) => h.route.id));
    for (const id of state.extra) {
      const r = BY_ID.get(id);
      if (!r || have.has(id)) continue;
      const dirs = new Map();
      r.directions.forEach((d, i) => {
        if (!dirs.has(d.dir)) dirs.set(d.dir, { share: 1, partial: null, variants: [] });
        dirs.get(d.dir).variants.push(i);
      });
      hits.push({ route: r, dirs, stops: [], terminus: [], manual: true });
    }
    hits.sort((a, b) => ROUTES.indexOf(a.route) - ROUTES.indexOf(b.route));
    const exclude = new Set(hits.map((h) => h.route));
    near = inc ? Incident.nearby(inc, candidates(inc, 750), exclude) : [];
  }

  /** Az akadály helye szavakban, az utcanevekből. */
  function describeObstacle() {
    const o = state.obstacle, inc = obstacleInc();
    if (!inc) return '';
    if (inc.kind === 'junction') {
      const ns = Streets.near(inc.point, inc.radius + 12).slice(0, 3);
      return ns.length ? `${ns.join(' × ')} (${inc.radius} m sugarú körben)` : `pont, ${inc.radius} m sugarú körben`;
    }
    const all = inc.lines.flat();
    const main = [];
    for (const l of inc.lines) for (const n of Streets.along(l)) if (!main.includes(n)) main.push(n);
    const ex = new Set(main);
    const cross = (ll) => Streets.near(ll, 40).find((n) => !ex.has(n));
    const a = cross(all[0]), b = cross(all[all.length - 1]);
    let s = main.length ? main.join(' – ') : 'névtelen út';
    if (a && b && a !== b) s += `, ${art(a)} ${a} és ${art(b)} ${b} között`;
    else if (a || b) s += `, ${art(a || b)} ${a || b} közelében`;
    const len = inc.lines.reduce((m, l) => m + lineLength(l), 0);
    return `${s} (${fmtDist(len)}${o.oneway ? ', csak egy irányban' : ''})`;
  }

  // ------------------------------------------------------------------ hozzárendelés

  const key = (route, dir) => `${route.id}:${dir}`;
  const OUTCOMES = [
    ['', 'Nincs még döntés'],
    ['short', 'Rövidített útvonalon'],
    ['cancel', 'Nem közlekedik'],
    ['none', 'Nem érinti, marad'],
  ];

  function dirLabel(route, dir) {
    return `${route.heads[dir] || route.termini[dir === 0 ? 1 : 0]} felé`;
  }

  /** A vonal irányainak döntése: { dir → érték }. */
  const choice = (route, dir) => state.assign[key(route, dir)] || '';

  function assignRoute(h, value) {
    for (const d of h.dirs.keys()) state.assign[key(h.route, d)] = value;
  }

  /** A terelés vonalai: [{ route, dirs: [irány] }] (csak az érintett irányok). */
  function detourRoutes(det) {
    const out = [];
    for (const h of hits) {
      const dirs = [...h.dirs.keys()].filter((d) => choice(h.route, d) === det.id);
      if (dirs.length) out.push({ route: h.route, dirs, all: dirs.length === h.dirs.size });
    }
    return out;
  }

  const routeList = (items) => items.map((x) => (x.all || x.dirs.length === 0 ? x.route.name : `${x.route.name} (${x.dirs.map((d) => dirLabel(x.route, d)).join(', ')})`)).join(', ');

  // ------------------------------------------------------------------ kimaradó megállók a terelés szerint
  //
  // A terelt útvonal: a vonal eredeti útja addig, ahol a terelés elhagyja (az akadály előtt
  // utoljára fut rajta), onnan a terelés, majd az eredeti út onnan, ahol a terelés visszatér
  // (az akadály után először fut rajta). Kimarad az a megálló, amelyik e két pont között van,
  // és a terelés sem halad el mellette ugyanabban az irányban.

  const ON_ROUTE = 25;     // a terelés ennyi méteren belül, párhuzamosan fut a vonal útján
  const END_SNAP = 40;     // a terelés eleje / vége ennyin belül csatlakozik a vonal útjához
  const STOP_SERVED = 30;  // a terelés ennyin belül, párhuzamosan halad el a megálló mellett
  const EDGE = 15;         // az elágazási pontnál lévő megálló még kiszolgálható
  const PAR = 0.7;         // párhuzamos: legfeljebb ~45°-os eltérés
  const CLOSED_STOP = 45;  // nyitott végű terelésnél: az akadály utáni ennyi méteren belüli megálló is kimarad
  const RCELL = 40;

  /** A változat mintapontjai a vonal mentén mért hosszal, rácsindexszel és a megállók helyével. */
  const variantCache = new WeakMap();
  function variantGeo(v) {
    let g = variantCache.get(v);
    if (g) return g;
    const pts = Incident.dirSamples(v);
    const ch = new Float64Array(pts.length);
    let m = 0;
    pts.forEach((p, i) => { ch[i] = m + p.len / 2; m += p.len; });
    const grid = new Map();
    pts.forEach((p, i) => {
      const k = Math.floor(p.x / RCELL) * 100000 + Math.floor(p.y / RCELL);
      let c = grid.get(k);
      if (!c) grid.set(k, c = []);
      c.push(i);
    });
    // A megállók sorrendben, mindig az előző után keresve (a végállomási hurkoknál se ugorjon vissza).
    const stopIdx = [];
    let from = 0;
    for (const s of v.stops) {
      const [x, y] = project(s.p[0], s.p[1]);
      let best = -1, bd = Infinity;
      for (let i = from; i < pts.length; i++) {
        const d = Math.hypot(pts[i].x - x, pts[i].y - y);
        if (d < bd) { bd = d; best = i; } else if (bd < 60 && d > bd + 250) break;
      }
      if (best < 0) best = Math.min(from, pts.length - 1);
      stopIdx.push(best);
      from = best;
    }
    g = { pts, ch, grid, stopIdx };
    variantCache.set(v, g);
    return g;
  }

  /** A legközelebbi mintapont a vonal útján tol méteren belül (irányfeltétellel), vagy -1. */
  function onRoute(g, x, y, tol, hx, hy, signed) {
    let best = -1, bd = tol;
    for (let gx = Math.floor((x - tol) / RCELL); gx <= Math.floor((x + tol) / RCELL); gx++) {
      for (let gy = Math.floor((y - tol) / RCELL); gy <= Math.floor((y + tol) / RCELL); gy++) {
        for (const i of g.grid.get(gx * 100000 + gy) || []) {
          const p = g.pts[i];
          const d = Math.hypot(p.x - x, p.y - y);
          if (d > bd) continue;
          if (hx != null) {
            const dot = p.hx * hx + p.hy * hy;
            if ((signed ? dot : Math.abs(dot)) < PAR) continue;
          }
          bd = d; best = i;
        }
      }
    }
    return best;
  }

  function detourGeo(det) {
    const lines = segLines(det.segments).filter((l) => lineLength(l) > 5);
    return {
      lines,
      samples: lines.flatMap((l) => Incident.samples(l)),
      ends: lines.flatMap((l) => [l[0], l[l.length - 1]]).map((p) => project(p[0], p[1])),
      segs: lines.length ? new Incident.Segments(lines) : null,
    };
  }

  /** Egy útvonalváltozat kimaradó megállói a terelés szerint, vagy null, ha a változatot nem érinti az akadály. */
  function skippedOnVariant(v, inc, det, dg) {
    const g = variantGeo(v);
    const { flags } = Incident.along(inc, v);
    let oLo = Infinity, oHi = -Infinity;
    flags.forEach((f, i) => { if (f) { oLo = Math.min(oLo, g.ch[i]); oHi = Math.max(oHi, g.ch[i]); } });
    if (oLo === Infinity) return null;
    const mid = (oLo + oHi) / 2;

    // Hol fut a terelés a vonal útján: elhagyás (az akadály előtt utoljára), visszatérés (utána először).
    let leave = -Infinity, back = Infinity, touches = false;
    const mark = (i) => {
      if (i < 0) return;
      touches = true;
      const c = g.ch[i];
      if (c < mid) leave = Math.max(leave, c); else back = Math.min(back, c);
    };
    for (const p of dg.samples) mark(onRoute(g, p.x, p.y, ON_ROUTE, p.hx, p.hy, !det.both));
    for (const [x, y] of dg.ends) mark(onRoute(g, x, y, END_SNAP));
    if (!touches) return { unknown: true, stops: [] };
    // Egyirányú terelés: a rajz eleje a vonal útján előbb legyen, mint a vége.
    if (!det.both && dg.ends.length >= 2) {
      const a = onRoute(g, ...dg.ends[0], END_SNAP), b = onRoute(g, ...dg.ends[dg.ends.length - 1], END_SNAP);
      if (a >= 0 && b >= 0 && g.ch[a] > g.ch[b]) return { reversed: true, stops: [] };
    }
    // Ha a terelés (még) nem indul a vonal útjáról, vagy nem tér vissza rá, azon az oldalon
    // csak az akadályig számolunk – különben a végállomásig minden megálló kimaradna.
    const openStart = leave === -Infinity, openEnd = back === Infinity;
    if (openStart) leave = oLo - CLOSED_STOP;
    if (openEnd) back = oHi + CLOSED_STOP;

    const stops = [];
    v.stops.forEach((s, k) => {
      const c = g.ch[g.stopIdx[k]];
      if (!(c > leave + EDGE && c < back - EDGE)) return;
      // A terelés is elhalad mellette, ugyanarra: ott meg tud állni.
      const [x, y] = project(s.p[0], s.p[1]);
      const n = dg.segs.nearest(x, y, STOP_SERVED);
      if (n) {
        const rp = g.pts[g.stopIdx[k]], dot = n.s.ux * rp.hx + n.s.uy * rp.hy;
        if ((det.both ? Math.abs(dot) : dot) >= PAR) return;
      }
      stops.push(s);
    });
    return { stops, openStart, openEnd };
  }

  /**
   * Irányonként (a terelésre rendelt irányoknál): { det, stops, pending (nincs még berajzolva),
   * unknown (a terelés nem éri el a vonal útját), openStart / openEnd (nem onnan indul / nem tér vissza),
   * manual (kézzel hozzáadott, az akadály nem érinti) }. Változásonként egyszer számolja.
   */
  let skipCache = null;
  function skipInfo() {
    if (skipCache) return skipCache;
    const out = new Map(), inc = obstacleInc();
    const geos = new Map();
    for (const h of hits) {
      for (const [dir, info] of h.dirs) {
        const det = detourById(choice(h.route, dir));
        if (!det) continue;
        if (!geos.has(det.id)) geos.set(det.id, detourGeo(det));
        const dg = geos.get(det.id);
        if (!dg.lines.length || !inc) { out.set(key(h.route, dir), { det, stops: [], pending: true }); continue; }
        const res = { det, stops: [], unknown: false, openStart: false, openEnd: false, manual: true };
        const seen = new Set();
        let known = false;
        for (const i of info.variants) {
          const r = skippedOnVariant(h.route.directions[i], inc, det, dg);
          if (!r) continue;
          res.manual = false;
          if (r.reversed) { res.reversed = true; continue; }
          if (r.unknown) continue;
          known = true;
          res.openStart = res.openStart || r.openStart;
          res.openEnd = res.openEnd || r.openEnd;
          for (const s of r.stops) if (!seen.has(s.name)) { seen.add(s.name); res.stops.push(s); }
        }
        res.unknown = !res.manual && !known && !res.reversed;
        if (known) res.reversed = false;
        out.set(key(h.route, dir), res);
      }
    }
    return (skipCache = out);
  }

  /** A kimaradó megállók szövege egy irányhoz. */
  function skipText(info) {
    if (!info) return '';
    if (info.pending) return 'a terelés még nincs berajzolva';
    if (info.manual) return 'nem számolható (az akadály nem érinti a vonalat)';
    if (info.reversed) return 'a terelés csak a rajz irányában érvényes, ez az irány ellentétes vele';
    if (info.unknown) return 'a terelés nem éri el a vonal útvonalát';
    const warn = [];
    if (info.openStart) warn.push('a terelés eleje nem csatlakozik a vonal útvonalához, ezen az oldalon csak az akadályig számolva');
    if (info.openEnd) warn.push('a terelés nem tér vissza a vonal útvonalára, csak az akadályig számolva');
    const list = info.stops.length ? info.stops.map((s) => s.name).join(', ') : 'nem marad ki megálló';
    return warn.length ? `${list} (${warn.join('; ')})` : list;
  }

  /** A terelés kimaradó megállói vonalanként: ['7: Astoria M, Uránia', '5 (Pasaréti tér felé): …']. */
  function detourSkipLines(det) {
    const info = skipInfo(), out = [];
    for (const x of detourRoutes(det)) {
      const texts = x.dirs.map((d) => skipText(info.get(key(x.route, d))));
      if (x.dirs.length > 1 && texts.every((t) => t === texts[0])) {
        out.push(`${x.route.name}${x.all ? '' : ` (${x.dirs.map((d) => dirLabel(x.route, d)).join(', ')})`}: ${texts[0]}`);
      } else {
        const label = x.dirs.length > 1 || !x.all;
        x.dirs.forEach((d, i) => out.push(`${x.route.name}${label ? ` (${dirLabel(x.route, d)})` : ''}: ${texts[i]}`));
      }
    }
    return out;
  }

  // ------------------------------------------------------------------ terelések

  function addDetour() {
    const used = new Set(state.detours.map((d) => d.ci));
    let ci = DETOUR_COLORS.findIndex((_, i) => !used.has(i));
    if (ci < 0) ci = state.detours.length % DETOUR_COLORS.length;
    const det = { id: uid(), name: `${state.detours.length + 1}. terelés`, ci, both: true, note: '', segments: [], startNew: true };
    state.detours.push(det);
    // Ha csak egy terelés van, a döntés nélküli vonalak ide kerülnek.
    if (state.detours.length === 1) {
      for (const h of hits) for (const d of h.dirs.keys()) if (!choice(h.route, d)) state.assign[key(h.route, d)] = det.id;
    }
    tool = det.id;
    changed(false);
    toast('Kattints a terelés elejére, majd sorban a fordulópontokra.');
    requestAnimationFrame(() => {
      const card = document.querySelector(`[data-detour="${det.id}"]`);
      if (card) card.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    });
  }

  async function removeDetour(det) {
    const hasDrawing = det.segments.some((s) => s.legs.length);
    if (hasDrawing && !(await ask(`Törlöd ezt: ${det.name}?`, 'Törlés'))) return;
    state.detours = state.detours.filter((d) => d !== det);
    for (const k of Object.keys(state.assign)) if (state.assign[k] === det.id) state.assign[k] = '';
    if (tool === det.id) tool = null;
    changed(false);
  }

  // ------------------------------------------------------------------ megjelenítés: térkép

  function renderMapObstacle() {
    const inc = obstacleInc();
    if (!inc) { setData('closure', EMPTY); return; }
    const s = Incident.shape(inc);
    setData('closure', fc(s.lines ? s.lines.map((l) => line(l, { oneway: !!inc.oneway }))
      : [{ type: 'Feature', properties: {}, geometry: { type: 'Polygon', coordinates: [s.polygon] } },
        point(inc.point, { oneway: false })]));
  }

  function renderMapRoutes() {
    const show = prefs.showRoutes;
    const feats = [], stops = new Map();
    if (show) {
      for (const h of hits) {
        for (const d of h.route.directions) {
          feats.push(line(d.shape, { id: h.route.id, name: h.route.name, color: h.route.color }));
          for (const s of d.stops) {
            const k = `${s.name}|${s.p.join()}`;
            if (!stops.has(k)) stops.set(k, { name: s.name, p: s.p, routes: new Set(), skip: false });
            stops.get(k).routes.add(h.route.name);
          }
        }
      }
    }
    // Pirossal: a terelt irányoknál a terelés szerint kimaradó megállók, a még döntés
    // nélküli irányoknál a lezárt helyen lévők.
    const info = skipInfo();
    const mark = (s, route, why) => {
      const k = `${s.name}|${s.p.join()}`;
      if (!stops.has(k)) stops.set(k, { name: s.name, p: s.p, routes: new Set(), skip: false });
      const st = stops.get(k);
      st.skip = true;
      st.why = st.why === 'kimarad' ? st.why : why;
      st.routes.add(route.name);
    };
    for (const h of hits) {
      let undecided = false;
      for (const dir of h.dirs.keys()) {
        const c = choice(h.route, dir), si = info.get(key(h.route, dir));
        if (si) for (const s of si.stops) mark(s, h.route, 'kimarad');
        else if (c === '') undecided = true;
      }
      if (undecided) for (const s of h.stops) mark(s, h.route, 'a lezárt helyen');
    }
    setData('routes', fc(feats));
    setData('stops', fc([...stops.values()].map((s) => point(s.p, { name: s.name, skip: s.skip, why: s.why || '', routes: [...s.routes].join(', ') }))));
    setData('near', fc(nearShown ? nearShown.directions.map((d) => line(d.shape, { name: nearShown.name })) : []));
    highlight(focusRoute);
  }

  /** A vonal felezőpontja (hossz szerint). */
  function midpoint(l) {
    let rest = lineLength(l) / 2;
    for (let i = 1; i < l.length; i++) {
      const d = lineLength([l[i - 1], l[i]]);
      if (d >= rest) {
        const t = d ? rest / d : 0;
        return [l[i - 1][0] + (l[i][0] - l[i - 1][0]) * t, l[i - 1][1] + (l[i][1] - l[i - 1][1]) * t];
      }
      rest -= d;
    }
    return l[l.length - 1];
  }

  function renderMapDetours() {
    const feats = [], labels = [];
    for (const det of state.detours) {
      const color = DETOUR_COLORS[det.ci];
      const label = detourRoutes(det).map((x) => x.route.name).join(' · ');
      const lines = segLines(det.segments);
      for (const l of lines) {
        feats.push(line(l, { id: det.id, name: det.name, color, ci: det.ci, both: det.both, active: det.id === tool }));
      }
      if (lines.length) {
        const longest = lines.reduce((a, b) => (lineLength(b) > lineLength(a) ? b : a));
        labels.push(point(midpoint(longest), { label: label || det.name, color }));
      }
    }
    setData('detours', fc(feats));
    setData('detourLabels', fc(labels));
  }

  function renderMapDrawing() {
    const obj = drawable();
    const color = toolColor();
    const pts = [];
    if (obj) for (const s of obj.segments) s.anchors.forEach((a, i) => pts.push(point(a.ll, { start: i === 0, color })));
    setData('anchors', fc(pts));
    $('map').classList.toggle('idle', !tool);
    const hint = $('mapHint');
    if (!tool) { hint.hidden = true; return; }
    hint.hidden = false;
    hint.style.setProperty('--c', color);
    const text = tool === 'obstacle'
      ? (state.obstacle.kind === 'point'
        ? 'Akadály: kattints a lezárt pontra (csomópontra)'
        : 'Akadály: kattints a lezárt szakasz elejére, majd sorban a végéig')
      : `${detourById(tool).name}: kattints sorban az útvonal pontjaira`;
    // A befejezés gombja a térképen is, hogy ne kelljen a panelen keresni.
    const done = el('button', 'btn hint-done', 'Rajzolás befejezése');
    done.type = 'button';
    done.title = 'Esc';
    done.addEventListener('click', () => setTool(null));
    hint.textContent = '';
    hint.append(el('span', 'hint-text', text), done);
  }

  function highlight(route) {
    if (!map.getLayer('routes-hl')) return;
    map.setFilter('routes-hl', ['==', ['get', 'id'], route ? route.id : '']);
    map.setPaintProperty('routes', 'line-opacity', route ? 0.2 : 0.55);
  }

  // Megállónév, vonalszám, terelés rámutatáskor.
  const popup = new maplibregl.Popup({ closeButton: false, closeOnClick: false, offset: 10, className: 'stop-popup' });
  map.on('mousemove', (e) => {
    onHover(e.lngLat);
    if (!map.getLayer('stops')) return;
    const box = [[e.point.x - 4, e.point.y - 4], [e.point.x + 4, e.point.y + 4]];
    const stop = map.queryRenderedFeatures(box, { layers: ['stops-skip', 'stops'] })[0];
    if (stop) {
      const p = stop.properties;
      popup.setLngLat(stop.geometry.coordinates).setText(`${p.name}${p.skip ? ` – ${p.why}` : ''} (${p.routes})`).addTo(map);
      return;
    }
    const det = map.queryRenderedFeatures(box, { layers: ['detour'] })[0];
    if (det) {
      const d = detourById(det.properties.id);
      const rs = d ? detourRoutes(d).map((x) => x.route.name).join(', ') : '';
      popup.setLngLat(e.lngLat).setText(`${det.properties.name}${rs ? `: ${rs}` : ''}`).addTo(map);
      return;
    }
    const lines = map.queryRenderedFeatures(box, { layers: ['routes', 'near'] });
    const seen = [...new Set(lines.map((f) => f.properties.name))];
    if (seen.length) popup.setLngLat(e.lngLat).setText(seen.join(', ')).addTo(map);
    else popup.remove();
  });
  map.getCanvas().addEventListener('mouseleave', () => {
    popup.remove();
    hoverPos = null;
    setData('hover', EMPTY);
    setData('preview', EMPTY);
    lastHoverNode = -2;
  });

  // ------------------------------------------------------------------ megjelenítés: panel

  function renderObstaclePanel() {
    const o = state.obstacle;
    for (const b of document.querySelectorAll('[data-kind]')) b.setAttribute('aria-checked', String(b.dataset.kind === o.kind));
    const drawing = tool === 'obstacle';
    const isSection = o.kind === 'section';
    $('obstacleDraw').textContent = drawing ? 'Rajzolás befejezése' : (isSection ? 'Rajzolás' : 'Kijelölés');
    $('obstacleDraw').classList.toggle('active', drawing);
    $('obstacleUndo').hidden = !isSection;
    $('obstacleNew').hidden = !isSection;
    $('onewayRow').hidden = !isSection;
    $('radiusRow').hidden = isSection;
    $('onewayToggle').checked = o.oneway;
    $('radius').value = o.radius;
    $('radiusOut').textContent = `${o.radius} m`;
    const has = !!obstacleInc();
    $('obstacleUndo').disabled = !o.segments.length;
    $('obstacleClear').disabled = !has && !o.segments.length;
    $('obstacleHint').textContent = isSection
      ? 'Kattints a lezárt szakasz elejére, majd sorban a végéig: a vonal követi az utcákat.'
      : 'Kattints a lezárt csomópontra; a kör sugarát a csúszkával állítod.';
    const desc = $('obstacleDesc');
    desc.hidden = !has;
    desc.textContent = has ? describeObstacle() : '';
  }

  function outcomeSelect(h, dir) {
    const sel = el('select', 'select');
    sel.setAttribute('aria-label', `${h.route.name}, ${dirLabel(h.route, dir)}: mi történik`);
    const add = (value, label) => { const o = el('option', null, label); o.value = value; sel.append(o); };
    add('', 'Nincs még döntés');
    for (const det of state.detours) add(det.id, `Terelve: ${det.name}`);
    for (const [v, l] of OUTCOMES.slice(1)) add(v, l);
    sel.value = choice(h.route, dir);
    if (sel.value !== choice(h.route, dir)) sel.value = '';
    sel.addEventListener('change', () => { state.assign[key(h.route, dir)] = sel.value; changed(false); });
    const det = detourById(sel.value);
    if (det) sel.style.setProperty('--c', DETOUR_COLORS[det.ci]);
    sel.classList.toggle('chosen', !!sel.value);
    return sel;
  }

  function renderAffected() {
    const list = $('affList');
    list.textContent = '';
    const inc = obstacleInc();
    const nTroli = hits.filter((h) => h.route.mode === 'troli').length;
    $('affectedHint').textContent = !inc && !hits.length
      ? 'Jelöld be az akadályt a térképen: a program a BKK menetrendi adataiból (GTFS) kiírja, mely nappali autóbusz- és trolibuszvonalak járnak arra.'
      : hits.length
        ? `${hits.length} vonal${nTroli ? ` (${nTroli} troli, ${hits.length - nTroli} busz)` : ''}. Irányonként válaszd ki, mi lesz velük.`
        : 'Nappali busz- vagy trolibuszvonal nem jár a bejelölt helyen.';

    for (const h of hits) {
      const li = el('li', 'aff');
      li.append(tile(h.route));
      const body = el('div', 'aff-body');
      body.append(el('p', 'line-termini', h.route.termini.join(' – ')));
      const facts = [];
      if (h.manual) facts.push('kézzel hozzáadva');
      if (h.stops.length) facts.push(`megálló a lezárt helyen: ${[...new Set(h.stops.map((s) => s.name))].join(', ')}`);
      if (h.terminus.length) facts.push(`a végállomás is: ${h.terminus.join(', ')}`);
      if (facts.length) body.append(el('p', 'line-facts', facts.join(' · ')));
      const skips = skipInfo();
      for (const [dir, info] of h.dirs) {
        const row = el('div', 'dir-row');
        const lab = el('span', 'dir-label', `→ ${dirLabel(h.route, dir)}`);
        if (info.partial != null) lab.append(el('span', 'partial', ` · részben, a menetek kb. ${Math.round(info.partial * 100)}%-a`));
        row.append(lab, outcomeSelect(h, dir));
        const si = skips.get(key(h.route, dir));
        if (si) row.append(el('span', `skip-line${si.unknown || si.reversed || si.openStart || si.openEnd ? ' warn' : ''}`, `Kimarad a terelés miatt: ${skipText(si)}`));
        body.append(row);
      }
      if (h.route.directions.some((d) => !h.dirs.has(d.dir)) && !h.manual) {
        const other = [...new Set(h.route.directions.map((d) => d.dir))].filter((d) => !h.dirs.has(d));
        body.append(el('p', 'line-facts', `Nem érintett: ${other.map((d) => dirLabel(h.route, d)).join(', ')}`));
      }
      li.append(body);
      if (h.manual) {
        const x = el('button', 'icon-btn', '×');
        x.type = 'button';
        x.title = 'Eltávolítás';
        x.addEventListener('click', () => { state.extra = state.extra.filter((id) => id !== h.route.id); changed(true); });
        li.append(x);
      }
      li.addEventListener('mouseenter', () => { focusRoute = h.route; highlight(h.route); });
      li.addEventListener('mouseleave', () => { focusRoute = null; highlight(null); });
      list.append(li);
    }

    const nb = $('nearBlock'), grid = $('nearGrid');
    nb.hidden = !near.length;
    grid.textContent = '';
    for (const r of near) {
      const t = tile(r, 'button');
      t.addEventListener('mouseenter', () => { nearShown = r; renderMapRoutes(); });
      t.addEventListener('mouseleave', () => { nearShown = null; renderMapRoutes(); });
      t.addEventListener('focus', () => { nearShown = r; renderMapRoutes(); });
      t.addEventListener('blur', () => { nearShown = null; renderMapRoutes(); });
      grid.append(t);
    }
  }
  let nearShown = null;

  function renderDetours() {
    const box = $('detourList');
    box.textContent = '';
    for (const det of state.detours) {
      const color = DETOUR_COLORS[det.ci];
      const card = el('div', 'detour-card');
      card.dataset.detour = det.id;
      card.style.setProperty('--c', color);
      card.classList.toggle('active', tool === det.id);

      const head = el('div', 'detour-head');
      const sw = el('span', 'detour-sw');
      sw.title = DETOUR_NAMES[det.ci];
      const name = el('input', 'detour-name');
      name.type = 'text';
      name.value = det.name;
      name.setAttribute('aria-label', 'A terelés neve');
      name.addEventListener('input', () => { det.name = name.value; scheduleSave(); renderMapDetours(); renderSummary(); });
      name.addEventListener('change', () => { renderAffected(); renderMapDrawing(); });
      const del = el('button', 'icon-btn', '×');
      del.type = 'button';
      del.title = 'A terelés törlése';
      del.addEventListener('click', () => removeDetour(det));
      head.append(sw, name, del);
      card.append(head);

      const tools = el('div', 'tools');
      const draw = el('button', `btn draw-toggle${tool === det.id ? ' active' : ''}`, tool === det.id ? 'Rajzolás befejezése' : 'Rajzolás');
      draw.title = tool === det.id ? 'Esc' : 'Az útvonal rajzolása, folytatása';
      draw.type = 'button';
      draw.addEventListener('click', () => setTool(tool === det.id ? null : det.id));
      const undo = el('button', 'btn', 'Vissza');
      undo.type = 'button';
      undo.disabled = !det.segments.length;
      undo.title = '⌘Z / Ctrl+Z vagy jobb klikk';
      undo.addEventListener('click', () => undoAnchor(det));
      const piece = el('button', 'btn', 'Új darab');
      piece.type = 'button';
      piece.title = 'N';
      piece.addEventListener('click', () => { if (tool !== det.id) setTool(det.id); newPiece(det); });
      const clear = el('button', 'btn', 'Törlés');
      clear.type = 'button';
      clear.disabled = !det.segments.length;
      clear.title = 'A rajz törlése';
      clear.addEventListener('click', () => { det.segments = []; det.startNew = true; changed(false); });
      tools.append(draw, undo, piece, clear);
      card.append(tools);

      const mode = el('div', 'mode small');
      mode.setAttribute('role', 'radiogroup');
      mode.setAttribute('aria-label', 'A terelés iránya');
      for (const [both, label] of [[true, 'Mindkét irányban'], [false, 'Csak a rajz irányában']]) {
        const b = el('button', null, label);
        b.type = 'button';
        b.setAttribute('role', 'radio');
        b.setAttribute('aria-checked', String(det.both === both));
        b.addEventListener('click', () => { det.both = both; changed(false); });
        mode.append(b);
      }
      card.append(mode);

      if (hits.length) {
        card.append(el('p', 'sub', 'Vonalak ezen a terelésen'));
        const chips = el('div', 'chips');
        for (const h of hits) {
          const dirs = [...h.dirs.keys()];
          const mine = dirs.filter((d) => choice(h.route, d) === det.id).length;
          const t = tile(h.route, 'button', mine === dirs.length ? 'passed' : mine ? 'partial' : '');
          t.setAttribute('aria-pressed', String(mine === dirs.length));
          t.title = mine === dirs.length ? 'Kattintásra leveszi erről a terelésről'
            : mine ? 'Csak az egyik iránya van itt; kattintásra mindkettő' : 'Kattintásra ide rendeli (minden érintett irányát)';
          t.addEventListener('click', () => { assignRoute(h, mine === dirs.length ? '' : det.id); changed(false); });
          t.addEventListener('mouseenter', () => { focusRoute = h.route; highlight(h.route); });
          t.addEventListener('mouseleave', () => { focusRoute = null; highlight(null); });
          chips.append(t);
        }
        card.append(chips);
      }

      const lines = segLines(det.segments);
      if (lines.length) {
        const streets = [];
        for (const l of lines) for (const n of Streets.along(l)) if (streets[streets.length - 1] !== n) streets.push(n);
        const len = lines.reduce((m, l) => m + lineLength(l), 0);
        const p = el('p', 'detour-path');
        p.append(el('b', null, 'Útvonal: '), document.createTextNode(streets.length ? streets.join(' – ') : '(névtelen utcák)'));
        card.append(p, el('p', 'line-facts', `Hossza: ${fmtDist(len)}${det.both ? '' : ' · egyirányú'}`));
        const skips = detourSkipLines(det);
        if (skips.length) {
          const box = el('div', 'detour-skips');
          box.append(el('b', null, 'Kimaradó megállók (a terelés szerint)'));
          const ul = el('ul');
          for (const s of skips) ul.append(el('li', /nem éri el|nem tér vissza|nem csatlakozik|ellentétes/.test(s) ? 'warn' : '', s));
          box.append(ul);
          card.append(box);
        }
      } else {
        card.append(el('p', 'line-facts', tool === det.id ? 'Kattints a térképen az útvonal pontjaira.' : 'Még nincs berajzolva.'));
      }

      const note = el('textarea', 'notes');
      note.rows = 2;
      note.placeholder = 'Megjegyzés (pl. ideiglenes megálló, forgalomirányítás)';
      note.value = det.note;
      note.setAttribute('aria-label', 'Megjegyzés a tereléshez');
      note.addEventListener('input', () => { det.note = note.value; scheduleSave(); renderSummary(); });
      card.append(note);
      box.append(card);
    }
  }

  // ------------------------------------------------------------------ összefoglaló

  function summaryText() {
    const inc = obstacleInc();
    const out = [];
    if (state.title.trim()) out.push(state.title.trim(), '');
    if (!inc) { out.push('Még nincs bejelölve akadály.'); return out.join('\n'); }
    out.push(`Akadály: ${describeObstacle()}${inc.kind === 'junction' ? ' – csomópont' : ' – lezárt szakasz'}.`);
    const troli = hits.filter((h) => h.route.mode === 'troli').map((h) => h.route.name);
    const busz = hits.filter((h) => h.route.mode === 'busz').map((h) => h.route.name);
    const parts = [];
    if (troli.length) parts.push(`troli ${troli.join(', ')}`);
    if (busz.length) parts.push(`busz ${busz.join(', ')}`);
    out.push(`Érintett viszonylatok (${hits.length}): ${parts.join('; ') || 'nincs'}.`);

    const groupBy = (value) => {
      const items = [];
      for (const h of hits) {
        const dirs = [...h.dirs.keys()].filter((d) => choice(h.route, d) === value);
        if (dirs.length) items.push({ route: h.route, dirs, all: dirs.length === h.dirs.size });
      }
      return items;
    };

    for (const det of state.detours) {
      const items = detourRoutes(det);
      const lines = segLines(det.segments);
      out.push('', `${det.name} (${DETOUR_NAMES[det.ci]}): ${items.length ? routeList(items) : 'nincs hozzárendelt vonal'}`);
      if (lines.length) {
        const streets = [];
        for (const l of lines) for (const n of Streets.along(l)) if (streets[streets.length - 1] !== n) streets.push(n);
        const len = lines.reduce((m, l) => m + lineLength(l), 0);
        out.push(`  Útvonal: ${streets.join(' – ') || '(névtelen utcák)'} (${fmtDist(len)}${det.both ? '' : ', csak a rajz irányában'})`);
        // A terelt útvonal szerint (nem az akadály helye szerint) kimaradó megállók.
        const skips = detourSkipLines(det);
        if (skips.length) out.push('  Kimaradó megállók:', ...skips.map((s) => `    ${s}`));
      } else {
        out.push('  Útvonal: még nincs berajzolva');
      }
      if (det.note.trim()) out.push(`  Megjegyzés: ${det.note.trim()}`);
    }

    const rest = [['short', 'Rövidített útvonalon'], ['cancel', 'Nem közlekedik'], ['none', 'Nem érinti, marad'], ['', 'Nincs még döntés']];
    const restLines = [];
    for (const [v, label] of rest) {
      const items = groupBy(v === '' ? '' : v).filter((x) => v !== '' || x.dirs.every((d) => !detourById(choice(x.route, d))));
      if (items.length) restLines.push(`${label}: ${routeList(items)}`);
    }
    if (restLines.length) out.push('', ...restLines);

    if (near.length) out.push('', `A közelben járó, nem érintett vonalak: ${near.map((r) => r.name).join(', ')}`);
    return out.join('\n');
  }

  function renderSummary() {
    $('summary').textContent = summaryText();
  }

  // ------------------------------------------------------------------ esetek mentése

  function serialize() {
    const segs = (segments) => segments.map((s) => ({ anchors: s.anchors.map((a) => a.ll), legs: s.legs }));
    return {
      v: 1,
      id: state.id,
      title: state.title,
      feed: DATA.feedVersion,
      obstacle: { kind: state.obstacle.kind, point: state.obstacle.point, radius: state.obstacle.radius, oneway: state.obstacle.oneway, segments: segs(state.obstacle.segments) },
      detours: state.detours.map((d) => ({ id: d.id, name: d.name, ci: d.ci, both: d.both, note: d.note, segments: segs(d.segments) })),
      assign: state.assign,
      extra: state.extra,
    };
  }

  function deserialize(o) {
    const c = blankCase();
    if (!o || typeof o !== 'object') return c;
    const segs = (list) => (Array.isArray(list) ? list : []).map((s) => ({
      anchors: (s.anchors || []).map((ll) => ({ node: graph.nearest(ll[0], ll[1], 1.5), ll })),
      legs: s.legs || [],
    }));
    c.id = o.id || null;
    c.title = o.title || '';
    const ob = o.obstacle || {};
    c.obstacle = {
      kind: ob.kind === 'point' ? 'point' : 'section',
      point: ob.point || null,
      radius: ob.radius || 35,
      oneway: !!ob.oneway,
      segments: segs(ob.segments),
    };
    // Betöltés után a Rajzolás az utolsó darabot folytatja (nem kezd újat).
    c.obstacle.startNew = !c.obstacle.segments.length;
    c.detours = (o.detours || []).map((d, i) => ({
      id: d.id || uid(), name: d.name || `${i + 1}. terelés`, ci: d.ci != null ? d.ci % DETOUR_COLORS.length : i % DETOUR_COLORS.length,
      both: d.both !== false, note: d.note || '', segments: segs(d.segments), startNew: !(d.segments || []).length,
    }));
    c.assign = o.assign || {};
    c.extra = (o.extra || []).filter((id) => BY_ID.has(id));
    return c;
  }

  let saveTimer = null;
  function scheduleSave() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => save(STORE_KEY, serialize()), 300);
  }

  const isEmpty = () => !obstacleInc() && !state.detours.length && !state.title.trim();

  function renderCases() {
    const cases = load(CASES_KEY, []);
    const list = $('caseList');
    list.textContent = '';
    if (!cases.length) { list.append(el('li', 'empty-cases', 'Még nincs mentett eset.')); return; }
    for (const c of cases) {
      const li = el('li', state.id === c.id ? 'current' : '');
      const b = el('button', 'link', c.title || 'Névtelen eset');
      b.type = 'button';
      b.addEventListener('click', async () => {
        if (state.id !== c.id && !isEmpty() && !(await ask(`Megnyitod ezt: ${c.title || 'Névtelen eset'}? ${DISCARD}`, 'Megnyitás'))) return;
        openCase(deserialize(c.data));
      });
      const when = el('span', 'case-date', new Date(c.saved).toLocaleDateString('hu-HU', { month: 'short', day: 'numeric' }));
      const x = el('button', 'icon-btn', '×');
      x.type = 'button';
      x.title = 'Törlés a mentett esetek közül';
      x.addEventListener('click', async () => {
        if (!(await ask(`Törlöd a mentett esetek közül: ${c.title || 'Névtelen eset'}?`, 'Törlés'))) return;
        save(CASES_KEY, load(CASES_KEY, []).filter((y) => y.id !== c.id));
        if (state.id === c.id) { state.id = null; scheduleSave(); }
        renderCases();
      });
      li.append(b, when, x);
      list.append(li);
    }
  }

  function saveCase() {
    if (isEmpty()) { toast('Nincs mit menteni: jelöld be az akadályt.'); return; }
    let named = '';
    if (!state.title.trim()) {
      // Név nélkül az akadály helyét kapja névnek; az eset neve mezőben átírható.
      state.title = describeObstacle().split(' (')[0] || 'Névtelen eset';
      $('caseTitle').value = state.title;
      named = state.title;
    }
    if (!state.id) state.id = uid();
    const cases = load(CASES_KEY, []).filter((c) => c.id !== state.id);
    cases.unshift({ id: state.id, title: state.title, saved: new Date().toISOString(), data: serialize() });
    save(CASES_KEY, cases);
    scheduleSave();
    renderCases();
    toast(named ? `Elmentve „${named}” néven. A nevet fent, az eset neve mezőben átírhatod (utána Mentés).`
      : 'Elmentve a mentett esetek közé.', named ? 5000 : undefined);
  }

  function openCase(c) {
    state = c;
    tool = obstacleInc() ? null : 'obstacle';
    $('caseTitle').value = state.title;
    changed(true);
    fitToCase();
  }

  function exportFile() {
    UI.saveFile(`${UI.slug(state.title, 'tereles')}.json`, JSON.stringify(serialize(), null, 1));
  }

  function importFile(file) {
    const reader = new FileReader();
    reader.onload = async () => {
      let o;
      try {
        o = JSON.parse(reader.result);
        if (!o || o.v !== 1) throw new Error('format');
      } catch (e) {
        toast('Ez nem terelési fájl (JSON).');
        return;
      }
      if (!isEmpty() && !(await ask(`Betöltöd a fájlt? ${DISCARD}`, 'Betöltés'))) return;
      try {
        openCase(deserialize(o));
        toast('Betöltve.');
      } catch (e) {
        toast('Ez nem terelési fájl (JSON).');
      }
    };
    reader.readAsText(file);
  }

  // ------------------------------------------------------------------ frissítés

  /** Változás után: újraszámolás (ha az akadály változott), rajz, panel, mentés. */
  function changed(obstacleChanged) {
    if (obstacleChanged) computeHits();
    skipCache = null;
    clearPreview();
    renderMapObstacle();
    renderMapRoutes();
    renderMapDetours();
    renderMapDrawing();
    renderPanel();
    scheduleSave();
  }

  function renderPanel() {
    renderObstaclePanel();
    renderAffected();
    renderDetours();
    renderSummary();
    renderMapDrawing();
  }

  function fitToCase() {
    const b = new maplibregl.LngLatBounds();
    const inc = obstacleInc();
    if (inc) {
      const ext = Incident.extent(inc);
      b.extend(ext.bounds[0]); b.extend(ext.bounds[1]);
    }
    for (const d of state.detours) for (const l of segLines(d.segments)) for (const p of l) b.extend(p);
    if (b.isEmpty()) return false;
    map.fitBounds(b, { padding: 80, maxZoom: 16.5 });
    return true;
  }

  // ------------------------------------------------------------------ események

  for (const b of document.querySelectorAll('[data-kind]')) {
    b.addEventListener('click', () => {
      if (state.obstacle.kind === b.dataset.kind) return;
      state.obstacle.kind = b.dataset.kind;
      tool = 'obstacle';
      changed(true);
    });
  }
  $('obstacleDraw').addEventListener('click', () => setTool(tool === 'obstacle' ? null : 'obstacle'));
  $('obstacleUndo').addEventListener('click', () => undoAnchor(state.obstacle));
  $('obstacleNew').addEventListener('click', () => { if (tool !== 'obstacle') setTool('obstacle'); newPiece(state.obstacle); });
  $('obstacleClear').addEventListener('click', () => {
    const o = state.obstacle;
    if (o.kind === 'point') o.point = null; else { o.segments = []; o.startNew = true; }
    tool = 'obstacle';
    changed(true);
  });
  $('onewayToggle').addEventListener('change', (e) => { state.obstacle.oneway = e.target.checked; changed(true); });
  let radiusTimer = null;
  $('radius').addEventListener('input', (e) => {
    state.obstacle.radius = Number(e.target.value);
    $('radiusOut').textContent = `${state.obstacle.radius} m`;
    renderMapObstacle();
    clearTimeout(radiusTimer);
    radiusTimer = setTimeout(() => changed(true), 120);
  });

  $('caseTitle').addEventListener('input', (e) => { state.title = e.target.value; scheduleSave(); renderSummary(); });

  const dl = $('routeNames');
  for (const r of ROUTES) {
    const o = document.createElement('option');
    o.value = r.name;
    o.label = `${r.mode === 'troli' ? 'troli' : 'busz'}: ${r.termini.join(' – ')}`;
    dl.append(o);
  }
  function addManual() {
    const inp = $('addRoute');
    const names = inp.value.toUpperCase().match(/\d+[A-Z]?/g) || [];
    const bad = [];
    for (const n of names) {
      const r = BY_NAME.get(n);
      if (!r) { bad.push(n); continue; }
      if (!state.extra.includes(r.id) && !hits.some((h) => h.route === r)) state.extra.push(r.id);
    }
    inp.value = '';
    if (bad.length) toast(`Nincs ilyen nappali busz- vagy trolibuszvonal: ${bad.join(', ')}`);
    changed(true);
  }
  $('addRouteBtn').addEventListener('click', addManual);
  $('addRoute').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); addManual(); } });
  $('routesToggle').checked = prefs.showRoutes;
  $('routesToggle').addEventListener('change', (e) => { prefs.showRoutes = e.target.checked; save(PREFS_KEY, prefs); renderMapRoutes(); });

  $('addDetour').addEventListener('click', addDetour);
  $('copyBtn').addEventListener('click', async () => {
    try { await navigator.clipboard.writeText(summaryText()); toast('Az összefoglaló a vágólapon.'); } catch (e) {
      const r = document.createRange();
      r.selectNodeContents($('summary'));
      const s = getSelection(); s.removeAllRanges(); s.addRange(r);
      toast('Kijelöltem: ⌘C / Ctrl+C a másoláshoz.');
    }
  });
  $('exportBtn').addEventListener('click', exportFile);
  $('importBtn').addEventListener('click', () => $('importFile').click());
  $('importFile').addEventListener('change', (e) => { if (e.target.files[0]) importFile(e.target.files[0]); e.target.value = ''; });
  $('saveCase').addEventListener('click', saveCase);
  $('newCase').addEventListener('click', async () => {
    if (!isEmpty() && !(await ask(`Új esetet kezdesz? ${DISCARD}`, 'Új eset'))) return;
    state = blankCase();
    tool = 'obstacle';
    $('caseTitle').value = '';
    changed(true);
    renderCases();
  });
  $('fitBtn').addEventListener('click', () => { if (!fitToCase()) map.fitBounds(startBounds(), { padding: 30 }); });

  map.on('click', onMapClick);
  map.on('contextmenu', (e) => {
    e.preventDefault();
    const obj = drawable();
    if (obj) undoAnchor(obj);
  });

  document.addEventListener('keydown', (e) => {
    if (UI.isAsking()) return; // a párbeszédablak a saját billentyűit kezeli (Esc: Mégse)
    const t = e.target;
    if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable)) return;
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'z') {
      const obj = drawable();
      if (obj) { e.preventDefault(); undoAnchor(obj); }
    } else if (e.key === 'Escape') {
      if (tool) setTool(null);
    } else if (e.key === 'n' || e.key === 'N') {
      const obj = drawable();
      if (obj) newPiece(obj);
    }
  });

  // ------------------------------------------------------------------ indulás

  const fmtDate = (s) => (s && s.length === 8 ? `${s.slice(0, 4)}.${s.slice(4, 6)}.${s.slice(6)}.` : s);
  $('feedText').textContent = `${ROUTES.length} nappali busz- és trolibuszvonal · BKK GTFS, ${fmtDate(DATA.feedStart)}–${fmtDate(DATA.feedEnd)}`;
  $('feedInfo').textContent = `Menetrendi adatok: BKK Zrt. (GTFS ${DATA.feedVersion}) · utcanevek: OSM ${String(window.STREET_NAMES.osmTimestamp).slice(0, 10)}`;

  state = deserialize(load(STORE_KEY, null));
  tool = obstacleInc() ? null : 'obstacle';
  $('caseTitle').value = state.title;
  computeHits();
  renderPanel();
  renderCases();
  map.on('load', () => {
    changed(false);
    // Rejtett fülön induló oldalnál a kezdeti illesztés elmaradhat: betöltéskor újra.
    if (!fitToCase()) map.fitBounds(startBounds(), { padding: 30, duration: 0 });
  });
})();
