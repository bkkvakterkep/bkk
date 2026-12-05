/* Troli- és buszvaktérkép – felület, térkép, rajzolás. */
(function () {
  'use strict';

  // Járművenként eltérő beállítások; az oldal a <body data-vehicle="…"> attribútummal választ.
  const VEHICLES = {
    // Az utcahálózat mindkét oldalon a buszos (data/bus-network.js): a teljes várost lefedi,
    // így a trolis térképen is ki lehet zoomolni üres részek nélkül.
    troli: { data: 'TROLLEY_ROUTES', noun: 'troli', store: 'trolivakterkep.v1', route: '#e41f18', pen: '#1d4ed8' },
    busz: {
      data: 'BUS_ROUTES', noun: 'busz', store: 'buszvakterkep.v1', route: '#009ee3', pen: '#dc2626',
      // Vonalcsoportok a számozás szerint; a 9xx-esek az éjszakai járatok.
      groups: [
        { label: '1–99', test: (n) => n < 100 },
        { label: '100–199', test: (n) => n >= 100 && n < 200 },
        { label: '200–299', test: (n) => n >= 200 && n < 900 },
        { label: 'Éjszakai', test: (n) => n >= 900, night: true },
      ],
    },
  };
  const VEHICLE = VEHICLES[document.body.dataset.vehicle] || VEHICLES.troli;

  const NET = window.STREET_NETWORK;
  const DATA = window[VEHICLE.data];
  const ROUTES = DATA.routes;

  const COLORS = {
    ...BaseMap.COLORS,
    pen: VEHICLE.pen,
    ok: '#15803d',
    wrong: '#7c3aed',
    reverse: '#f08c00',
    route: VEHICLE.route,
  };

  const SNAP_PX = 26;
  const EMPTY = { type: 'FeatureCollection', features: [] };
  const NAMES_ZOOM = 12.5;    // ennél közelebbről látszanak az első utcanevek

  // ------------------------------------------------------------------ állapot

  const state = {
    route: null,
    mode: 'both',      // 'both': mindkét irány, 'one': elég az egyik
    snap: true,
    segments: [],      // [{ anchors: [{ node, ll }], legs: [[ll, ...], ...] }]
    startNew: true,    // a következő kattintás új szakaszt kezd
    result: null,
    revealed: false,
    showTermini: false,
    showNames: false,  // a végállomások neve alapból rejtve
    showStops: false,
    showStreets: false, // utcanevek a térképen (kapcsoló, alapból ki)
    group: 0,          // a vonallistában mutatott csoport (buszoknál)
    query: '',         // keresés a vonallistában
  };

  const STORE_KEY = VEHICLE.store;
  let progress = {};
  try { progress = JSON.parse(localStorage.getItem(STORE_KEY)) || {}; } catch (e) { progress = {}; }
  function saveProgress() {
    try { localStorage.setItem(STORE_KEY, JSON.stringify(progress)); } catch (e) { /* privát mód */ }
  }

  // ------------------------------------------------------------------ segédek

  /** "75" → "75-ös", "80" → "80-as"; betűs jelzés toldalék nélkül: "251E" → "251E" */
  function withSuffix(num) {
    if (/[A-Z]/i.test(num)) return num;
    const n = parseInt(num, 10);
    const byLast = { 1: 'es', 2: 'es', 3: 'as', 4: 'es', 5: 'ös', 6: 'os', 7: 'es', 8: 'as', 9: 'es' };
    const byTens = { 0: 'as', 1: 'es', 2: 'as', 3: 'as', 4: 'es', 5: 'es', 6: 'as', 7: 'es', 8: 'as', 9: 'es' };
    return `${num}-${n % 10 ? byLast[n % 10] : byTens[Math.floor(n / 10) % 10]}`;
  }

  /** Névelővel: "a 75-ös", "az 5-ös", "az 50-es" (az "egy" és az "öt" magánhangzóval kezdődik). */
  function withArticle(num) {
    const n = parseInt(num, 10);
    const vowel = String(n)[0] === '5' || n === 1 || (n >= 1000 && n < 2000);
    return `${vowel ? 'az' : 'a'} ${withSuffix(num)}`;
  }

  const $ = (id) => document.getElementById(id);
  const pct = (x) => `${Math.round(x * 100)}%`;
  const line = (coords, props = {}) => ({ type: 'Feature', properties: props, geometry: { type: 'LineString', coordinates: coords } });
  const point = (coords, props = {}) => ({ type: 'Feature', properties: props, geometry: { type: 'Point', coordinates: coords } });
  const fc = (features) => ({ type: 'FeatureCollection', features });

  let toastTimer = null;
  function toast(msg) {
    const el = $('toast');
    el.textContent = msg;
    el.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { el.hidden = true; }, 2600);
  }

  // ------------------------------------------------------------------ térkép

  const graph = new StreetGraph(NET);

  function networkBounds() {
    let w = 180, s = 90, e = -180, n = -90;
    for (const r of ROUTES) for (const d of r.directions) for (const [x, y] of d.shape) {
      w = Math.min(w, x); e = Math.max(e, x); s = Math.min(s, y); n = Math.max(n, y);
    }
    return [[w, s], [e, n]];
  }

  const zoomWidth = BaseMap.zoomWidth;

  // Utcanevek csak ott, ahol az oldalon van kapcsoló és a közös modul (js/streetnames.js) is be van töltve.
  const NAMES = window.StreetNames && $('namesToggle') ? window.StreetNames : null;

  /** A rajz és a megoldás forrásai és rétegei (az alaptérkép fölött). */
  function overlay() {
    const sources = {
      solution: { type: 'geojson', data: EMPTY },
      oneway: { type: 'geojson', data: EMPTY },
      graded: { type: 'geojson', data: EMPTY },
      user: { type: 'geojson', data: EMPTY },
      anchors: { type: 'geojson', data: EMPTY },
      preview: { type: 'geojson', data: EMPTY },
      hover: { type: 'geojson', data: EMPTY },
      termini: { type: 'geojson', data: EMPTY },
      stops: { type: 'geojson', data: EMPTY },
      ...(NAMES ? { names: { type: 'geojson', data: EMPTY, tolerance: 0.4 } } : {}),
    };
    const round = { 'line-cap': 'round', 'line-join': 'round' };
    const penWidth = zoomWidth(11, 2.4, 14, 3.6, 16, 5, 18.5, 8);
    const haloWidth = zoomWidth(11, 4.4, 14, 6.6, 16, 9, 18.5, 14);
    const arrowLayout = {
      'symbol-placement': 'line',
      'icon-rotation-alignment': 'map',
      'icon-allow-overlap': true,
      'icon-ignore-placement': true,
      'icon-size': zoomWidth(11, 0.8, 14, 1, 18.5, 1.4),
    };

    const layers = [
      { id: 'solution', type: 'line', source: 'solution', layout: round,
        paint: { 'line-color': COLORS.route, 'line-opacity': 0.28, 'line-width': zoomWidth(11, 7, 14, 12, 16, 20, 18.5, 40) } },
      // Utcanevek (ha be vannak kapcsolva): a rajz és az értékelés vonalai alatt, hogy ne szakítsák meg őket.
      ...(NAMES ? NAMES.layers({ color: '#262626', halo: COLORS.paper, visible: false }) : []),
      // Ahol a két irány más utcán jár: tömör vonal, rajta nyilak a haladási irányba.
      { id: 'oneway', type: 'line', source: 'oneway', layout: round,
        paint: { 'line-color': COLORS.route, 'line-width': penWidth } },
      { id: 'graded-halo', type: 'line', source: 'graded', layout: round,
        paint: { 'line-color': COLORS.paper, 'line-width': haloWidth } },
      { id: 'graded-miss', type: 'line', source: 'graded', filter: ['==', ['get', 's'], 'miss'], layout: round,
        paint: { 'line-color': COLORS.route, 'line-width': penWidth } },
      { id: 'graded-wrong', type: 'line', source: 'graded', filter: ['==', ['get', 's'], 'wrong'], layout: round,
        paint: { 'line-color': COLORS.wrong, 'line-width': penWidth } },
      { id: 'graded-reverse', type: 'line', source: 'graded', filter: ['==', ['get', 's'], 'reverse'], layout: round,
        paint: { 'line-color': COLORS.reverse, 'line-width': penWidth } },
      { id: 'graded-ok', type: 'line', source: 'graded', filter: ['==', ['get', 's'], 'ok'], layout: round,
        paint: { 'line-color': COLORS.ok, 'line-width': penWidth } },

      { id: 'user-halo', type: 'line', source: 'user', layout: round, paint: { 'line-color': COLORS.paper, 'line-width': haloWidth } },
      { id: 'user', type: 'line', source: 'user', layout: round, paint: { 'line-color': COLORS.pen, 'line-width': penWidth } },
      { id: 'user-arrows', type: 'symbol', source: 'user',
        layout: { ...arrowLayout, 'icon-image': 'arrow-pen', 'symbol-spacing': 110 } },
      { id: 'oneway-arrows', type: 'symbol', source: 'oneway',
        layout: { ...arrowLayout, 'icon-image': 'arrow-route', 'symbol-spacing': 70 } },
      { id: 'preview', type: 'line', source: 'preview', layout: round,
        paint: { 'line-color': COLORS.pen, 'line-opacity': 0.55, 'line-width': penWidth, 'line-dasharray': [1, 1.6] } },
      { id: 'anchors', type: 'circle', source: 'anchors',
        paint: {
          'circle-radius': ['case', ['get', 'start'], 5, 3.5],
          'circle-color': ['case', ['get', 'start'], COLORS.pen, COLORS.paper],
          'circle-stroke-color': COLORS.pen, 'circle-stroke-width': 2,
        } },
      { id: 'hover', type: 'circle', source: 'hover',
        paint: { 'circle-radius': 7, 'circle-color': 'rgba(0,0,0,0)', 'circle-stroke-color': COLORS.pen, 'circle-stroke-width': 1.5 } },

      { id: 'stops', type: 'circle', source: 'stops',
        paint: {
          'circle-radius': zoomWidth(11, 2.2, 14, 3.5, 17, 6),
          'circle-color': COLORS.paper, 'circle-stroke-color': COLORS.ink, 'circle-stroke-width': 1.5,
        } },
      { id: 'termini', type: 'circle', source: 'termini',
        paint: {
          'circle-radius': 8,
          'circle-color': ['case', ['==', ['get', 'kind'], 'start'], COLORS.route, COLORS.paper],
          'circle-stroke-color': ['case', ['==', ['get', 'kind'], 'start'], COLORS.paper, COLORS.route],
          'circle-stroke-width': 3,
        } },
    ];
    return { sources, layers };
  }

  const bounds = networkBounds();
  const map = BaseMap.create({ container: 'map', net: NET, graph, bounds, glyphs: NAMES && NAMES.GLYPHS, ...overlay() });
  window.trolleyMap = map; // hibakereséshez a böngésző konzoljából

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

  function setData(source, data) {
    const src = map.getSource(source);
    if (src) src.setData(data);
  }

  function metersPerPixel() {
    const lat = map.getCenter().lat;
    return (40075016.686 * Math.cos(lat * Math.PI / 180)) / (512 * Math.pow(2, map.getZoom()));
  }

  // ------------------------------------------------------------------ rajzolás

  function makeAnchor(lngLat) {
    const node = state.snap ? graph.nearest(lngLat.lng, lngLat.lat, SNAP_PX * metersPerPixel()) : -1;
    return node >= 0 ? { node, ll: graph.ll(node) } : { node: -1, ll: [lngLat.lng, lngLat.lat] };
  }

  function makeLeg(from, to) {
    if (state.snap && from.node >= 0 && to.node >= 0) {
      const path = graph.route(from.node, to.node);
      if (path) return path.map((i) => graph.ll(i));
    }
    return [from.ll, to.ll];
  }

  function currentSegment() {
    return state.startNew ? null : state.segments[state.segments.length - 1] || null;
  }

  function userLines() {
    return state.segments
      .filter((s) => s.legs.length)
      .map((s) => s.legs.reduce((acc, leg) => acc.concat(acc.length ? leg.slice(1) : leg), []));
  }

  function drawnLength() {
    let m = 0;
    for (const l of userLines()) {
      for (let i = 1; i < l.length; i++) {
        const [x1, y1] = projectMeters(l[i - 1][0], l[i - 1][1]);
        const [x2, y2] = projectMeters(l[i][0], l[i][1]);
        m += Math.hypot(x2 - x1, y2 - y1);
      }
    }
    return m;
  }

  function addPoint(lngLat) {
    if (!state.route) { toast('Előbb válassz egy vonalat a bal oldali listából.'); return; }
    if (state.result || state.revealed) clearResult();
    const anchor = makeAnchor(lngLat);
    let seg = currentSegment();
    if (!seg) {
      state.segments.push({ anchors: [anchor], legs: [] });
      state.startNew = false;
    } else {
      const last = seg.anchors[seg.anchors.length - 1];
      if (anchor.node >= 0 && anchor.node === last.node) return;
      seg.legs.push(makeLeg(last, anchor));
      seg.anchors.push(anchor);
    }
    clearPreview();
    renderDrawing();
    renderPanel();
  }

  function undo() {
    if (!state.route) return;
    if (state.result || state.revealed) clearResult();
    if (state.startNew && state.segments.length) {
      state.startNew = false;          // az "új szakasz" szándék visszavonása
    } else {
      const seg = state.segments[state.segments.length - 1];
      if (!seg) return;
      if (seg.anchors.length > 1) { seg.anchors.pop(); seg.legs.pop(); }
      else state.segments.pop();
      if (!state.segments.length) state.startNew = true;
    }
    clearPreview();
    renderDrawing();
    renderPanel();
  }

  function startNewSegment() {
    if (!state.route || state.startNew) return;
    state.startNew = true;
    clearPreview();
    renderPanel();
    toast('Új szakasz: kattints oda, ahol kezdődjön.');
  }

  function clearDrawing() {
    state.segments = [];
    state.startNew = true;
    clearResult();
    clearPreview();
    renderDrawing();
    renderPanel();
  }

  function renderDrawing() {
    setData('user', fc(userLines().map((l) => line(l))));
    const pts = [];
    for (const s of state.segments) s.anchors.forEach((a, i) => pts.push(point(a.ll, { start: i === 0 })));
    setData('anchors', fc(pts));
  }

  // Előnézet: szaggatott vonal az utolsó ponttól a kurzorig (képkockánként legfeljebb egyszer számolva).
  let hoverReq = null, hoverPos = null, lastHoverNode = -2;
  function onHover(lngLat) {
    hoverPos = lngLat;
    if (hoverReq === null) hoverReq = requestAnimationFrame(updatePreview);
  }
  function updatePreview() {
    hoverReq = null;
    if (!hoverPos || !state.route) return;
    const anchor = makeAnchor(hoverPos);
    setData('hover', anchor.node >= 0 ? fc([point(anchor.ll)]) : EMPTY);
    const seg = currentSegment();
    if (!seg || state.result || state.revealed) { setData('preview', EMPTY); return; }
    if (anchor.node >= 0 && anchor.node === lastHoverNode) return;
    lastHoverNode = anchor.node;
    const last = seg.anchors[seg.anchors.length - 1];
    setData('preview', fc([line(makeLeg(last, anchor))]));
  }
  function clearPreview() {
    lastHoverNode = -2;
    setData('preview', EMPTY);
    if (!hoverPos) setData('hover', EMPTY);
  }

  // ------------------------------------------------------------------ ellenőrzés

  function check() {
    if (!state.route) return;
    if (drawnLength() < 100) { toast('Előbb rajzold be az útvonalat: kattints a térképre.'); return; }
    const res = Grader.grade(userLines(), state.route.directions.map((d) => d.shape), state.mode);
    state.result = res;
    state.revealed = false;
    state.showStops = true;

    const p = progress[state.route.id] || { best: 0, attempts: 0 };
    p.attempts += 1;
    p.best = Math.max(p.best, res.score);
    progress[state.route.id] = p;
    saveProgress();

    clearPreview();
    renderSolution();
    renderPanel();
    renderRouteGrid();
    showWhole([...userLines(), ...state.route.directions.map((d) => d.shape)]);
    $('result').scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  }

  function reveal() {
    if (!state.route) return;
    if (state.revealed || state.result) { clearResult(); renderPanel(); return; }
    state.revealed = true;
    state.showStops = true;
    clearPreview();
    renderSolution();
    renderPanel();
    showWhole([...userLines(), ...state.route.directions.map((d) => d.shape)]);
  }

  /** Ha a vonalak nem férnek el a nézetben, kijjebb visszük a térképet (közelebb sosem). */
  function showWhole(lines) {
    const b = new maplibregl.LngLatBounds();
    for (const l of lines) for (const p of l) b.extend(p);
    if (b.isEmpty()) return;
    const view = map.getBounds();
    if (view.contains(b.getSouthWest()) && view.contains(b.getNorthEast())) return;
    map.fitBounds(b, { padding: 40, maxZoom: map.getZoom() });
  }

  function clearResult() {
    state.result = null;
    state.revealed = false;
    state.showStops = false;
    renderSolution();
  }

  function renderSolution() {
    const r = state.route;
    const showing = r && (state.result || state.revealed);
    setData('solution', showing ? fc(r.directions.map((d) => line(d.shape))) : EMPTY);
    const oneway = showing ? oneWaySections(r) : [];
    setData('oneway', fc(oneway.map((c) => line(c))));
    $('onewayNote').hidden = !oneway.length;

    const res = state.result;
    if (res) {
      setData('graded', fc([
        ...res.missed.map((c) => line(c, { s: 'miss' })),
        ...res.wrong.map((c) => line(c, { s: 'wrong' })),
        ...res.reverse.map((c) => line(c, { s: 'reverse' })),
        ...res.ok.map((c) => line(c, { s: 'ok' })),
      ]));
    } else {
      setData('graded', EMPTY);
    }
    const userVisibility = res ? 'none' : 'visible';
    for (const id of ['user', 'user-halo', 'user-arrows', 'anchors']) if (map.getLayer(id)) map.setLayoutProperty(id, 'visibility', userVisibility);

    renderStops();
    renderTermini();
  }

  const onewayCache = new Map();
  function oneWaySections(r) {
    if (!onewayCache.has(r.id)) onewayCache.set(r.id, Grader.oneWaySections(r.directions.map((d) => d.shape)));
    return onewayCache.get(r.id);
  }

  function routeStops(r) {
    const seen = new Map();
    for (const d of r.directions) {
      for (const s of d.stops) {
        const key = `${s.name}|${s.p[0].toFixed(3)}|${s.p[1].toFixed(3)}`;
        if (!seen.has(key)) seen.set(key, point(s.p, { name: s.name }));
      }
    }
    return [...seen.values()];
  }

  function renderStops() {
    const r = state.route;
    setData('stops', r && state.showStops && (state.result || state.revealed) ? fc(routeStops(r)) : EMPTY);
  }

  function terminiPoints(r) {
    const d = r.directions[0], first = d.stops[0], last = d.stops[d.stops.length - 1];
    return [point(first.p, { kind: 'start', name: first.name }), point(last.p, { kind: 'end', name: last.name })];
  }

  // A végállomások neve a jelölők mellett. A térképstílusban nincs betűkészlet,
  // ezért HTML-címkék; a kattintást átengedik, hogy alattuk is lehessen rajzolni.
  const terminusLabels = [];
  function renderTermini() {
    const r = state.route;
    const pts = r && state.showTermini ? terminiPoints(r) : [];
    setData('termini', fc(pts));
    for (const m of terminusLabels.splice(0)) m.remove();
    const box = map.getContainer(), width = box.clientWidth;
    const named = new Set();
    for (const f of pts) {
      if (named.has(f.properties.name)) continue; // körjárat: a két végállomás ugyanaz
      named.add(f.properties.name);
      const el = document.createElement('div');
      el.className = 'terminus-label';
      el.textContent = f.properties.name;
      el.style.maxWidth = `${width - 24}px`; // keskeny térképen a hosszú név tördelődik
      // A címke a jelölő jobb oldalára kerül, ha ott nem fér el, a balra, ha ott sem, alá.
      box.appendChild(el);
      const w = el.offsetWidth;
      el.remove();
      const x = map.project(f.geometry.coordinates).x;
      const [anchor, offset] = x + 13 + w <= width ? ['left', [13, 0]]
        : x - 13 - w >= 0 ? ['right', [-13, 0]] : ['top', [0, 13]];
      terminusLabels.push(new maplibregl.Marker({ element: el, anchor, offset })
        .setLngLat(f.geometry.coordinates).addTo(map));
    }
  }

  // Megállónév csak a megoldás után, egérrel rámutatva jelenik meg.
  const stopPopup = new maplibregl.Popup({ closeButton: false, closeOnClick: false, offset: 10, className: 'stop-popup' });
  map.on('mousemove', 'stops', (e) => {
    const f = e.features[0];
    stopPopup.setLngLat(f.geometry.coordinates).setText(f.properties.name).addTo(map);
  });
  map.on('mouseleave', 'stops', () => stopPopup.remove());

  // ------------------------------------------------------------------ utcanevek

  // Az utcanév-adatok (kb. 2 MB) csak a kapcsoló első bekapcsolásakor töltődnek le.
  let namesFilled = false;
  function renderStreetNames() {
    if (!NAMES) return;
    const on = state.showStreets && !!window.STREET_NAMES && !!window.GLYPH_PBF;
    const src = map.getSource('names');
    if (on && !namesFilled && src) { src.setData(NAMES.geojson()); namesFilled = true; }
    NAMES.setVisible(map, on && namesFilled);
  }

  function toggleStreetNames(on) {
    const box = $('namesToggle');
    state.showStreets = on;
    if (on && map.getZoom() < NAMES_ZOOM) toast('Az utcanevek közelebbről látszanak: nagyíts rá a térképre.');
    if (!on || (window.STREET_NAMES && window.GLYPH_PBF)) { renderStreetNames(); return; }
    box.parentElement.classList.add('loading');
    NAMES.load(box.dataset.load.split(/\s+/))
      .then(renderStreetNames)
      .catch(() => {
        state.showStreets = false;
        box.checked = false;
        toast('Az utcaneveket nem sikerült betölteni.');
      })
      .finally(() => box.parentElement.classList.remove('loading'));
  }

  // ------------------------------------------------------------------ panel

  function selectRoute(r) {
    state.route = r;
    state.segments = [];
    state.startNew = true;
    state.showTermini = false;
    state.showNames = false;
    clearResult();
    clearPreview();
    renderDrawing();
    renderPanel();
    renderRouteGrid();
  }

  /** A vonallistában éppen látható vonalak: a keresés találatai vagy a kiválasztott csoport. */
  function listedRoutes() {
    const q = state.query.trim().toLowerCase();
    if (q) {
      return ROUTES.filter((r) => r.name.toLowerCase().startsWith(q)
        || r.termini.some((t) => t.toLowerCase().includes(q)));
    }
    const g = VEHICLE.groups && VEHICLE.groups[state.group];
    return g ? ROUTES.filter((r) => g.test(parseInt(r.name, 10))) : ROUTES;
  }

  /**
   * A „Véletlen vonal” ebből sorsol: kereséskor a találatokból, egyébként a kiválasztott
   * csoporttal azonos fajtájú csoportokból (bármelyik nappali csoportnál az összes nappali vonalból).
   */
  function randomPool() {
    const g = VEHICLE.groups && VEHICLE.groups[state.group];
    if (!g || state.query.trim()) return listedRoutes();
    const kind = VEHICLE.groups.filter((x) => !!x.night === !!g.night);
    return ROUTES.filter((r) => kind.some((x) => x.test(parseInt(r.name, 10))));
  }

  function nextRoute(random) {
    const listed = random ? randomPool() : listedRoutes();
    const list = listed.length ? listed : ROUTES;
    const idx = list.indexOf(state.route);
    if (!random) { selectRoute(list[(idx + 1) % list.length]); return; }
    let pool = list.filter((r) => r !== state.route && !learned(r));
    if (!pool.length) pool = list.filter((r) => r !== state.route);
    if (!pool.length) pool = list;
    const pick = pool[Math.floor(Math.random() * pool.length)];
    // A kisorsolt vonal csoportja jelenjen meg a listában.
    if (VEHICLE.groups && !state.query.trim()) {
      const i = VEHICLE.groups.findIndex((g) => g.test(parseInt(pick.name, 10)));
      if (i >= 0) state.group = i;
    }
    selectRoute(pick);
  }

  /** Megtanult vonal: a legjobb eredmény eléri a küszöböt (a mentett adatokra is így számoljuk). */
  function learned(r) {
    const p = progress[r.id];
    return !!p && p.best >= Grader.PASS * 100;
  }

  /** Vonalszám-csempe a vonal saját színében (az éjszakai buszoké fekete). */
  function styleTile(el, r) {
    el.style.setProperty('--route', r.color);
    el.classList.toggle('long', r.name.length > 3);
  }

  function renderRouteGrid() {
    const grid = $('routeGrid');
    const scroll = grid.scrollTop;
    grid.textContent = '';
    const list = listedRoutes();
    let selected = null;
    for (const r of list) {
      const p = progress[r.id];
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'tile';
      styleTile(b, r);
      if (learned(r)) b.classList.add('passed');
      if (state.route === r) { b.setAttribute('aria-pressed', 'true'); selected = b; }
      b.textContent = r.name;
      b.title = `${r.name}${p ? `\nLegjobb eredmény: ${p.best}%` : ''}`;
      b.addEventListener('click', () => selectRoute(r));
      grid.appendChild(b);
    }
    if (!list.length) {
      const empty = document.createElement('p');
      empty.className = 'no-match';
      empty.textContent = 'Nincs ilyen vonal.';
      grid.appendChild(empty);
    }
    // A görgethető listában (buszok) a kiválasztott csempe maradjon látható.
    grid.scrollTop = scroll;
    if (selected) {
      const top = selected.offsetTop - grid.offsetTop, bottom = top + selected.offsetHeight;
      if (top < grid.scrollTop) grid.scrollTop = top;
      else if (bottom > grid.scrollTop + grid.clientHeight) grid.scrollTop = bottom - grid.clientHeight;
    }
    for (const btn of document.querySelectorAll('[data-group]')) {
      btn.setAttribute('aria-checked', String(!state.query.trim() && Number(btn.dataset.group) === state.group));
    }
    const done = ROUTES.filter(learned).length;
    $('progressText').textContent = `${done} / ${ROUTES.length} vonalat tudsz már`;
  }

  /** Csoportválasztó a vonallista fölött (csak ha a járműnek vannak csoportjai). */
  function buildGroups() {
    const box = $('routeGroups');
    if (!box || !VEHICLE.groups) return;
    VEHICLE.groups.forEach((g, i) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.setAttribute('role', 'radio');
      b.dataset.group = String(i);
      b.textContent = g.label;
      b.addEventListener('click', () => {
        state.group = i;
        state.query = '';
        $('routeSearch').value = '';
        $('routeGrid').scrollTop = 0;
        renderRouteGrid();
      });
      box.appendChild(b);
    });
  }

  function renderPanel() {
    const r = state.route;
    $('taskEmpty').hidden = !!r;
    $('taskBody').hidden = !r;
    if (!r) return;

    $('taskBadge').textContent = r.name;
    styleTile($('taskBadge'), r);
    $('taskTitle').textContent = `Rajzold be ${withArticle(r.name)} ${VEHICLE.noun} útvonalát`;
    $('terminusA').textContent = r.directions[0].stops[0].name;
    $('terminusB').textContent = r.directions[0].stops[r.directions[0].stops.length - 1].name;
    // A végállomások neve a térképi jelöléssel és a megoldás mellett is látszik.
    const solved = !!(state.result || state.revealed);
    $('termini').hidden = !(state.showNames || state.showTermini || solved);
    $('namesBtn').hidden = solved || state.showTermini;
    $('namesBtn').textContent = state.showNames ? 'Végállomások elrejtése' : 'Végállomások mutatása';

    for (const btn of document.querySelectorAll('[data-mode]')) {
      btn.setAttribute('aria-checked', String(btn.dataset.mode === state.mode));
    }
    $('modeHint').textContent = state.mode === 'both'
      ? `Ahol a két irány más utcán halad, mindkettőt rajzold be, a ${VEHICLE.noun} haladási irányában.`
      : `Elég az egyik irány útvonala, a ${VEHICLE.noun} haladási irányában.`;

    const hasDrawing = state.segments.length > 0;
    $('undoBtn').disabled = !hasDrawing;
    $('newSegBtn').disabled = !hasDrawing || state.startNew;
    $('clearBtn').disabled = !hasDrawing;
    $('checkBtn').disabled = !hasDrawing;
    $('snapToggle').checked = state.snap;
    $('terminiBtn').textContent = state.showTermini ? 'Levétel a térképről' : 'Végállomások a térképen';
    $('revealBtn').textContent = state.revealed || state.result ? 'Vissza a rajzhoz' : 'Megoldás mutatása';

    const lenKm = drawnLength() / 1000;
    $('drawStatus').textContent = !hasDrawing
      ? 'Kattints a térképre a vonal egyik végállomásánál.'
      : state.startNew
        ? 'Új szakasz: kattints a kezdőpontjára.'
        : `Berajzolva: ${lenKm.toFixed(1).replace('.', ',')} km`;

    const res = state.result;
    $('result').hidden = !res && !state.revealed;
    $('scoreBlock').hidden = !res;
    $('stopsToggle').checked = state.showStops;
    if (res) {
      $('scoreNum').textContent = res.score;
      $('result').classList.toggle('passed', res.passed);
      $('verdict').textContent = res.passed
        ? `Ez az! Jól rajzoltad be ${withArticle(r.name)} útvonalát.`
        : res.reverseShare >= 0.03
          ? `Egyirányú szakaszt fordítva rajzoltál: a narancs részeken a ${VEHICLE.noun} a nyilak irányába jár.`
          : !res.recallOk && !res.precisionOk
          ? 'Még nem az igazi: a rajz több helyen eltér a valódi útvonaltól.'
          : !res.recallOk
            ? 'Jó irányba haladsz, de az útvonal egy része kimaradt.'
            : 'Az útvonal megvan, de a rajzod máshol is jár.';
      $('legendReverse').hidden = !res.reverse.length;
      $('recallText').textContent = `A vonal ${pct(res.recall)}-át rajzoltad be.`;
      $('precisionText').textContent = `A rajzod ${pct(res.precision)}-a fut a vonalon.`;
    } else {
      $('result').classList.remove('passed');
    }
  }

  function bindPanel() {
    const search = $('routeSearch');
    if (search) {
      search.addEventListener('input', () => {
        state.query = search.value;
        $('routeGrid').scrollTop = 0;
        renderRouteGrid();
      });
      // Enter: az első találat kiválasztása.
      search.addEventListener('keydown', (e) => {
        const list = listedRoutes();
        if (e.key === 'Enter' && state.query.trim() && list.length) selectRoute(list[0]);
      });
    }
    $('randomBtn').addEventListener('click', () => nextRoute(true));
    $('nextBtn').addEventListener('click', () => nextRoute(false));
    $('retryBtn').addEventListener('click', clearDrawing);
    $('undoBtn').addEventListener('click', undo);
    $('newSegBtn').addEventListener('click', startNewSegment);
    $('clearBtn').addEventListener('click', clearDrawing);
    $('checkBtn').addEventListener('click', check);
    $('revealBtn').addEventListener('click', reveal);
    $('namesBtn').addEventListener('click', () => {
      state.showNames = !state.showNames;
      renderPanel();
    });
    $('terminiBtn').addEventListener('click', () => {
      state.showTermini = !state.showTermini;
      renderTermini();
      renderPanel();
    });
    $('snapToggle').addEventListener('change', (e) => { state.snap = e.target.checked; clearPreview(); });
    $('stopsToggle').addEventListener('change', (e) => { state.showStops = e.target.checked; renderStops(); });
    for (const btn of document.querySelectorAll('[data-mode]')) {
      btn.addEventListener('click', () => {
        state.mode = btn.dataset.mode;
        if (state.result) check(); else renderPanel();
      });
    }
    $('resetView').addEventListener('click', () => map.fitBounds(bounds, { padding: 30 }));
    if (NAMES) {
      const box = $('namesToggle');
      box.checked = state.showStreets; // a böngésző újratöltéskor visszaállítaná a pipát
      box.addEventListener('change', () => toggleStreetNames(box.checked));
    }

    document.addEventListener('keydown', (e) => {
      if (e.target.closest('input, textarea, select')) return;
      const mod = e.metaKey || e.ctrlKey;
      if (mod && e.key.toLowerCase() === 'z') { e.preventDefault(); undo(); }
      else if (!mod && e.key === 'Backspace') { e.preventDefault(); undo(); }
      else if (!mod && e.key.toLowerCase() === 'n') startNewSegment();
      else if (!mod && e.key === 'Escape') startNewSegment();
      else if (!mod && e.key === 'Enter' && !e.target.closest('button')) check();
    });
  }

  // ------------------------------------------------------------------ indulás

  map.on('load', () => {
    addArrowImage('arrow-route', COLORS.paper, COLORS.route);
    addArrowImage('arrow-pen', COLORS.paper, COLORS.pen);
    renderStreetNames(); // ha még a térkép betöltése előtt kapcsolták be
    map.on('click', (e) => addPoint(e.lngLat));
    map.on('contextmenu', (e) => { e.preventDefault(); undo(); });
    map.on('mousemove', (e) => onHover(e.lngLat));
    map.getCanvas().addEventListener('mouseleave', () => {
      hoverPos = null;
      setData('hover', EMPTY);
      setData('preview', EMPTY);
      lastHoverNode = -2;
    });
    document.body.classList.add('ready');
  });

  const fmtDate = (s) => (s && s.length === 8 ? `${s.slice(0, 4)}. ${s.slice(4, 6)}. ${s.slice(6)}.` : s);
  $('feedInfo').textContent = `BKK GTFS menetrendi adatok, ${fmtDate(DATA.feedStart)}–${fmtDate(DATA.feedEnd)}`;

  buildGroups();
  bindPanel();
  renderRouteGrid();
  renderPanel();
})();
