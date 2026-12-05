/* Közös alaptérkép: felirat nélküli utcák, Duna, vasút – és a MapLibre-térkép létrehozása. */
(function () {
  'use strict';

  const COLORS = {
    paper: '#ffffff',
    ink: '#000000',
    water: '#dfe9f0',
    waterEdge: '#8ea9ba',
    rail: '#9a9a9a',
  };

  // Utak szélessége osztályonként: [zoom, kontúr (teljes szélesség), fehér kitöltés].
  // 0 = kiszolgáló út, 1 = kis utca, 2 = gyűjtőút, 3 = mellékút, 4 = főút, 5 = gyorsforgalmi.
  const ROAD_WIDTHS = {
    0: [[13.5, 0, 0], [14.5, 0.6, 0], [15.5, 2, 0.8], [17, 5, 3.4], [18.5, 9, 7]],
    1: [[11, 0.3, 0], [13, 0.8, 0], [14, 1.7, 0.4], [15, 4, 2.5], [17, 10.5, 8], [18.5, 19, 16]],
    2: [[11, 1.0, 0], [13, 2.8, 1.2], [15, 6.8, 4.8], [17, 16, 13], [18.5, 28, 24.5]],
    3: [[11, 1.8, 0.6], [13, 4.2, 2.4], [15, 8.8, 6.4], [17, 20, 16.5], [18.5, 35, 31]],
    4: [[11, 2.6, 1.2], [13, 5.6, 3.6], [15, 11, 8.4], [17, 25, 21], [18.5, 44, 39]],
    5: [[11, 3.0, 1.6], [13, 6.4, 4.4], [15, 12.5, 9.8], [17, 28, 24], [18.5, 50, 44]],
  };

  function zoomWidth(...stops) {
    return ['interpolate', ['exponential', 1.3], ['zoom'], ...stops];
  }

  function widthExpr(cls, idx) {
    const stops = [];
    for (const st of ROAD_WIDTHS[cls]) stops.push(st[0], st[idx]);
    return zoomWidth(...stops);
  }

  const round = { 'line-cap': 'round', 'line-join': 'round' };

  function baseLayers() {
    const classes = [0, 1, 2, 3, 4, 5];
    return [
      { id: 'paper', type: 'background', paint: { 'background-color': COLORS.paper } },
      { id: 'water', type: 'fill', source: 'water', paint: { 'fill-color': COLORS.water } },
      { id: 'water-edge', type: 'line', source: 'water', paint: { 'line-color': COLORS.waterEdge, 'line-width': zoomWidth(11, 0.5, 16, 1.2) } },
      { id: 'rail', type: 'line', source: 'rail', layout: round, paint: { 'line-color': COLORS.rail, 'line-width': zoomWidth(11, 0.6, 15, 1.4, 18, 2.6) } },
      // Először minden út fekete kontúrja, utána a fehér kitöltések: így a kereszteződések összeolvadnak.
      ...classes.map((c) => ({
        id: `road-casing-${c}`, type: 'line', source: 'roads', filter: ['==', ['get', 'c'], c],
        minzoom: c === 0 ? 13.5 : 0, layout: round,
        paint: { 'line-color': COLORS.ink, 'line-width': widthExpr(c, 1) },
      })),
      ...classes.map((c) => ({
        id: `road-fill-${c}`, type: 'line', source: 'roads', filter: ['==', ['get', 'c'], c],
        minzoom: c === 0 ? 15 : c === 1 ? 13.5 : c === 2 ? 12 : 0, layout: round,
        paint: { 'line-color': COLORS.paper, 'line-width': widthExpr(c, 2) },
      })),
    ];
  }

  /**
   * A térkép az alaprétegekkel, fölöttük a megadott saját forrásokkal és rétegekkel.
   * bounds: a kezdeti nézet; a térkép a hálózat keretén (net.bbox) túl nem mozdítható.
   */
  function create({ container, net, graph, bounds, sources, layers, glyphs }) {
    const style = {
      version: 8,
      // Betűkészlet csak az utcanevekhez kell (terelés, vaktérképen a kapcsolóval).
      ...(glyphs ? { glyphs } : {}),
      sources: {
        roads: { type: 'geojson', data: graph.roadsGeoJSON(), tolerance: 0.3 },
        water: { type: 'geojson', data: graph.waterGeoJSON() },
        rail: { type: 'geojson', data: graph.railGeoJSON() },
        ...sources,
      },
      layers: [...baseLayers(), ...layers],
    };
    const [bw, bs, be, bn] = net.bbox;
    const map = new maplibregl.Map({
      container,
      style,
      bounds,
      fitBoundsOptions: { padding: 30 },
      // Pontosan az adatok kerete: ráhagyással kizoomolva üres sáv látszana a szélén.
      maxBounds: [[bw, bs], [be, bn]],
      minZoom: 9.5,
      maxZoom: 18.5,
      dragRotate: false,
      pitchWithRotate: false,
      doubleClickZoom: false,
      attributionControl: false,
      renderWorldCopies: false,
    });
    map.touchZoomRotate.disableRotation();
    map.keyboard.disableRotation();
    map.addControl(new maplibregl.NavigationControl({ showCompass: false }), 'top-right');

    // A tároló méretét magunk is figyeljük: háttérfülön induló oldalnál a térkép
    // kezdeti mérete hibás lehet, és a MapLibre ezt nem mindig veszi észre.
    let userMoved = false;
    map.on('movestart', (e) => { if (e.originalEvent) userMoved = true; });
    new ResizeObserver(() => {
      const el = map.getContainer(), canvas = map.getCanvas();
      if (Math.abs(el.clientWidth - canvas.clientWidth) < 1 && Math.abs(el.clientHeight - canvas.clientHeight) < 1) return;
      map.resize();
      if (!userMoved) map.fitBounds(bounds, { padding: 30, duration: 0 });
    }).observe(map.getContainer());

    return map;
  }

  window.BaseMap = { COLORS, zoomWidth, create };
})();
