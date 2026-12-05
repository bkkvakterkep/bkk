/*
 * Utcanevek a térképen – közös a terelési oldallal és a vaktérkép utcanév-kapcsolójával.
 *
 * Az adatok (data/street-names.js, vendor/glyphs.js) vagy már be vannak töltve (terelés),
 * vagy a StreetNames.load() tölti be őket, amikor először kellenek (vaktérkép): így a
 * vaktérkép alapból nem tölt le 2 MB-nyi feliratot.
 */
(function () {
  'use strict';

  const project = window.projectMeters;
  const fc = (features) => ({ type: 'FeatureCollection', features });
  const line = (coords, props) => ({ type: 'Feature', properties: props, geometry: { type: 'LineString', coordinates: coords } });

  // ------------------------------------------------------------------ betöltés

  function loadScript(src) {
    return new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = src;
      s.onload = resolve;
      s.onerror = () => reject(new Error(`Nem sikerült betölteni: ${src}`));
      document.head.appendChild(s);
    });
  }

  /** files: a hiányzó adatfájlok útvonala; ami már be van töltve (a globális változója él), azt kihagyja. */
  let loading = null;
  function load(files) {
    if (window.STREET_NAMES && window.GLYPH_PBF) return Promise.resolve();
    if (!loading) {
      loading = files.reduce((p, src) => p.then(() => {
        if (/street-names/.test(src) && window.STREET_NAMES) return null;
        if (/glyphs/.test(src) && window.GLYPH_PBF) return null;
        return loadScript(src);
      }), Promise.resolve());
      loading.catch(() => { loading = null; }); // hiba után újra lehessen próbálni
    }
    return loading;
  }

  // Betűkészlet: a vendor/glyphs.js-ben base64-ként, saját protokollon át adjuk a MapLibre-nek,
  // így nem kell hozzá fájlletöltés (helyi fájlként és claude.ai Artifactként is működik).
  // A betűket a térkép csak akkor kéri, amikor egy felirat ténylegesen megjelenik.
  maplibregl.addProtocol('glyphs', async (params) => {
    if (!window.GLYPH_PBF && loading) await loading.catch(() => {});
    const pbf = window.GLYPH_PBF || {};
    const m = /^glyphs:\/\/(.+)\/(\d+-\d+)$/.exec(params.url);
    const b64 = m && pbf[`${decodeURIComponent(m[1])}/${m[2]}`];
    if (!b64) return { data: new ArrayBuffer(0) }; // ritka karaktertartomány: nincs benne betű
    const bin = atob(b64), buf = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) buf[i] = bin.charCodeAt(i);
    return { data: buf.buffer };
  });
  const GLYPHS = 'glyphs://{fontstack}/{range}';

  // ------------------------------------------------------------------ utcák

  // A vonalak és a térbeli index csak az első használatkor készül el.
  let idx = null;
  const CELL = 50;
  function index() {
    if (idx) return idx;
    const S = window.STREET_NAMES;
    const lines = [], segs = [], cells = new Map();
    for (const l of S.lines) {
      let x = l[2], y = l[3];
      const coords = [[S.origin[0] + x / S.scale, S.origin[1] + y / S.scale]];
      for (let i = 4; i < l.length; i += 2) {
        x += l[i]; y += l[i + 1];
        coords.push([S.origin[0] + x / S.scale, S.origin[1] + y / S.scale]);
      }
      lines.push({ n: l[0], c: l[1], coords });
      const pts = coords.map((p) => project(p[0], p[1]));
      for (let i = 1; i < pts.length; i++) {
        const [x1, y1] = pts[i - 1], [x2, y2] = pts[i];
        const len = Math.hypot(x2 - x1, y2 - y1) || 1;
        const id = segs.length;
        segs.push({ x1, y1, x2, y2, ux: (x2 - x1) / len, uy: (y2 - y1) / len, n: l[0], c: l[1] });
        for (let gx = Math.floor(Math.min(x1, x2) / CELL); gx <= Math.floor(Math.max(x1, x2) / CELL); gx++) {
          for (let gy = Math.floor(Math.min(y1, y2) / CELL); gy <= Math.floor(Math.max(y1, y2) / CELL); gy++) {
            const key = gx * 100000 + gy;
            let c = cells.get(key);
            if (!c) cells.set(key, c = []);
            c.push(id);
          }
        }
      }
    }
    idx = { names: S.names, lines, segs, cells };
    return idx;
  }

  function segDist(px, py, s) {
    const dx = s.x2 - s.x1, dy = s.y2 - s.y1, l2 = dx * dx + dy * dy;
    const t = l2 === 0 ? 0 : Math.max(0, Math.min(1, ((px - s.x1) * dx + (py - s.y1) * dy) / l2));
    return Math.hypot(px - s.x1 - t * dx, py - s.y1 - t * dy);
  }

  function* around(px, py, r) {
    const { segs, cells } = index();
    const seen = new Set();
    for (let gx = Math.floor((px - r) / CELL); gx <= Math.floor((px + r) / CELL); gx++) {
      for (let gy = Math.floor((py - r) / CELL); gy <= Math.floor((py + r) / CELL); gy++) {
        for (const id of cells.get(gx * 100000 + gy) || []) {
          if (seen.has(id)) continue;
          seen.add(id);
          yield segs[id];
        }
      }
    }
  }

  /** A pont r méteres körzetében lévő utcák neve, a legközelebbivel kezdve. */
  function near(ll, r) {
    const { names } = index();
    const [px, py] = project(ll[0], ll[1]);
    const best = new Map();
    for (const s of around(px, py, r)) {
      const d = segDist(px, py, s);
      if (d <= r && (!best.has(s.n) || d < best.get(s.n))) best.set(s.n, d);
    }
    return [...best.entries()].sort((a, b) => a[1] - b[1]).map(([n]) => names[n]);
  }

  /**
   * Utcanév egy vonal adott pontján (megállónévhez): on – a haladási iránnyal (hx, hy, méterben)
   * párhuzamos utca, amin a vonal megy; cross – a legközelebbi keresztutca (r méteren belül).
   */
  function nameAt(ll, hx, hy, r = 90) {
    const { names } = index();
    const [px, py] = project(ll[0], ll[1]);
    let on = -1, onD = 25;
    const cross = new Map(), other = new Map();
    for (const s of around(px, py, r)) {
      const d = segDist(px, py, s);
      if (d > r) continue;
      const parallel = Math.abs(s.ux * hx + s.uy * hy) >= 0.7;
      if (parallel && d < onD) { onD = d; on = s.n; }
      const m = parallel ? other : cross;
      if (!m.has(s.n) || d < m.get(s.n)) m.set(s.n, d);
    }
    const best = (m) => [...m.entries()].filter(([n]) => n !== on).sort((a, b) => a[1] - b[1])[0];
    const c = best(cross) || best(other);
    return { on: on >= 0 ? names[on] : null, cross: c ? names[c[0]] : null };
  }

  /** Az útvonal utcái sorban (a rövid, zajos darabok nélkül): ['Rákóczi út', 'Szentkirályi utca', …]. */
  function along(coords) {
    const { names } = index();
    const runs = [];
    for (let i = 1; i < coords.length; i++) {
      const [x1, y1] = project(coords[i - 1][0], coords[i - 1][1]);
      const [x2, y2] = project(coords[i][0], coords[i][1]);
      const len = Math.hypot(x2 - x1, y2 - y1);
      if (!len) continue;
      const ux = (x2 - x1) / len, uy = (y2 - y1) / len;
      const n = Math.max(1, Math.ceil(len / 10));
      for (let k = 0; k < n; k++) {
        const t = (k + 0.5) / n, px = x1 + (x2 - x1) * t, py = y1 + (y2 - y1) * t;
        let best = null, bd = 18;
        for (const s of around(px, py, 18)) {
          if (Math.abs(s.ux * ux + s.uy * uy) < 0.7) continue;
          const d = segDist(px, py, s);
          if (d < bd) { bd = d; best = s; }
        }
        const name = best ? best.n : -1;
        const last = runs[runs.length - 1];
        if (last && last.n === name) last.len += len / n;
        else runs.push({ n: name, len: len / n });
      }
    }
    const total = runs.reduce((m, r) => m + r.len, 0);
    const minLen = Math.min(35, total / 3);
    const out = [];
    for (const r of runs) {
      if (r.n < 0 || r.len < minLen) continue;
      if (out.length && out[out.length - 1] === names[r.n]) continue;
      out.push(names[r.n]);
    }
    return out;
  }

  function geojson() {
    const { names, lines } = index();
    return fc(lines.map((l) => line(l.coords, { n: names[l.n], c: l.c })));
  }

  // ------------------------------------------------------------------ feliratrétegek

  /** A 'names' forrás feliratrétegei, útosztályonként egyre nagyobb nagyításnál. */
  function layers({ color = '#262626', halo = '#ffffff', visible = true } = {}) {
    const one = (id, filter, minzoom, font, size) => ({
      id, type: 'symbol', source: 'names', minzoom, filter,
      layout: {
        visibility: visible ? 'visible' : 'none',
        'symbol-placement': 'line',
        'text-field': ['get', 'n'],
        'text-font': [font],
        'text-size': size,
        'text-max-angle': 32,
        'text-padding': 6,
        'symbol-spacing': 320,
        'text-letter-spacing': 0.01,
        'symbol-sort-key': ['-', 10, ['get', 'c']],
      },
      paint: { 'text-color': color, 'text-halo-color': halo, 'text-halo-width': 1.8, 'text-halo-blur': 0.3 },
    });
    return [
      one('names-major', ['>=', ['get', 'c'], 3], 12.5, 'Noto Sans Medium',
        ['interpolate', ['linear'], ['zoom'], 12.5, 10.5, 15, 12.5, 18, 15]),
      one('names-mid', ['==', ['get', 'c'], 2], 13.8, 'Noto Sans Regular',
        ['interpolate', ['linear'], ['zoom'], 14, 10.5, 16, 12, 18, 14]),
      one('names-minor', ['==', ['get', 'c'], 1], 15, 'Noto Sans Regular',
        ['interpolate', ['linear'], ['zoom'], 15, 10.5, 17, 12, 18.5, 13.5]),
      one('names-service', ['==', ['get', 'c'], 0], 16.5, 'Noto Sans Italic',
        ['interpolate', ['linear'], ['zoom'], 16.5, 10.5, 18.5, 12.5]),
    ];
  }
  const LAYER_IDS = ['names-major', 'names-mid', 'names-minor', 'names-service'];

  /** Feliratok ki/be egy meglévő térképen (a rétegek a layers()-ből). */
  function setVisible(map, on) {
    for (const id of LAYER_IDS) if (map.getLayer(id)) map.setLayoutProperty(id, 'visibility', on ? 'visible' : 'none');
  }

  window.StreetNames = { GLYPHS, load, near, nameAt, along, geojson, layers, setVisible };
})();
