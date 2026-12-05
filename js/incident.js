/* Lezárás (akadály): a lezárt hely geometriája és az érintett vonalak a GTFS-útvonalakból (terelés). */
(function () {
  'use strict';

  const STEP = 8;         // mintavételi lépésköz az útvonalakon (méter)
  const ALONG = 24;       // ennyi méteren belül fut a vonal a lezárt úton
  const MIN_DOT = 0.8;    // és nagyjából vele párhuzamosan (~37°-on belül), nem csak keresztezi
  const MIN_RUN = 150;    // legalább ennyi métert (rövid hídnál a fele hosszát) halad rajta
  const AREA_MIN = 250;   // területnél ennyi métert halad a területen belül
  const AREA_EDGE = 40;   // a határon futó főutat (pl. Budaörsi út) nem számítjuk a területhez
  const STOP_TOL = 45;    // ilyen közel lévő megálló kimarad
  const NEAR = 700;       // a közelben járó, nem érintett vonalak (utasok átirányításához)
  const CELL = 60;

  const project = window.projectMeters;
  const KX = Math.cos(47.5 * Math.PI / 180) * 111320, KY = 110540; // méter / fok (mint a network.js-ben)

  /** Egyenletes mintavétel: [{ x, y, hx, hy }] (hx, hy: haladási irány). */
  function samples(shape) {
    const out = [];
    for (let i = 1; i < shape.length; i++) {
      const [x1, y1] = project(shape[i - 1][0], shape[i - 1][1]);
      const [x2, y2] = project(shape[i][0], shape[i][1]);
      const len = Math.hypot(x2 - x1, y2 - y1);
      if (!len) continue;
      const n = Math.max(1, Math.ceil(len / STEP));
      for (let k = 0; k < n; k++) {
        const t = (k + 0.5) / n;
        out.push({ x: x1 + (x2 - x1) * t, y: y1 + (y2 - y1) * t, hx: (x2 - x1) / len, hy: (y2 - y1) / len, len: len / n });
      }
    }
    return out;
  }

  function segDist(px, py, s) {
    const dx = s.x2 - s.x1, dy = s.y2 - s.y1, l2 = dx * dx + dy * dy;
    const t = l2 === 0 ? 0 : Math.max(0, Math.min(1, ((px - s.x1) * dx + (py - s.y1) * dy) / l2));
    return Math.hypot(px - s.x1 - t * dx, py - s.y1 - t * dy);
  }

  /** Szakaszok rácsindexszel: a legközelebbi szakasz távolsága és iránya. */
  class Segments {
    constructor(lines) {
      this.segs = [];
      this.cells = new Map();
      this.length = 0;
      for (const l of lines) {
        const pts = l.map((ll) => project(ll[0], ll[1]));
        for (let i = 1; i < pts.length; i++) {
          const [x1, y1] = pts[i - 1], [x2, y2] = pts[i];
          const len = Math.hypot(x2 - x1, y2 - y1) || 1;
          this.length += len;
          const id = this.segs.length;
          this.segs.push({ x1, y1, x2, y2, ux: (x2 - x1) / len, uy: (y2 - y1) / len });
          for (let gx = Math.floor(Math.min(x1, x2) / CELL); gx <= Math.floor(Math.max(x1, x2) / CELL); gx++) {
            for (let gy = Math.floor(Math.min(y1, y2) / CELL); gy <= Math.floor(Math.max(y1, y2) / CELL); gy++) {
              const key = gx * 100000 + gy;
              let c = this.cells.get(key);
              if (!c) this.cells.set(key, c = []);
              c.push(id);
            }
          }
        }
      }
    }

    /** A tol méteren belüli legközelebbi szakasz: { d, s } vagy null. */
    nearest(px, py, tol) {
      let best = null;
      for (let gx = Math.floor((px - tol) / CELL); gx <= Math.floor((px + tol) / CELL); gx++) {
        for (let gy = Math.floor((py - tol) / CELL); gy <= Math.floor((py + tol) / CELL); gy++) {
          const c = this.cells.get(gx * 100000 + gy);
          if (!c) continue;
          for (const id of c) {
            const s = this.segs[id], d = segDist(px, py, s);
            if (d <= tol && (!best || d < best.d)) best = { d, s };
          }
        }
      }
      return best;
    }

    /** Távolság a legközelebbi szakasztól (index nélkül, bármekkora távolságra). */
    distance(px, py) {
      let best = Infinity;
      for (const s of this.segs) best = Math.min(best, segDist(px, py, s));
      return best;
    }
  }

  function insidePolygon(px, py, ring) {
    let inside = false;
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const [xi, yi] = ring[i], [xj, yj] = ring[j];
      if ((yi > py) !== (yj > py) && px < ((xj - xi) * (py - yi)) / (yj - yi) + xi) inside = !inside;
    }
    return inside;
  }

  /**
   * A lezárás előkészítése. inc.kind:
   *  'section'  – lezárt útszakasz (inc.lines), a vonal akkor érintett, ha végighalad rajta;
   *  'junction' – lezárt csomópont (inc.point, inc.radius), ha áthalad rajta;
   *  'area'     – lezárt terület (inc.polygon), ha a területen belül közlekedik.
   */
  function prepare(inc) {
    if (inc._geo) return inc._geo;
    const geo = { kind: inc.kind };
    let pts;
    if (inc.kind === 'section') {
      geo.segs = new Segments(inc.lines);
      // inc.minRun: a rajzolt lezárásnál rövidebb közös szakasz is elég (terelés);
      // inc.oneway: csak a rajzolás irányában haladó forgalom elől van lezárva.
      geo.minRun = Math.min(inc.minRun != null ? inc.minRun : MIN_RUN, geo.segs.length / 2);
      geo.oneway = !!inc.oneway;
      pts = inc.lines.flat();
    } else if (inc.kind === 'junction') {
      geo.center = project(inc.point[0], inc.point[1]);
      geo.radius = inc.radius || 40;
      pts = [inc.point];
    } else {
      geo.ring = inc.polygon.map((ll) => project(ll[0], ll[1]));
      geo.edge = new Segments([[...inc.polygon, inc.polygon[0]]]);
      pts = inc.polygon;
    }
    const xy = pts.map((ll) => project(ll[0], ll[1]));
    geo.bbox = [Math.min(...xy.map((p) => p[0])), Math.min(...xy.map((p) => p[1])),
      Math.max(...xy.map((p) => p[0])), Math.max(...xy.map((p) => p[1]))];
    return (inc._geo = geo);
  }

  function distanceXY(geo, px, py) {
    if (geo.kind === 'section') return geo.segs.distance(px, py);
    if (geo.kind === 'junction') return Math.max(0, Math.hypot(px - geo.center[0], py - geo.center[1]) - geo.radius);
    return insidePolygon(px, py, geo.ring) ? 0 : geo.edge.distance(px, py);
  }

  /** A pont távolsága a lezárt helytől méterben (0, ha rajta / benne van). */
  function distance(inc, lon, lat) {
    const [px, py] = project(lon, lat);
    return distanceXY(prepare(inc), px, py);
  }

  /** Mintapontonként: igaz, ha a vonal itt a lezárt helyen halad. */
  function hits(geo, pts) {
    if (geo.kind === 'section') {
      return pts.map((p) => {
        const n = geo.segs.nearest(p.x, p.y, ALONG);
        if (!n) return false;
        const dot = n.s.ux * p.hx + n.s.uy * p.hy;
        return (geo.oneway ? dot : Math.abs(dot)) >= MIN_DOT;
      });
    }
    if (geo.kind === 'junction') {
      return pts.map((p) => Math.hypot(p.x - geo.center[0], p.y - geo.center[1]) <= geo.radius);
    }
    return pts.map((p) => insidePolygon(p.x, p.y, geo.ring) && !geo.edge.nearest(p.x, p.y, AREA_EDGE));
  }

  function enough(geo, pts, flags) {
    let m = 0;
    for (let i = 0; i < pts.length; i++) if (flags[i]) m += pts[i].len;
    return geo.kind === 'section' ? m >= geo.minRun : geo.kind === 'junction' ? m > 0 : m >= AREA_MIN;
  }

  function stopHit(geo, p) {
    const [x, y] = project(p[0], p[1]);
    if (geo.kind === 'section') return !!geo.segs.nearest(x, y, STOP_TOL);
    if (geo.kind === 'junction') return Math.hypot(x - geo.center[0], y - geo.center[1]) <= geo.radius + STOP_TOL;
    return insidePolygon(x, y, geo.ring);
  }

  const sampleCache = new WeakMap();
  function dirSamples(d) {
    if (!sampleCache.has(d)) sampleCache.set(d, samples(d.shape));
    return sampleCache.get(d);
  }

  /**
   * Az érintett vonalak a vonalak eredeti sorrendjében: [{ route, dirs: [irányindexek],
   * stops: [kimaradó megállók: { name, p }], terminus: [a lezárt helyen lévő végállomások neve] }].
   */
  function affected(inc, routes) {
    const geo = prepare(inc);
    const out = [];
    for (const route of routes) {
      const dirs = [];
      const stops = new Map(), terminus = new Set();
      route.directions.forEach((d, i) => {
        const pts = dirSamples(d);
        if (!enough(geo, pts, hits(geo, pts))) return;
        dirs.push(i);
        d.stops.forEach((s, k) => {
          if (!stopHit(geo, s.p)) return;
          stops.set(`${s.name}|${s.p.join()}`, s);
          if (k === 0 || k === d.stops.length - 1) terminus.add(s.name);
        });
      });
      if (dirs.length) out.push({ route, dirs, stops: [...stops.values()], terminus: [...terminus] });
    }
    return out;
  }

  /** A lezárt hely rajzolható alakja: vonalak (útszakasz) vagy sokszög (csomópont, terület). */
  function shape(inc) {
    if (inc.kind === 'section') return { lines: inc.lines };
    if (inc.kind === 'area') return { polygon: [...inc.polygon, inc.polygon[0]] };
    // Csomópont: kör a sugárral (méterből fokba átszámítva).
    const [lon, lat] = inc.point, r = inc.radius || 40;
    const ring = [];
    for (let k = 0; k <= 32; k++) {
      const a = (k / 32) * 2 * Math.PI;
      ring.push([lon + (r * Math.cos(a)) / KX, lat + (r * Math.sin(a)) / KY]);
    }
    return { polygon: ring };
  }

  /** A lezárt hely közepe (a felirathoz) és befoglaló téglalapja [[ny, d], [k, é]]. */
  function extent(inc) {
    const s = shape(inc), pts = s.lines ? s.lines.flat() : s.polygon;
    let w = 180, so = 90, e = -180, n = -90;
    for (const [x, y] of pts) { w = Math.min(w, x); e = Math.max(e, x); so = Math.min(so, y); n = Math.max(n, y); }
    // Szakasznál a felirat a leghosszabb darab felezőpontjára kerül, nem a befoglaló téglalap közepére
    // (egy kanyargó utcánál az messze lehet az úttól).
    let center = inc.point || [(w + e) / 2, (so + n) / 2];
    if (s.lines) {
      const len = (l) => l.slice(1).reduce((m, p, i) => m + Math.hypot((p[0] - l[i][0]) * KX, (p[1] - l[i][1]) * KY), 0);
      const l = s.lines.reduce((a, b) => (len(b) > len(a) ? b : a));
      let rest = len(l) / 2;
      for (let i = 1; i < l.length; i++) {
        const d = Math.hypot((l[i][0] - l[i - 1][0]) * KX, (l[i][1] - l[i - 1][1]) * KY);
        if (d >= rest) {
          const t = d ? rest / d : 0;
          center = [l[i - 1][0] + (l[i][0] - l[i - 1][0]) * t, l[i - 1][1] + (l[i][1] - l[i - 1][1]) * t];
          break;
        }
        rest -= d;
      }
    }
    return { center, bounds: [[w, so], [e, n]] };
  }

  /** A lezárt hely közelében (NEAR méteren belül) közlekedő, de nem érintett vonalak. */
  function nearby(inc, routes, exclude) {
    const geo = prepare(inc), [x0, y0, x1, y1] = geo.bbox;
    const near = (p) => p.x > x0 - NEAR && p.x < x1 + NEAR && p.y > y0 - NEAR && p.y < y1 + NEAR
      && distanceXY(geo, p.x, p.y) <= NEAR;
    return routes.filter((r) => !exclude.has(r) && r.directions.some((d) => {
      const pts = dirSamples(d);
      for (let i = 0; i < pts.length; i += 6) if (near(pts[i])) return true;
      return false;
    }));
  }

  /** Egy irány mintapontjai, és hogy közülük melyik halad a lezárt helyen: { pts, flags }. */
  function along(inc, d) {
    const pts = dirSamples(d);
    return { pts, flags: hits(prepare(inc), pts) };
  }

  window.Incident = { prepare, distance, affected, nearby, shape, extent, Segments, samples, along, dirSamples };
})();
