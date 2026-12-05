/* A berajzolt útvonal összevetése a valódi (GTFS) útvonallal. */
(function () {
  'use strict';

  const TOL = 30;   // ennyi méteren belül számít egy pont "a vonalon lévőnek"
  const STEP = 6;   // mintavételi lépésköz méterben
  const CELL = 40;  // térbeli index rácsmérete
  const PASS = 0.95; // ekkora eredménytől számít megtanultnak egy vonal
  const SAME_STREET = 35; // ennél közelebb futó két irány ugyanazon az utcán jár
  const MIN_ONEWAY = 60;  // ennél rövidebb eltérés (pl. megállóöböl) nem számít
  const MIN_DOT = 0.35;   // egyirányú szakaszon legfeljebb ~70°-kal térhet el a rajz iránya

  const project = window.projectMeters;
  const toXY = (line) => line.map((ll) => project(ll[0], ll[1]));

  /** Egyenletes mintavétel egy vonalon: [{x, y, ll}] */
  function densify(line) {
    const out = [];
    let prev = null;
    for (const ll of line) {
      const [x, y] = project(ll[0], ll[1]);
      if (!prev) { out.push({ x, y, ll }); prev = { x, y, ll }; continue; }
      const len = Math.hypot(x - prev.x, y - prev.y);
      const n = Math.max(1, Math.ceil(len / STEP));
      for (let k = 1; k <= n; k++) {
        const t = k / n;
        out.push({
          x: prev.x + (x - prev.x) * t,
          y: prev.y + (y - prev.y) * t,
          ll: [prev.ll[0] + (ll[0] - prev.ll[0]) * t, prev.ll[1] + (ll[1] - prev.ll[1]) * t],
        });
      }
      prev = { x, y, ll };
    }
    return out;
  }

  /** Haladási irány (egységvektor) minden mintapontban. */
  function headings(samples) {
    return samples.map((_, i) => {
      const a = samples[Math.max(0, i - 1)], b = samples[Math.min(samples.length - 1, i + 1)];
      const dx = b.x - a.x, dy = b.y - a.y, len = Math.hypot(dx, dy);
      return len ? [dx / len, dy / len] : [0, 0];
    });
  }

  class SegmentIndex {
    /** lines: [{ pts: [[x, y], ...], directed: [szakaszonként igaz, ha számít az iránya] }] */
    constructor(lines) {
      this.segs = [];
      this.cells = new Map();
      for (const { pts, directed = [] } of lines) {
        for (let i = 1; i < pts.length; i++) {
          const [x1, y1] = pts[i - 1], [x2, y2] = pts[i];
          const len = Math.hypot(x2 - x1, y2 - y1) || 1;
          const id = this.segs.length;
          this.segs.push({ x1, y1, x2, y2, ux: (x2 - x1) / len, uy: (y2 - y1) / len, directed: !!directed[i - 1] });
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

    /**
     * Van-e tol méteren belül szakasz. Ha a (hx, hy) irány meg van adva, az irányított
     * szakaszok közül csak az ezzel nagyjából egyező irányúak számítanak.
     */
    near(px, py, tol, hx, hy) {
      for (let gx = Math.floor((px - tol) / CELL); gx <= Math.floor((px + tol) / CELL); gx++) {
        for (let gy = Math.floor((py - tol) / CELL); gy <= Math.floor((py + tol) / CELL); gy++) {
          const c = this.cells.get(gx * 100000 + gy);
          if (!c) continue;
          for (const id of c) {
            const s = this.segs[id];
            if (hx !== undefined && s.directed && s.ux * hx + s.uy * hy < MIN_DOT) continue;
            const dx = s.x2 - s.x1, dy = s.y2 - s.y1, l2 = dx * dx + dy * dy;
            const t = l2 === 0 ? 0 : Math.max(0, Math.min(1, ((px - s.x1) * dx + (py - s.y1) * dy) / l2));
            if (Math.hypot(px - s.x1 - t * dx, py - s.y1 - t * dy) <= tol) return true;
          }
        }
      }
      return false;
    }
  }

  /** Azonos állapotú egymást követő mintapontokból vonaldarabok. */
  function runs(samples, flags, wanted) {
    const out = [];
    let cur = null;
    for (let i = 0; i < samples.length; i++) {
      if (flags[i] === wanted) {
        if (!cur) cur = i > 0 ? [samples[i - 1].ll] : [];
        cur.push(samples[i].ll);
      } else if (cur) {
        cur.push(samples[i].ll);
        out.push(cur);
        cur = null;
      }
    }
    if (cur && cur.length > 1) out.push(cur);
    return out;
  }

  const count = (flags, wanted = true) => flags.reduce((n, f) => n + (f === wanted ? 1 : 0), 0);

  function lineLength(line) {
    let m = 0;
    for (let i = 1; i < line.length; i++) {
      const [x1, y1] = project(line[i - 1][0], line[i - 1][1]);
      const [x2, y2] = project(line[i][0], line[i][1]);
      m += Math.hypot(x2 - x1, y2 - y1);
    }
    return m;
  }

  /** Mintapontonként: igaz, ha itt a másik irány nem ugyanazon az utcán jár (egyirányú szakasz). */
  function onewayFlags(samples, otherShape) {
    if (!otherShape) return samples.map(() => false);
    const other = new SegmentIndex([{ pts: toXY(otherShape) }]);
    const flags = samples.map((p) => !other.near(p.x, p.y, SAME_STREET));
    // A rövid eltéréseket (megállóöböl, kis kitérő) nem tekintjük egyirányú szakasznak.
    for (let i = 0; i < flags.length;) {
      if (!flags[i]) { i++; continue; }
      let j = i, len = 0;
      while (j + 1 < flags.length && flags[j + 1]) { len += Math.hypot(samples[j + 1].x - samples[j].x, samples[j + 1].y - samples[j].y); j++; }
      if (len < MIN_ONEWAY) for (let k = i; k <= j; k++) flags[k] = false;
      i = j + 1;
    }
    return flags;
  }

  /** Irányonként azok a szakaszok, ahol a másik irány nem ugyanazon az utcán jár (haladási sorrendben). */
  function oneWaySections(shapes) {
    if (shapes.length < 2) return [];
    return shapes.flatMap((shape, d) => {
      const samples = densify(shape);
      return runs(samples, onewayFlags(samples, shapes[1 - d]), true);
    });
  }

  /**
   * userLines: a felhasználó vonalai ([[lon, lat], ...] tömbök, rajzolási sorrendben)
   * shapes: a vonal két irányának útvonala
   * mode: 'both' – mindkét irányt be kell rajzolni; 'one' – elég az egyik
   *
   * Ahol a két irány ugyanazon az utcán jár, a rajz iránya mindegy. Egyirányú
   * szakaszon a rajznak a troli haladási irányába kell mennie.
   */
  function grade(userLines, shapes, mode) {
    const dirSamples = shapes.map(densify);
    const dirOneway = dirSamples.map((s, d) => onewayFlags(s, shapes[1 - d]));
    const dirHeading = dirSamples.map(headings);

    const userIdx = new SegmentIndex(userLines.map((l) => ({ pts: toXY(l), directed: l.map(() => true) })));
    const truthIdx = new SegmentIndex(dirSamples.map((s, d) => ({
      pts: s.map((p) => [p.x, p.y]),
      directed: s.slice(1).map((_, i) => dirOneway[d][i] && dirOneway[d][i + 1]),
    })));

    const dirCovered = dirSamples.map((s, d) => s.map((p, i) => (dirOneway[d][i]
      ? userIdx.near(p.x, p.y, TOL, dirHeading[d][i][0], dirHeading[d][i][1])
      : userIdx.near(p.x, p.y, TOL))));
    const dirRecall = dirCovered.map((c, i) => count(c) / dirSamples[i].length);

    let recall, checkedDirs;
    if (mode === 'one') {
      const best = dirRecall.indexOf(Math.max(...dirRecall));
      recall = dirRecall[best];
      checkedDirs = [best];
    } else {
      const total = dirSamples.reduce((n, s) => n + s.length, 0);
      recall = dirCovered.reduce((n, c) => n + count(c), 0) / total;
      checkedDirs = shapes.map((_, i) => i);
    }

    // A rajz pontjai: 'ok' – a vonalon; 'reverse' – egyirányú szakaszon, de szembe; 'wrong' – nem a vonalon.
    const userSamples = userLines.map(densify);
    const userStatus = userSamples.map((s) => {
      const h = headings(s);
      return s.map((p, i) => (truthIdx.near(p.x, p.y, TOL, h[i][0], h[i][1]) ? 'ok'
        : truthIdx.near(p.x, p.y, TOL) ? 'reverse' : 'wrong'));
    });
    const userTotal = userSamples.reduce((n, s) => n + s.length, 0);
    const share = (st) => (userTotal ? userStatus.reduce((n, f) => n + count(f, st), 0) / userTotal : 0);
    const precision = share('ok');

    // A kijelzett (egész százalékra kerekített) értékekkel egyezően döntünk.
    // A recallOk / precisionOk csak azt mutatja, melyik részen kell még javítani.
    const recallOk = Math.round(recall * 100) >= PASS * 100;
    const precisionOk = Math.round(precision * 100) >= PASS * 100;
    const score = Math.round((recall + precision > 0 ? (2 * recall * precision) / (recall + precision) : 0) * 100);
    const userRuns = (st) => userSamples.flatMap((s, i) => runs(s, userStatus[i], st));

    return {
      recall,
      precision,
      reverseShare: share('reverse'),
      score,
      recallOk,
      precisionOk,
      passed: score >= PASS * 100,
      ok: userRuns('ok'),
      wrong: userRuns('wrong'),
      reverse: userRuns('reverse'),
      missed: checkedDirs.flatMap((d) => runs(dirSamples[d], dirCovered[d], false)),
    };
  }

  window.Grader = { grade, oneWaySections, lineLength, TOL, PASS };
})();
