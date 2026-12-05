/* Vonaltervező – saját viszonylatok szabad rajzolása a térképen, megállókkal, a meglévő hálózat mellé. */
(function () {
  'use strict';

  const { $, el, toast, ask } = UI;
  const NET = window.STREET_NETWORK;
  const DATA = window.TERELES_ROUTES; // a meglévő nappali busz- és trolivonalak (összevetéshez)
  const ROUTES = DATA.routes;
  const Streets = window.StreetNames;
  const project = window.projectMeters;

  // Járműfajták: a BKK színei, és a menetidő-becslés átlagsebessége (megállással együtt, km/h).
  const MODES = {
    busz: { label: 'Busz', color: '#009ee3', text: '#ffffff', speed: 18 },
    troli: { label: 'Troli', color: '#e41f18', text: '#ffffff', speed: 16 },
    villamos: { label: 'Villamos', color: '#ffd800', text: '#000000', speed: 17 },
    ejszakai: { label: 'Éjszakai', color: '#1e1e1e', text: '#ffffff', speed: 24 },
  };
  const COLORS = { ...BaseMap.COLORS, pen: '#1d4ed8' };

  const SNAP_PX = 26;          // ennyi képpontra keres utcát a kattintás körül
  const STOP_PX = 30;          // ennyi képpontra keresi a vonalat a megálló letételekor
  const STOP_HIT_PX = 12;      // meglévő megállóra kattintás (törlés)
  const OFF_LINE = 30;         // méter: ennél messzebb lévő megálló „nincs a vonalon”
  const OVERLAP_MIN = 200;     // méter: ennyi közös szakasztól soroljuk fel a meglévő vonalat
  const EMPTY = { type: 'FeatureCollection', features: [] };

  const line = (coords, props = {}) => ({ type: 'Feature', properties: props, geometry: { type: 'LineString', coordinates: coords } });
  const point = (coords, props = {}) => ({ type: 'Feature', properties: props, geometry: { type: 'Point', coordinates: coords } });
  const fc = (features) => ({ type: 'FeatureCollection', features });
  const fmtDist = (m) => (m < 1000 ? `${Math.round(m / 10) * 10} m` : `${(m / 1000).toFixed(1).replace('.', ',')} km`);
  const uid = () => Math.random().toString(36).slice(2, 9);

  function lineLength(l) {
    let m = 0;
    for (let i = 1; i < l.length; i++) {
      const [x1, y1] = project(l[i - 1][0], l[i - 1][1]), [x2, y2] = project(l[i][0], l[i][1]);
      m += Math.hypot(x2 - x1, y2 - y1);
    }
    return m;
  }

  // ------------------------------------------------------------------ állapot

  const STORE_KEY = 'tervezo.current.v1';
  const PLANS_KEY = 'tervezo.plans.v1';
  const PREFS_KEY = 'tervezo.prefs.v1';
  const prefs = Object.assign({ snap: true, showNetwork: false, showNames: true }, UI.store.load(PREFS_KEY, {}));
  const savePrefs = () => UI.store.save(PREFS_KEY, prefs);
  const DISCARD = 'Az aktuális terv nem mentett változásai elvesznek.';

  const blankPlan = () => ({ id: null, title: '', lines: [] });
  // line: { id, num, mode, both, note, segments: [{ anchors: [{ node, ll }], legs: [[ll…]…] }], startNew,
  //         stops: [{ id, p: [lon, lat], name }] }

  let plan = blankPlan();
  let tool = null;             // { id: viszonylat, kind: 'draw' | 'stops' } vagy null
  let focusRoute = null;       // a közös szakaszok közül rámutatott meglévő vonal

  const graph = new StreetGraph(NET);
  const lineById = (id) => plan.lines.find((l) => l.id === id) || null;
  const modeOf = (ln) => MODES[ln.mode] || MODES.busz;
  const label = (ln) => ln.num.trim() || 'Új vonal';

  // ------------------------------------------------------------------ térkép

  function startBounds() {
    // Kezdőnézet: a belváros és a trolibuszhálózat környéke (mint a terelésnél).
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

  function overlay() {
    const zw = BaseMap.zoomWidth;
    const sources = {
      network: { type: 'geojson', data: EMPTY },
      hl: { type: 'geojson', data: EMPTY },
      names: { type: 'geojson', data: Streets.geojson(), tolerance: 0.4 },
      plan: { type: 'geojson', data: EMPTY },
      planLabels: { type: 'geojson', data: EMPTY },
      stops: { type: 'geojson', data: EMPTY },
      anchors: { type: 'geojson', data: EMPTY },
      preview: { type: 'geojson', data: EMPTY },
      hover: { type: 'geojson', data: EMPTY },
    };
    const width = zw(11, 3, 14, 4.5, 16, 7, 18.5, 11);
    const arrowLayout = {
      'symbol-placement': 'line',
      'icon-rotation-alignment': 'map',
      'icon-allow-overlap': true,
      'icon-ignore-placement': true,
      'icon-size': zw(11, 0.8, 14, 1, 18.5, 1.4),
      'symbol-spacing': 90,
    };
    const layers = [
      // A meglévő hálózat halványan, a kiemelt (rámutatott) vonal erősen.
      { id: 'network', type: 'line', source: 'network', layout: round,
        paint: { 'line-color': ['get', 'color'], 'line-opacity': 0.4, 'line-width': zw(11, 1.4, 14, 2.2, 16, 3.4, 18.5, 6) } },
      { id: 'hl', type: 'line', source: 'hl', layout: round,
        paint: { 'line-color': ['get', 'color'], 'line-opacity': 0.85, 'line-width': zw(11, 3, 14, 5, 16, 7, 18.5, 11) } },

      // A tervezett vonalak: fekete kontúr (a sárga villamos is látsszon), rajta a jármű színe.
      { id: 'plan-casing', type: 'line', source: 'plan', layout: round,
        paint: { 'line-color': COLORS.ink, 'line-width': zw(11, 4.6, 14, 6.5, 16, 9.5, 18.5, 14),
          'line-opacity': ['case', ['get', 'active'], 1, 0.75] } },
      { id: 'plan', type: 'line', source: 'plan', layout: round,
        paint: { 'line-color': ['get', 'color'], 'line-width': width } },
      { id: 'plan-arrows', type: 'symbol', source: 'plan', filter: ['==', ['get', 'both'], false],
        layout: { ...arrowLayout, 'icon-image': ['concat', 'arrow-', ['get', 'mode']] } },

      ...Streets.layers({ color: '#262626', halo: COLORS.paper, visible: prefs.showNames }),

      // Megállók: fehér kör fekete kerettel; a végállomás nagyobb, vastagabb kerettel.
      { id: 'stops', type: 'circle', source: 'stops',
        paint: {
          'circle-radius': zw(11, ['case', ['get', 'end'], 4.5, 3], 15, ['case', ['get', 'end'], 6.5, 4.5],
            17, ['case', ['get', 'end'], 9, 7]),
          'circle-color': COLORS.paper,
          'circle-stroke-color': COLORS.ink,
          'circle-stroke-width': ['case', ['get', 'end'], 3, 1.6],
        } },
      { id: 'stop-names', type: 'symbol', source: 'stops', minzoom: 14.5,
        layout: {
          'text-field': ['get', 'name'], 'text-font': ['Noto Sans Regular'],
          'text-size': zw(14.5, 11, 18, 13.5), 'text-anchor': 'top', 'text-offset': [0, 0.9],
          'text-max-width': 9, 'text-optional': true,
        },
        paint: { 'text-color': COLORS.ink, 'text-halo-color': COLORS.paper, 'text-halo-width': 1.8 } },
      // Vonalszám a vonal felénél, „táblaként”: a jármű színű glóriában.
      { id: 'plan-label', type: 'symbol', source: 'planLabels',
        layout: {
          'text-field': ['get', 'label'], 'text-font': ['Noto Sans Medium'],
          'text-size': zw(11, 12, 15, 14, 18, 16), 'text-allow-overlap': true,
        },
        paint: { 'text-color': ['get', 'text'], 'text-halo-color': ['get', 'color'], 'text-halo-width': 3.2 } },

      { id: 'preview', type: 'line', source: 'preview', layout: round,
        paint: { 'line-color': ['get', 'color'], 'line-opacity': 0.6, 'line-width': width, 'line-dasharray': [1, 1.6] } },
      { id: 'anchors', type: 'circle', source: 'anchors',
        paint: {
          'circle-radius': ['case', ['get', 'start'], 5, 3.5],
          'circle-color': ['case', ['get', 'start'], COLORS.ink, COLORS.paper],
          'circle-stroke-color': COLORS.ink, 'circle-stroke-width': 2,
        } },
      { id: 'hover', type: 'circle', source: 'hover',
        paint: { 'circle-radius': 7, 'circle-color': 'rgba(0,0,0,0)', 'circle-stroke-color': COLORS.ink, 'circle-stroke-width': 1.5 } },
    ];
    return { sources, layers };
  }

  const map = BaseMap.create({ container: 'map', net: NET, graph, bounds: startBounds(), glyphs: Streets.GLYPHS, ...overlay() });
  window.tervezoMap = map; // hibakereséshez a böngésző konzoljából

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
  for (const [k, m] of Object.entries(MODES)) addArrowImage(`arrow-${k}`, m.text === '#000000' ? COLORS.ink : COLORS.paper, m.color);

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

  function addAnchor(ln, lngLat) {
    const anchor = makeAnchor(lngLat);
    const seg = ln.startNew ? null : ln.segments[ln.segments.length - 1];
    if (!seg) {
      ln.segments.push({ anchors: [anchor], legs: [] });
      ln.startNew = false;
    } else {
      const last = seg.anchors[seg.anchors.length - 1];
      if (anchor.node >= 0 && anchor.node === last.node) return;
      seg.legs.push(makeLeg(last, anchor));
      seg.anchors.push(anchor);
    }
    changed();
  }

  function undoAnchor(ln) {
    if (ln.startNew && ln.segments.length) {
      ln.startNew = false;
    } else {
      const seg = ln.segments[ln.segments.length - 1];
      if (!seg) return;
      if (seg.anchors.length > 1) { seg.anchors.pop(); seg.legs.pop(); } else ln.segments.pop();
      if (!ln.segments.length) ln.startNew = true;
    }
    changed();
  }

  function newPiece(ln) {
    if (!ln || ln.startNew) return;
    ln.startNew = true;
    clearPreview();
    toast('Új darab: kattints oda, ahol kezdődjön.');
  }

  function setTool(t) {
    tool = t;
    clearPreview();
    renderMap();
    renderPanel();
  }
  const drawing = () => (tool && tool.kind === 'draw' ? lineById(tool.id) : null);

  // ------------------------------------------------------------------ megállók

  /** A vonal darabjai méterben, darabonkénti kezdő távolsággal (megálló helye, sorrendje). */
  function chain(ln) {
    let offset = 0;
    return segLines(ln.segments).map((l) => {
      const pts = l.map((p) => project(p[0], p[1]));
      const cum = [0];
      for (let i = 1; i < pts.length; i++) cum.push(cum[i - 1] + Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]));
      const piece = { ll: l, pts, cum, offset };
      offset += cum[cum.length - 1];
      return piece;
    });
  }

  /** A vonal legközelebbi pontja: { d (méter), pos (a vonal elejétől), ll, hx, hy (irány) } vagy null. */
  function locate(ch, ll) {
    const [px, py] = project(ll[0], ll[1]);
    let best = null;
    for (const c of ch) {
      for (let i = 1; i < c.pts.length; i++) {
        const [x1, y1] = c.pts[i - 1], [x2, y2] = c.pts[i];
        const dx = x2 - x1, dy = y2 - y1, l2 = dx * dx + dy * dy;
        const t = l2 ? Math.max(0, Math.min(1, ((px - x1) * dx + (py - y1) * dy) / l2)) : 0;
        const d = Math.hypot(px - x1 - t * dx, py - y1 - t * dy);
        if (!best || d < best.d) {
          const a = c.ll[i - 1], b = c.ll[i], len = Math.sqrt(l2) || 1;
          best = { d, pos: c.offset + c.cum[i - 1] + t * Math.sqrt(l2), ll: [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t],
            hx: dx / len, hy: dy / len };
        }
      }
    }
    return best;
  }

  /**
   * A megálló neve a közeli utcákból: a legközelebbi keresztutca (amelyiken a vonal megy, az nem
   * jó névnek), ha nincs, a vonal utcája. at: a locate() eredménye (hely és haladási irány).
   */
  function stopName(at) {
    const { on, cross } = Streets.nameAt(at.ll, at.hx, at.hy);
    return cross || on || 'Névtelen megálló';
  }

  /** A vonal egyik vége a locate() alakjában (a végállomás nevéhez, ha nincsenek megállók). */
  function endAt(ch, last) {
    const piece = last ? ch[ch.length - 1] : ch[0];
    const n = piece.pts.length, [i, j] = last ? [n - 2, n - 1] : [0, 1];
    const dx = piece.pts[j][0] - piece.pts[i][0], dy = piece.pts[j][1] - piece.pts[i][1], len = Math.hypot(dx, dy) || 1;
    return { ll: piece.ll[last ? n - 1 : 0], hx: dx / len, hy: dy / len };
  }

  /** A megállók a vonal mentén sorban: [{ stop, pos, off }]. */
  function orderedStops(ln, ch = chain(ln)) {
    return ln.stops
      .map((s) => {
        const at = ch.length ? locate(ch, s.p) : null;
        return { stop: s, pos: at ? at.pos : 0, off: !at || at.d > OFF_LINE };
      })
      .sort((a, b) => a.pos - b.pos);
  }

  function placeStop(ln, e) {
    const mpp = metersPerPixel();
    // Meglévő megállóra kattintva: törlés.
    const [cx, cy] = project(e.lngLat.lng, e.lngLat.lat);
    const hit = ln.stops.find((s) => {
      const [x, y] = project(s.p[0], s.p[1]);
      return Math.hypot(x - cx, y - cy) <= STOP_HIT_PX * mpp;
    });
    if (hit) {
      ln.stops = ln.stops.filter((s) => s !== hit);
      toast(`Megálló törölve: ${hit.name}`);
      changed();
      return;
    }
    const ch = chain(ln);
    if (!ch.length) { toast('Előbb rajzold be az útvonalat (Rajzolás gomb).'); return; }
    const at = locate(ch, [e.lngLat.lng, e.lngLat.lat]);
    if (!at || at.d > STOP_PX * mpp) { toast('A megállót a vonalra tedd: kattints közvetlenül a vonalra.'); return; }
    ln.stops.push({ id: uid(), p: at.ll, name: stopName(at) });
    changed();
  }

  // ------------------------------------------------------------------ számítások

  function lineStats(ln) {
    const ch = chain(ln);
    const length = ch.reduce((m, c) => m + c.cum[c.cum.length - 1], 0);
    const stops = orderedStops(ln, ch);
    const on = stops.filter((s) => !s.off);
    const spacing = on.length > 1 ? (on[on.length - 1].pos - on[0].pos) / (on.length - 1) : null;
    const minutes = length ? Math.round((length / 1000 / modeOf(ln).speed) * 60) : 0;
    return { ch, length, stops, spacing, minutes };
  }

  /** Végállomások: az első és az utolsó megálló, megállók nélkül a vonal két vége. */
  function termini(ln, st) {
    const on = st.stops.filter((s) => !s.off);
    if (on.length >= 2) return [on[0].stop.name, on[on.length - 1].stop.name];
    if (!st.ch.length) return null;
    return [stopName(endAt(st.ch, false)), stopName(endAt(st.ch, true))];
  }

  function streetsAlong(ln) {
    const out = [];
    for (const l of segLines(ln.segments)) for (const n of Streets.along(l)) if (out[out.length - 1] !== n) out.push(n);
    return out;
  }

  // Közös szakasz a meglévő vonalakkal: a tervezett vonal mentén (24 m-en belül, vele párhuzamosan)
  // haladó méterek, irányonként a legtöbb. Számolása drágább, ezért késleltetve, és csak ha változott.
  const routeBox = new Map(ROUTES.map((r) => {
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const d of r.directions) for (const p of d.shape) {
      const [x, y] = project(p[0], p[1]);
      x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y);
    }
    return [r, [x0, y0, x1, y1]];
  }));

  const overlapCache = new Map(); // viszonylat → { sig, list: [{ route, m }] }
  const signature = (ln) => segLines(ln.segments).map((l) => `${l.length}:${l[0]}:${l[l.length - 1]}`).join('|');

  function computeOverlap(ln) {
    const lines = segLines(ln.segments).filter((l) => lineLength(l) > 5);
    if (!lines.length) return [];
    const inc = { kind: 'section', lines, minRun: 0 };
    const [a0, b0, a1, b1] = Incident.prepare(inc).bbox;
    const out = [];
    for (const r of ROUTES) {
      const [x0, y0, x1, y1] = routeBox.get(r);
      if (x1 < a0 - 30 || x0 > a1 + 30 || y1 < b0 - 30 || y0 > b1 + 30) continue;
      let best = 0;
      for (const d of r.directions) {
        const { pts, flags } = Incident.along(inc, d);
        let m = 0;
        for (let i = 0; i < pts.length; i++) if (flags[i]) m += pts[i].len;
        best = Math.max(best, m);
      }
      if (best >= OVERLAP_MIN) out.push({ route: r, m: best });
    }
    return out.sort((a, b) => b.m - a.m);
  }

  const overlapOf = (ln) => {
    const c = overlapCache.get(ln.id);
    return c && c.sig === signature(ln) ? c.list : null;
  };

  let overlapTimer = null;
  function scheduleOverlap() {
    clearTimeout(overlapTimer);
    overlapTimer = setTimeout(() => {
      for (const ln of plan.lines) {
        if (overlapOf(ln)) continue;
        overlapCache.set(ln.id, { sig: signature(ln), list: computeOverlap(ln) });
        renderOverlap(ln);
      }
      renderSummary();
    }, 350);
  }

  // ------------------------------------------------------------------ térkép kirajzolása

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

  function renderMap() {
    const lines = [], labels = [], stops = [];
    for (const ln of plan.lines) {
      const m = modeOf(ln), active = !!tool && tool.id === ln.id;
      const ls = segLines(ln.segments);
      for (const l of ls) lines.push(line(l, { id: ln.id, color: m.color, mode: ln.mode, both: ln.both, active, name: label(ln) }));
      if (ls.length) {
        const longest = ls.reduce((a, b) => (lineLength(b) > lineLength(a) ? b : a));
        labels.push(point(midpoint(longest), { label: label(ln), color: m.color, text: m.text }));
      }
      const ord = orderedStops(ln);
      ord.forEach((s, i) => stops.push(point(s.stop.p, {
        id: s.stop.id, line: ln.id, name: s.stop.name, color: m.color, num: label(ln),
        end: !s.off && (i === 0 || i === ord.length - 1) && ord.length > 1,
      })));
    }
    setData('plan', fc(lines));
    setData('planLabels', fc(labels));
    setData('stops', fc(stops));

    const ln = drawing();
    const pts = [];
    if (ln) for (const s of ln.segments) s.anchors.forEach((a, i) => pts.push(point(a.ll, { start: i === 0 })));
    setData('anchors', fc(pts));
    renderHint();
  }

  function renderHint() {
    $('map').classList.toggle('idle', !tool);
    const hint = $('mapHint');
    const ln = tool && lineById(tool.id);
    if (!ln) { hint.hidden = true; return; }
    hint.hidden = false;
    hint.style.setProperty('--c', modeOf(ln).color);
    const text = tool.kind === 'draw'
      ? `${label(ln)}: kattints sorban az útvonal pontjaira`
      : `${label(ln)}: kattints a vonalon a megállók helyére (meglévőre kattintva törlöd)`;
    const done = el('button', 'btn hint-done', tool.kind === 'draw' ? 'Rajzolás befejezése' : 'Megállók kész');
    done.title = 'Esc';
    done.addEventListener('click', () => setTool(null));
    hint.textContent = '';
    hint.append(el('span', 'hint-text', text), done);
  }

  function renderNetwork() {
    const feats = [];
    if (prefs.showNetwork) {
      for (const r of ROUTES) for (const d of r.directions) if (d.main) feats.push(line(d.shape, { name: r.name, color: r.color }));
    }
    setData('network', fc(feats));
  }

  function highlight(route) {
    focusRoute = route;
    setData('hl', fc(route ? route.directions.filter((d) => d.main).map((d) => line(d.shape, { name: route.name, color: route.color })) : []));
    if (map.getLayer('network')) map.setPaintProperty('network', 'line-opacity', route ? 0.15 : 0.4);
  }

  // Rámutatás: megálló neve, tervezett vonal, meglévő vonalak száma.
  const popup = new maplibregl.Popup({ closeButton: false, closeOnClick: false, offset: 10, className: 'stop-popup' });
  map.on('mousemove', (e) => {
    onHover(e.lngLat);
    if (!map.getLayer('stops')) return;
    const box = [[e.point.x - 4, e.point.y - 4], [e.point.x + 4, e.point.y + 4]];
    const stop = map.queryRenderedFeatures(box, { layers: ['stops'] })[0];
    if (stop) {
      popup.setLngLat(stop.geometry.coordinates).setText(`${stop.properties.name} (${stop.properties.num})`).addTo(map);
      return;
    }
    const own = map.queryRenderedFeatures(box, { layers: ['plan'] })[0];
    if (own && !tool) {
      popup.setLngLat(e.lngLat).setText(`Tervezett: ${own.properties.name}`).addTo(map);
      return;
    }
    const nets = map.queryRenderedFeatures(box, { layers: ['network', 'hl'] });
    const names = [...new Set(nets.map((f) => f.properties.name))];
    if (names.length) popup.setLngLat(e.lngLat).setText(names.join(', ')).addTo(map);
    else popup.remove();
  });

  // Előnézet: szaggatott vonal az utolsó ponttól a kurzorig (képkockánként legfeljebb egyszer számolva).
  let hoverReq = null, hoverPos = null, lastHoverNode = -2;
  function onHover(lngLat) {
    hoverPos = lngLat;
    if (hoverReq === null) hoverReq = requestAnimationFrame(updatePreview);
  }
  function updatePreview() {
    hoverReq = null;
    const ln = drawing();
    if (!hoverPos || !ln) { setData('hover', EMPTY); setData('preview', EMPTY); return; }
    const anchor = makeAnchor(hoverPos);
    setData('hover', anchor.node >= 0 ? fc([point(anchor.ll)]) : EMPTY);
    const seg = ln.startNew ? null : ln.segments[ln.segments.length - 1];
    if (!seg) { setData('preview', EMPTY); return; }
    if (anchor.node >= 0 && anchor.node === lastHoverNode) return;
    lastHoverNode = anchor.node;
    const last = seg.anchors[seg.anchors.length - 1];
    setData('preview', fc([line(makeLeg(last, anchor), { color: modeOf(ln).color })]));
  }
  function clearPreview() {
    lastHoverNode = -2;
    setData('preview', EMPTY);
    if (!hoverPos || !drawing()) setData('hover', EMPTY);
  }
  map.getCanvas().addEventListener('mouseleave', () => {
    popup.remove();
    hoverPos = null;
    setData('hover', EMPTY);
    setData('preview', EMPTY);
    lastHoverNode = -2;
  });

  function onMapClick(e) {
    const ln = tool && lineById(tool.id);
    if (!ln) {
      // Rajzolás nélkül: a tervezett vonalra kattintva a kártyája kerül elő.
      const box = [[e.point.x - 5, e.point.y - 5], [e.point.x + 5, e.point.y + 5]];
      const f = map.getLayer('plan') ? map.queryRenderedFeatures(box, { layers: ['plan', 'stops'] })[0] : null;
      const id = f && (f.properties.line || f.properties.id);
      const card = id && document.querySelector(`[data-line="${id}"]`);
      if (card) {
        card.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
        card.classList.add('flash');
        setTimeout(() => card.classList.remove('flash'), 900);
      } else {
        toast(plan.lines.length ? 'Válaszd ki, melyik viszonylatot rajzolod (Rajzolás gomb a kártyán).' : 'Kezdd az „+ Új viszonylat” gombbal.');
      }
      return;
    }
    if (tool.kind === 'stops') placeStop(ln, e);
    else addAnchor(ln, e.lngLat);
  }

  // ------------------------------------------------------------------ panel

  function addLine() {
    const used = new Set(plan.lines.map((l) => l.num));
    let n = 1;
    while (used.has(`T${n}`)) n++;
    const last = plan.lines[plan.lines.length - 1];
    const ln = { id: uid(), num: `T${n}`, mode: last ? last.mode : 'busz', both: true, note: '', segments: [], startNew: true, stops: [] };
    plan.lines.push(ln);
    tool = { id: ln.id, kind: 'draw' };
    changed();
    toast('Kattints a vonal kezdőpontjára, majd sorban a fordulópontokra.');
    requestAnimationFrame(() => {
      const card = document.querySelector(`[data-line="${ln.id}"]`);
      if (card) card.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    });
  }

  async function removeLine(ln) {
    const has = ln.segments.length || ln.stops.length;
    if (has && !(await ask(`Törlöd ezt a viszonylatot: ${label(ln)}?`, 'Törlés'))) return;
    plan.lines = plan.lines.filter((l) => l !== ln);
    overlapCache.delete(ln.id);
    if (tool && tool.id === ln.id) tool = null;
    changed();
  }

  function btn(text, title, onClick, cls = 'btn') {
    const b = el('button', cls, text);
    if (title) b.title = title;
    b.addEventListener('click', onClick);
    return b;
  }

  function factsText(ln, st) {
    if (!st.length) return '';
    const on = st.stops.filter((s) => !s.off).length;
    const parts = [`${fmtDist(st.length)}${ln.both ? '' : ' (körbe, a rajz irányában)'}`];
    if (on) parts.push(`${on} megálló`);
    if (st.spacing) parts.push(`átlagosan ${fmtDist(st.spacing)}-enként`);
    parts.push(`menetidő kb. ${st.minutes} perc`);
    return parts.join(' · ');
  }

  function renderLines() {
    const box = $('lineList');
    box.textContent = '';
    for (const ln of plan.lines) {
      const m = modeOf(ln), st = lineStats(ln);
      const active = !!tool && tool.id === ln.id;
      const card = el('div', 'plan-card');
      card.dataset.line = ln.id;
      card.style.setProperty('--c', m.color);
      card.style.setProperty('--ct', m.text);
      card.classList.toggle('active', active);

      // Fejléc: vonalszám (átírható, a jármű színében), végállomások, törlés.
      const head = el('div', 'plan-head');
      const num = el('input', 'line-num');
      num.type = 'text';
      num.value = ln.num;
      num.maxLength = 5;
      num.placeholder = '?';
      num.setAttribute('aria-label', 'Vonalszám');
      num.addEventListener('input', () => { ln.num = num.value; scheduleSave(); renderMap(); renderSummary(); });
      const term = termini(ln, st);
      const ends = el('div', 'plan-ends', term ? `${term[0]} – ${term[1]}` : 'Még nincs berajzolva');
      const del = btn('×', 'A viszonylat törlése', () => removeLine(ln), 'icon-btn');
      head.append(num, ends, del);
      card.append(head);

      // Járműfajta.
      const modes = el('div', 'mode small four');
      modes.setAttribute('role', 'radiogroup');
      modes.setAttribute('aria-label', 'Járműfajta');
      for (const [k, md] of Object.entries(MODES)) {
        const b = btn(md.label, null, () => { ln.mode = k; changed(); });
        b.setAttribute('role', 'radio');
        b.setAttribute('aria-checked', String(ln.mode === k));
        modes.append(b);
      }
      card.append(modes);

      // Eszközök.
      const tools = el('div', 'tools');
      const isDraw = active && tool.kind === 'draw', isStops = active && tool.kind === 'stops';
      const draw = btn(isDraw ? 'Rajzolás befejezése' : 'Rajzolás', isDraw ? 'Esc' : 'Az útvonal rajzolása, folytatása',
        () => setTool(isDraw ? null : { id: ln.id, kind: 'draw' }), `btn draw-toggle${isDraw ? ' active' : ''}`);
      const stopsBtn = btn(isStops ? 'Megállók kész' : 'Megállók', 'Megállók letétele a vonalra',
        () => setTool(isStops ? null : { id: ln.id, kind: 'stops' }), `btn draw-toggle${isStops ? ' active' : ''}`);
      stopsBtn.disabled = !st.ch.length;
      const undo = btn('Vissza', '⌘Z / Ctrl+Z vagy jobb klikk', () => undoAnchor(ln));
      undo.disabled = !ln.segments.length;
      const piece = btn('Új darab', 'N', () => { if (!isDraw) setTool({ id: ln.id, kind: 'draw' }); newPiece(ln); });
      const clear = btn('Törlés', 'A rajz törlése (a megállók maradnak)', () => { ln.segments = []; ln.startNew = true; changed(); });
      clear.disabled = !ln.segments.length;
      tools.append(draw, stopsBtn, undo, piece, clear);
      card.append(tools);

      // Irány.
      const dir = el('div', 'mode small');
      dir.setAttribute('role', 'radiogroup');
      dir.setAttribute('aria-label', 'Irány');
      for (const [both, text] of [[true, 'Oda-vissza ugyanott'], [false, 'Csak a rajz irányában']]) {
        const b = btn(text, null, () => { ln.both = both; changed(); });
        b.setAttribute('role', 'radio');
        b.setAttribute('aria-checked', String(ln.both === both));
        dir.append(b);
      }
      card.append(dir);

      if (st.ch.length) {
        const streets = streetsAlong(ln);
        const p = el('p', 'plan-path');
        p.append(el('b', null, 'Útvonal: '), document.createTextNode(streets.length ? streets.join(' – ') : '(névtelen utcák)'));
        card.append(p, el('p', 'line-facts', factsText(ln, st)));
      } else {
        card.append(el('p', 'line-facts', isDraw ? 'Kattints a térképen az útvonal pontjaira.' : 'Még nincs berajzolva.'));
      }

      // Megállók listája, átírható névvel.
      if (st.stops.length) {
        const det = el('details', 'plan-stops');
        det.open = st.stops.length <= 12 || isStops;
        det.append(el('summary', null, `Megállók (${st.stops.length})`));
        const ol = el('ol');
        st.stops.forEach((s, i) => {
          const li = el('li', s.off ? 'off' : '');
          const inp = el('input', 'stop-name');
          inp.type = 'text';
          inp.value = s.stop.name;
          inp.setAttribute('aria-label', `${i + 1}. megálló neve`);
          inp.addEventListener('input', () => { s.stop.name = inp.value; scheduleSave(); renderMap(); renderSummary(); });
          // A végállomások neve a kártya fejlécében is (teljes újrarajzolás nélkül, hogy a fókusz maradjon).
          inp.addEventListener('change', () => { const t2 = termini(ln, lineStats(ln)); if (t2) ends.textContent = `${t2[0]} – ${t2[1]}`; });
          const x = btn('×', 'A megálló törlése', () => { ln.stops = ln.stops.filter((y) => y !== s.stop); changed(); }, 'icon-btn');
          li.append(inp);
          if (s.off) li.append(el('span', 'off-note', 'nincs a vonalon'));
          li.append(x);
          ol.append(li);
        });
        det.append(ol);
        card.append(det);
      } else if (st.ch.length) {
        card.append(el('p', 'line-facts', isStops ? 'Kattints a vonalra a megállók helyén.' : 'Megállók még nincsenek: Megállók gomb.'));
      }

      // Közös szakasz a meglévő vonalakkal (késleltetve számolja).
      const ov = el('div', 'plan-overlap');
      ov.dataset.overlap = ln.id;
      card.append(ov);

      const note = el('textarea', 'notes');
      note.rows = 2;
      note.placeholder = 'Megjegyzés (pl. követési idő, üzemidő, indoklás)';
      note.value = ln.note;
      note.setAttribute('aria-label', 'Megjegyzés a viszonylathoz');
      note.addEventListener('input', () => { ln.note = note.value; scheduleSave(); renderSummary(); });
      card.append(note);
      box.append(card);
      renderOverlap(ln);
    }
  }

  function renderOverlap(ln) {
    const box = document.querySelector(`[data-overlap="${ln.id}"]`);
    if (!box) return;
    box.textContent = '';
    if (!segLines(ln.segments).length) return;
    const list = overlapOf(ln);
    if (!list) { box.append(el('p', 'line-facts', 'Közös szakaszok számolása…')); return; }
    if (!list.length) { box.append(el('p', 'line-facts', 'Nincs közös szakasza meglévő nappali busz- vagy trolivonallal.')); return; }
    box.append(el('p', 'sub', 'Közös szakaszon jár vele'));
    const chips = el('div', 'chips');
    for (const { route, m } of list) {
      const t = el('span', 'tile overlap-tile', route.name);
      t.style.setProperty('--route', route.color);
      t.title = `${route.name}: ${route.termini.join(' – ')} · ${fmtDist(m)} közös szakasz`;
      t.tabIndex = 0;
      t.addEventListener('mouseenter', () => highlight(route));
      t.addEventListener('mouseleave', () => highlight(null));
      t.addEventListener('focus', () => highlight(route));
      t.addEventListener('blur', () => highlight(null));
      const wrap = el('span', 'overlap-item');
      wrap.append(t, el('span', 'overlap-m', fmtDist(m)));
      chips.append(wrap);
    }
    box.append(chips);
  }

  // ------------------------------------------------------------------ összefoglaló

  function summaryText() {
    const out = [];
    if (plan.title.trim()) out.push(plan.title.trim(), '');
    if (!plan.lines.length) return out.concat('Még nincs viszonylat. Kezdd az „+ Új viszonylat” gombbal.').join('\n');
    for (const ln of plan.lines) {
      const st = lineStats(ln), term = termini(ln, st), m = modeOf(ln);
      out.push(`${label(ln)} (${m.label.toLowerCase()}): ${term ? `${term[0]} – ${term[1]}` : 'még nincs berajzolva'}`);
      if (st.ch.length) {
        const streets = streetsAlong(ln);
        if (streets.length) out.push(`  Útvonal: ${streets.join(' – ')}`);
        out.push(`  ${factsText(ln, st)}`);
      }
      const on = st.stops.filter((s) => !s.off);
      if (on.length) out.push(`  Megállók: ${on.map((s) => s.stop.name).join(', ')}`);
      const ov = overlapOf(ln);
      if (ov && ov.length) out.push(`  Közös szakasz: ${ov.map((o) => `${o.route.name} (${fmtDist(o.m)})`).join(', ')}`);
      if (ln.note.trim()) out.push(`  Megjegyzés: ${ln.note.trim()}`);
      out.push('');
    }
    return out.join('\n').trim();
  }

  function renderSummary() {
    $('summary').textContent = summaryText();
  }

  // ------------------------------------------------------------------ mentés

  function serialize() {
    return {
      v: 1,
      kind: 'tervezo',
      id: plan.id,
      title: plan.title,
      lines: plan.lines.map((ln) => ({
        id: ln.id, num: ln.num, mode: ln.mode, both: ln.both, note: ln.note,
        segments: ln.segments.map((s) => ({ anchors: s.anchors.map((a) => a.ll), legs: s.legs })),
        stops: ln.stops.map((s) => ({ id: s.id, p: s.p, name: s.name })),
      })),
    };
  }

  function deserialize(o) {
    const p = blankPlan();
    if (!o || typeof o !== 'object') return p;
    p.id = o.id || null;
    p.title = o.title || '';
    p.lines = (Array.isArray(o.lines) ? o.lines : []).map((l, i) => {
      const segments = (Array.isArray(l.segments) ? l.segments : []).map((s) => ({
        anchors: (s.anchors || []).map((ll) => ({ node: graph.nearest(ll[0], ll[1], 1.5), ll })),
        legs: s.legs || [],
      }));
      return {
        id: l.id || uid(), num: l.num != null ? String(l.num) : `T${i + 1}`, mode: MODES[l.mode] ? l.mode : 'busz',
        both: l.both !== false, note: l.note || '', segments, startNew: !segments.length,
        stops: (Array.isArray(l.stops) ? l.stops : []).filter((s) => Array.isArray(s.p))
          .map((s) => ({ id: s.id || uid(), p: s.p, name: s.name || 'Névtelen megálló' })),
      };
    });
    return p;
  }

  let saveTimer = null;
  function scheduleSave() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => UI.store.save(STORE_KEY, serialize()), 300);
  }

  const isEmpty = () => !plan.lines.length && !plan.title.trim();

  function renderPlans() {
    const plans = UI.store.load(PLANS_KEY, []);
    const list = $('planList');
    list.textContent = '';
    if (!plans.length) { list.append(el('li', 'empty-cases', 'Még nincs mentett terv.')); return; }
    for (const c of plans) {
      const li = el('li', plan.id === c.id ? 'current' : '');
      const b = el('button', 'link', c.title || 'Névtelen terv');
      b.addEventListener('click', async () => {
        if (plan.id !== c.id && !isEmpty() && !(await ask(`Megnyitod ezt: ${c.title || 'Névtelen terv'}? ${DISCARD}`, 'Megnyitás'))) return;
        openPlan(deserialize(c.data));
      });
      const when = el('span', 'case-date', new Date(c.saved).toLocaleDateString('hu-HU', { month: 'short', day: 'numeric' }));
      const x = btn('×', 'Törlés a mentett tervek közül', async () => {
        if (!(await ask(`Törlöd a mentett tervek közül: ${c.title || 'Névtelen terv'}?`, 'Törlés'))) return;
        UI.store.save(PLANS_KEY, UI.store.load(PLANS_KEY, []).filter((y) => y.id !== c.id));
        if (plan.id === c.id) { plan.id = null; scheduleSave(); }
        renderPlans();
      }, 'icon-btn');
      li.append(b, when, x);
      list.append(li);
    }
  }

  function savePlan() {
    if (isEmpty()) { toast('Nincs mit menteni: rajzolj be egy viszonylatot.'); return; }
    let named = '';
    if (!plan.title.trim()) {
      // Név nélkül a vonalszámokból kap nevet; „A terv neve” mezőben átírható.
      plan.title = `Terv: ${plan.lines.map(label).join(', ')}`;
      $('planTitle').value = plan.title;
      named = plan.title;
    }
    if (!plan.id) plan.id = uid();
    const plans = UI.store.load(PLANS_KEY, []).filter((c) => c.id !== plan.id);
    plans.unshift({ id: plan.id, title: plan.title, saved: new Date().toISOString(), data: serialize() });
    UI.store.save(PLANS_KEY, plans);
    scheduleSave();
    renderPlans();
    toast(named ? `Elmentve „${named}” néven. A nevet fent, a terv neve mezőben átírhatod (utána Mentés).`
      : 'Elmentve a mentett tervek közé.', named ? 5000 : undefined);
  }

  function openPlan(p) {
    plan = p;
    tool = null;
    $('planTitle').value = plan.title;
    changed();
    renderPlans();
    fitToPlan();
  }

  function importFile(file) {
    const reader = new FileReader();
    reader.onload = async () => {
      let o;
      try {
        o = JSON.parse(reader.result);
        if (!o || o.v !== 1 || o.kind !== 'tervezo') throw new Error('format');
      } catch (e) {
        toast('Ez nem vonaltervező-fájl (JSON).');
        return;
      }
      if (!isEmpty() && !(await ask(`Betöltöd a fájlt? ${DISCARD}`, 'Betöltés'))) return;
      openPlan(deserialize(o));
      toast('Betöltve.');
    };
    reader.readAsText(file);
  }

  // ------------------------------------------------------------------ frissítés

  function changed() {
    clearPreview();
    renderMap();
    renderPanel();
    scheduleSave();
    scheduleOverlap();
  }

  function renderPanel() {
    renderLines();
    renderSummary();
    renderHint();
  }

  function fitToPlan() {
    const b = new maplibregl.LngLatBounds();
    for (const ln of plan.lines) {
      for (const l of segLines(ln.segments)) for (const p of l) b.extend(p);
      for (const s of ln.stops) b.extend(s.p);
    }
    if (b.isEmpty()) return false;
    map.fitBounds(b, { padding: 80, maxZoom: 16.5 });
    return true;
  }

  // ------------------------------------------------------------------ események

  $('addLine').addEventListener('click', addLine);
  $('planTitle').addEventListener('input', (e) => { plan.title = e.target.value; scheduleSave(); renderSummary(); });
  $('snapToggle').checked = prefs.snap;
  $('snapToggle').addEventListener('change', (e) => { prefs.snap = e.target.checked; savePrefs(); clearPreview(); });
  $('networkToggle').checked = prefs.showNetwork;
  $('networkToggle').addEventListener('change', (e) => { prefs.showNetwork = e.target.checked; savePrefs(); renderNetwork(); });
  $('namesToggle').checked = prefs.showNames;
  $('namesToggle').addEventListener('change', (e) => { prefs.showNames = e.target.checked; savePrefs(); Streets.setVisible(map, prefs.showNames); });
  $('fitBtn').addEventListener('click', () => { if (!fitToPlan()) map.fitBounds(startBounds(), { padding: 30 }); });

  $('copyBtn').addEventListener('click', async () => {
    try { await navigator.clipboard.writeText(summaryText()); toast('Az összefoglaló a vágólapon.'); } catch (e) {
      const r = document.createRange();
      r.selectNodeContents($('summary'));
      const s = getSelection(); s.removeAllRanges(); s.addRange(r);
      toast('Kijelöltem: ⌘C / Ctrl+C a másoláshoz.');
    }
  });
  $('exportBtn').addEventListener('click', () => {
    UI.saveFile(`${UI.slug(plan.title, 'vonalterv')}.json`, JSON.stringify(serialize(), null, 1));
  });
  $('importBtn').addEventListener('click', () => $('importFile').click());
  $('importFile').addEventListener('change', (e) => { if (e.target.files[0]) importFile(e.target.files[0]); e.target.value = ''; });
  $('savePlan').addEventListener('click', savePlan);
  $('newPlan').addEventListener('click', async () => {
    if (!isEmpty() && !(await ask(`Új tervet kezdesz? ${DISCARD}`, 'Új terv'))) return;
    plan = blankPlan();
    tool = null;
    overlapCache.clear();
    $('planTitle').value = '';
    changed();
    renderPlans();
  });

  map.on('click', onMapClick);
  map.on('contextmenu', (e) => {
    e.preventDefault();
    const ln = drawing();
    if (ln) undoAnchor(ln);
  });

  document.addEventListener('keydown', (e) => {
    if (UI.isAsking()) return; // a párbeszédablak a saját billentyűit kezeli (Esc: Mégse)
    const t = e.target;
    if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable)) return;
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'z') {
      const ln = drawing();
      if (ln) { e.preventDefault(); undoAnchor(ln); }
    } else if (e.key === 'Escape') {
      if (tool) setTool(null);
    } else if (e.key === 'n' || e.key === 'N') {
      const ln = drawing();
      if (ln) newPiece(ln);
    }
  });

  // ------------------------------------------------------------------ indulás

  const fmtDate = (s) => (s && s.length === 8 ? `${s.slice(0, 4)}. ${s.slice(4, 6)}. ${s.slice(6)}.` : s);
  $('feedInfo').textContent = `Meglévő vonalak: BKK GTFS, ${fmtDate(DATA.feedStart)}–${fmtDate(DATA.feedEnd)} · utcanevek: OSM ${String(window.STREET_NAMES.osmTimestamp).slice(0, 10)}`;

  plan = deserialize(UI.store.load(STORE_KEY, null));
  $('planTitle').value = plan.title;
  renderPanel();
  renderPlans();
  scheduleOverlap();
  map.on('load', () => {
    renderNetwork();
    renderMap();
    // Rejtett fülön induló oldalnál a kezdeti illesztés elmaradhat: betöltéskor újra.
    if (!fitToPlan()) map.fitBounds(startBounds(), { padding: 30, duration: 0 });
  });
})();
