/* Utcahálózat: dekódolás, térképi rétegek, útkeresés az utcákon (A*). */
(function () {
  'use strict';

  // Helyi síkvetület Budapestre (méterben) – a távolságszámításhoz elég pontos.
  const KX = Math.cos(47.5 * Math.PI / 180) * 111320;
  const KY = 110540;
  const project = (lon, lat) => [(lon - 19) * KX, (lat - 47) * KY];

  function decodeLine(flat, net) {
    const out = [];
    for (let i = 0; i < flat.length; i += 2) {
      out.push([net.origin[0] + flat[i] / net.scale, net.origin[1] + flat[i + 1] / net.scale]);
    }
    return out;
  }

  class MinHeap {
    constructor() { this.ids = []; this.keys = []; }
    get size() { return this.ids.length; }
    push(id, key) {
      const ids = this.ids, keys = this.keys;
      let i = ids.length;
      ids.push(id); keys.push(key);
      while (i > 0) {
        const p = (i - 1) >> 1;
        if (keys[p] <= key) break;
        ids[i] = ids[p]; keys[i] = keys[p]; i = p;
      }
      ids[i] = id; keys[i] = key;
    }
    pop() {
      const ids = this.ids, keys = this.keys;
      const top = ids[0];
      const lastId = ids.pop(), lastKey = keys.pop();
      const n = ids.length;
      if (n > 0) {
        let i = 0;
        for (;;) {
          let c = 2 * i + 1;
          if (c >= n) break;
          if (c + 1 < n && keys[c + 1] < keys[c]) c++;
          if (keys[c] >= lastKey) break;
          ids[i] = ids[c]; keys[i] = keys[c]; i = c;
        }
        ids[i] = lastId; keys[i] = lastKey;
      }
      return top;
    }
  }

  class StreetGraph {
    constructor(net) {
      this.net = net;
      const raw = net.nodes, n = raw.length >> 1;
      this.n = n;
      const lon = this.lon = new Float64Array(n), lat = this.lat = new Float64Array(n);
      const x = this.x = new Float64Array(n), y = this.y = new Float64Array(n);
      for (let i = 0; i < n; i++) {
        lon[i] = net.origin[0] + raw[2 * i] / net.scale;
        lat[i] = net.origin[1] + raw[2 * i + 1] / net.scale;
        [x[i], y[i]] = project(lon[i], lat[i]);
      }

      // Szomszédsági lista (CSR). A kiszolgáló utakat (0. osztály) az útkeresés kerüli.
      const deg = new Int32Array(n);
      for (const w of net.ways) for (let k = 2; k < w.length; k++) { deg[w[k - 1]]++; deg[w[k]]++; }
      const off = this.off = new Int32Array(n + 1);
      for (let i = 0; i < n; i++) off[i + 1] = off[i] + deg[i];
      const adj = this.adj = new Int32Array(off[n]);
      const wt = this.wt = new Float32Array(off[n]);
      const fill = off.slice(0, n);
      for (const w of net.ways) {
        const penalty = w[0] === 0 ? 1.5 : 1;
        for (let k = 2; k < w.length; k++) {
          const a = w[k - 1], b = w[k];
          const d = Math.hypot(x[a] - x[b], y[a] - y[b]) * penalty;
          adj[fill[a]] = b; wt[fill[a]++] = d;
          adj[fill[b]] = a; wt[fill[b]++] = d;
        }
      }

      this.cell = 80;
      this.grid = new Map();
      for (let i = 0; i < n; i++) {
        const key = this._key(Math.floor(x[i] / this.cell), Math.floor(y[i] / this.cell));
        let bucket = this.grid.get(key);
        if (!bucket) this.grid.set(key, bucket = []);
        bucket.push(i);
      }

      this.g = new Float64Array(n);
      this.prev = new Int32Array(n);
      this.seen = new Uint32Array(n);
      this.done = new Uint32Array(n);
      this.stamp = 0;
    }

    _key(gx, gy) { return gx * 100000 + gy; }

    ll(i) { return [this.lon[i], this.lat[i]]; }

    /** A ponthoz legközelebbi csomópont maxDist méteren belül, vagy -1. */
    nearest(lon, lat, maxDist) {
      const [px, py] = project(lon, lat);
      const r = Math.ceil(maxDist / this.cell);
      const cx = Math.floor(px / this.cell), cy = Math.floor(py / this.cell);
      let best = -1, bestD = maxDist;
      for (let gx = cx - r; gx <= cx + r; gx++) {
        for (let gy = cy - r; gy <= cy + r; gy++) {
          const bucket = this.grid.get(this._key(gx, gy));
          if (!bucket) continue;
          for (const i of bucket) {
            const d = Math.hypot(this.x[i] - px, this.y[i] - py);
            if (d < bestD) { bestD = d; best = i; }
          }
        }
      }
      return best;
    }

    /** Legrövidebb út két csomópont között az utcákon: csomópontindexek tömbje, vagy null. */
    route(a, b) {
      if (a === b) return [a];
      if (++this.stamp === 0xffffffff) { this.seen.fill(0); this.done.fill(0); this.stamp = 1; }
      const st = this.stamp;
      const { x, y, off, adj, wt, g, prev, seen, done } = this;
      const tx = x[b], ty = y[b];
      const heap = new MinHeap();
      g[a] = 0; prev[a] = -1; seen[a] = st;
      heap.push(a, Math.hypot(x[a] - tx, y[a] - ty));
      let expanded = 0;
      while (heap.size) {
        const u = heap.pop();
        if (done[u] === st) continue;
        done[u] = st;
        if (u === b) break;
        if (++expanded > 250000) return null;
        for (let e = off[u]; e < off[u + 1]; e++) {
          const v = adj[e];
          if (done[v] === st) continue;
          const nd = g[u] + wt[e];
          if (seen[v] !== st || nd < g[v]) {
            seen[v] = st; g[v] = nd; prev[v] = u;
            heap.push(v, nd + Math.hypot(x[v] - tx, y[v] - ty));
          }
        }
      }
      if (done[b] !== st) return null;
      const path = [];
      for (let v = b; v !== -1; v = prev[v]) path.push(v);
      return path.reverse();
    }

    roadsGeoJSON() {
      const features = this.net.ways.map((w) => ({
        type: 'Feature',
        properties: { c: w[0] },
        geometry: { type: 'LineString', coordinates: w.slice(1).map((i) => [this.lon[i], this.lat[i]]) },
      }));
      return { type: 'FeatureCollection', features };
    }

    waterGeoJSON() {
      return {
        type: 'FeatureCollection',
        features: this.net.water.map((rings) => ({
          type: 'Feature', properties: {},
          geometry: { type: 'Polygon', coordinates: rings.map((r) => decodeLine(r, this.net)) },
        })),
      };
    }

    railGeoJSON() {
      return {
        type: 'FeatureCollection',
        features: this.net.rail.map((l) => ({
          type: 'Feature', properties: {},
          geometry: { type: 'LineString', coordinates: decodeLine(l, this.net) },
        })),
      };
    }
  }

  window.StreetGraph = StreetGraph;
  window.projectMeters = project;
})();
