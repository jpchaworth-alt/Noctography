/* Noctography surfaces: trees, buildings and fine terrain for Scout HD, from every open source that
   can be read from a web page, plus a proxy route for the ones that cannot.

   Scout HD hands over the inner ring as a Web Mercator pixel grid (ctx). Each source answers with
   heights on that same grid:
     surface  ground plus everything on it (canopy, roofs), metres
     terrain  bare ground, metres
   Either may be missing. A source is picked by the first coverage box that holds the pin; global
   overlays (tree height, OSM buildings) then fill in wherever the national source had nothing.

   Config (NoctoSurfaces.config):
     proxy     base URL of the Noctography worker, for sources that refuse browser requests
     tokens    { dk: '...' } for Dataforsyningen (free account)
*/
(function(){
if (window.NoctoSurfaces) return;

const CFG = { proxy: 'https://noctography-terrain.jpchaworth.workers.dev', lidar: 'https://noctography-lidar.jpchaworth.workers.dev', tokens: { dk: '251aec5fc0af6b1a4dfc455a93535553', fi: '65ae9793-25d9-4b89-8944-2605e4945b0f' } };
const D2R = Math.PI / 180, R2D = 180 / Math.PI, MR = 6378137;
const C3857 = 'http://www.opengis.net/def/crs/EPSG/0/3857';

/* ---------------- GeoTIFF ---------------- */
let GTp = null;
function GT(){ return GTp || (GTp = import('https://cdn.jsdelivr.net/npm/geotiff@2.1.3/+esm')); }
/* Every answer is kept in the browser's cache for the offline store (see offline in the HD file);
   a cached answer is used first, so a saved location opens with no signal. */
const CACHE = 'noctography-scout-v1';
/* o, optionally: signal, to cancel it; head(), told when the answer starts, which refuses it by returning
   false (the other of two routes got there first); got(bytes), told how much came */
async function fetchBuf(url, ms, o){
  const O = window.NoctoOffline, sig = o && o.signal;
  if (sig && sig.aborted) return null;
  if (O) { const hit = await O.get(url); if (hit) return o && o.head && o.head() === false ? null : hit; }
  const ac = new AbortController(), t = setTimeout(() => ac.abort(), ms || 30000), off = () => ac.abort();
  if (sig) sig.addEventListener('abort', off);
  try {
    const r = await fetch(url, { signal: ac.signal }); if (!r.ok) return null;
    if (o && o.head && o.head() === false) { ac.abort(); return null; }
    const buf = await r.arrayBuffer();
    if (O) O.put(url, buf);
    if (o && o.got) o.got(buf.byteLength);
    return buf;
  }
  catch (e) { return null; } finally { clearTimeout(t); if (sig) sig.removeEventListener('abort', off); }
}
/* WCS answers are sometimes a multipart body with the GML description first: find the TIFF in it */
function tiffStart(buf){
  const u = new Uint8Array(buf);
  for (let i = 0; i < Math.min(u.length - 4, 65536); i++) {
    if ((u[i] === 73 && u[i + 1] === 73 && u[i + 2] === 42 && u[i + 3] === 0) || (u[i] === 77 && u[i + 1] === 77 && u[i + 2] === 0 && u[i + 3] === 42)) return i;
  }
  return -1;
}
async function decodeTiff(buf){
  if (!buf) return null;
  const at = tiffStart(buf); if (at < 0) return null;
  const G = await GT();
  const tif = await G.fromArrayBuffer(at ? buf.slice(at) : buf);
  const img = await tif.getImage();
  const r = await img.readRasters({ interleave: false });
  /* where the picture says it is, when it says: [west, south, east, north] in its own coordinates */
  let box = null;
  try { const g = img.getBoundingBox(); if (g && g.length === 4 && g.every(Number.isFinite) && g[2] > g[0] && g[3] > g[1]) box = g; } catch (e) {}
  return { W: img.getWidth(), H: img.getHeight(), data: r[0], nodata: img.getGDALNoData(), box };
}
function clean(t, lo, hi){
  if (!t) return null;
  const out = new Float32Array(t.W * t.H), nd = t.nodata;
  for (let i = 0; i < out.length; i++) {
    const v = t.data[i];
    out[i] = (v === nd || !(v > (lo == null ? -500 : lo) && v < (hi == null ? 9000 : hi))) ? NaN : v;
  }
  return { W: t.W, H: t.H, data: out, box: t.box || null };
}

/* ---------------- projections ---------------- */
/* Swiss LV95, swisstopo's approximate formulas: about a metre, which is under a pixel here */
function lv95(lat, lon){
  const p = (lat * 3600 - 169028.66) / 10000, l = (lon * 3600 - 26782.5) / 10000;
  return [2600072.37 + 211455.93 * l - 10938.51 * l * p - 0.36 * l * p * p - 44.54 * l * l * l,
          1200147.07 + 308807.95 * p + 3745.25 * l * l + 76.63 * p * p - 194.56 * l * l * p + 119.79 * p * p * p];
}
/* Transverse Mercator on GRS80 (Snyder), for NZTM and UTM grids */
function tm(lon0, k0, FE, FN){
  const a = 6378137, f = 1 / 298.257222101, e2 = f * (2 - f), ep2 = e2 / (1 - e2);
  const M = ph => a * ((1 - e2 / 4 - 3 * e2 * e2 / 64 - 5 * e2 ** 3 / 256) * ph - (3 * e2 / 8 + 3 * e2 * e2 / 32 + 45 * e2 ** 3 / 1024) * Math.sin(2 * ph)
    + (15 * e2 * e2 / 256 + 45 * e2 ** 3 / 1024) * Math.sin(4 * ph) - (35 * e2 ** 3 / 3072) * Math.sin(6 * ph));
  return (lat, lon) => {
    const ph = lat * D2R, N = a / Math.sqrt(1 - e2 * Math.sin(ph) ** 2), T = Math.tan(ph) ** 2, C = ep2 * Math.cos(ph) ** 2;
    const A = (lon - lon0) * D2R * Math.cos(ph);
    const x = k0 * N * (A + (1 - T + C) * A ** 3 / 6 + (5 - 18 * T + T * T + 72 * C - 58 * ep2) * A ** 5 / 120);
    const y = k0 * (M(ph) + N * Math.tan(ph) * (A * A / 2 + (5 - T + 9 * C + 4 * C * C) * A ** 4 / 24 + (61 - 58 * T + T * T + 600 * C - 330 * ep2) * A ** 6 / 720));
    return [FE + x, FN + y];
  };
}
const nztm = tm(173, 0.9996, 1600000, 10000000);
const utm32 = tm(9, 0.9996, 500000, 0);
const sweref = tm(15, 0.9996, 500000, 0);

/* British National Grid: WGS84 to OSGB36 by the OS 7-parameter Helmert (about 5 m, two pixels
   here), then Transverse Mercator on Airy 1830 */
function osgb(lat, lon){
  const a1 = 6378137, b1 = 6356752.3141, e21 = 1 - b1 * b1 / (a1 * a1);
  const ph = lat * D2R, la = lon * D2R, nu = a1 / Math.sqrt(1 - e21 * Math.sin(ph) ** 2);
  const x = nu * Math.cos(ph) * Math.cos(la), y = nu * Math.cos(ph) * Math.sin(la), z = nu * (1 - e21) * Math.sin(ph);
  const tx = -446.448, ty = 125.157, tz = -542.06, sc = 20.4894e-6, rx = -0.1502 / 3600 * D2R, ry = -0.247 / 3600 * D2R, rz = -0.8421 / 3600 * D2R;
  const x2 = tx + (1 + sc) * x - rz * y + ry * z, y2 = ty + rz * x + (1 + sc) * y - rx * z, z2 = tz - ry * x + rx * y + (1 + sc) * z;
  const a = 6377563.396, b = 6356256.909, e2 = 1 - b * b / (a * a), p = Math.hypot(x2, y2);
  let phi = Math.atan2(z2, p * (1 - e2));
  for (let i = 0; i < 6; i++) { const v = a / Math.sqrt(1 - e2 * Math.sin(phi) ** 2); phi = Math.atan2(z2 + e2 * v * Math.sin(phi), p); }
  const lam = Math.atan2(y2, x2);
  const F0 = 0.9996012717, ph0 = 49 * D2R, la0 = -2 * D2R, N0 = -100000, E0 = 400000, n = (a - b) / (a + b);
  const sp = Math.sin(phi), cp = Math.cos(phi), tp = Math.tan(phi);
  const v = a * F0 / Math.sqrt(1 - e2 * sp * sp), rho = a * F0 * (1 - e2) / Math.pow(1 - e2 * sp * sp, 1.5), eta2 = v / rho - 1;
  const dp = phi - ph0, sp2 = phi + ph0;
  const M = b * F0 * ((1 + n + 5 / 4 * n * n + 5 / 4 * n ** 3) * dp - (3 * n + 3 * n * n + 21 / 8 * n ** 3) * Math.sin(dp) * Math.cos(sp2)
    + (15 / 8 * n * n + 15 / 8 * n ** 3) * Math.sin(2 * dp) * Math.cos(2 * sp2) - 35 / 24 * n ** 3 * Math.sin(3 * dp) * Math.cos(3 * sp2));
  const I = M + N0, II = v / 2 * sp * cp, III = v / 24 * sp * cp ** 3 * (5 - tp * tp + 9 * eta2), IIIA = v / 720 * sp * cp ** 5 * (61 - 58 * tp * tp + tp ** 4);
  const IV = v * cp, V = v / 6 * cp ** 3 * (v / rho - tp * tp), VI = v / 120 * cp ** 5 * (5 - 18 * tp * tp + tp ** 4 + 14 * eta2 - 58 * tp * tp * eta2);
  const dl = lam - la0;
  return [E0 + IV * dl + V * dl ** 3 + VI * dl ** 5, I + II * dl * dl + III * dl ** 4 + IIIA * dl ** 6];
}
/* Canada Atlas Lambert (EPSG:3979): Lambert conformal conic on GRS80, parallels 49 and 77 */
const lcc3979 = (() => {
  const a = 6378137, f = 1 / 298.257222101, e = Math.sqrt(f * (2 - f));
  const p1 = 49 * D2R, p2 = 77 * D2R, p0 = 49 * D2R, l0 = -95 * D2R;
  const m = p => Math.cos(p) / Math.sqrt(1 - e * e * Math.sin(p) ** 2);
  const t = p => Math.tan(Math.PI / 4 - p / 2) / Math.pow((1 - e * Math.sin(p)) / (1 + e * Math.sin(p)), e / 2);
  const n = (Math.log(m(p1)) - Math.log(m(p2))) / (Math.log(t(p1)) - Math.log(t(p2))), F = m(p1) / (n * Math.pow(t(p1), n)), r0 = a * F * Math.pow(t(p0), n);
  return (lat, lon) => { const r = a * F * Math.pow(t(lat * D2R), n), th = n * (lon * D2R - l0); return [r * Math.sin(th), r0 - r * Math.cos(th)]; };
})();

/* ---------------- sampling ---------------- */
/* Fill the ring grid from rasters on another grid. Each raster: { W, H, data, px(lat, lon) -> [fx, fy] } */
function resample(ctx, rasters){
  const W = ctx.W, out = new Float32Array(W * W).fill(NaN);
  for (let j = 0; j < W; j++) {
    const lat = ctx.latOf[j];
    for (let i = 0; i < W; i++) {
      const lon = ctx.lonOf[i];
      for (const r of rasters) {
        const p = r.px(lat, lon), fx = p[0] - 0.5, fy = p[1] - 0.5;
        if (fx < 0 || fy < 0 || fx > r.W - 1 || fy > r.H - 1) continue;
        const x0 = Math.floor(fx), y0 = Math.floor(fy), x1 = Math.min(r.W - 1, x0 + 1), y1 = Math.min(r.H - 1, y0 + 1), u = fx - x0, v = fy - y0;
        const q = [[r.data[y0 * r.W + x0], (1 - u) * (1 - v)], [r.data[y0 * r.W + x1], u * (1 - v)], [r.data[y1 * r.W + x0], (1 - u) * v], [r.data[y1 * r.W + x1], u * v]];
        let s = 0, w = 0;
        for (const [val, k] of q) if (val === val) { s += val * k; w += k; }
        if (w > 0.25) { out[j * W + i] = s / w; break; }
      }
    }
  }
  return out;
}
/* exact zeros are how several services say "outside my survey", so they don't count as data */
function share(a){ if (!a) return 0; let k = 0; for (let i = 0; i < a.length; i += 11) if (a[i] === a[i] && a[i] !== 0) k++; return k / Math.ceil(a.length / 11); }
/* a national answer that disagrees with the global ground by more than 150 m on average is not
   this place: a coverage box that overreaches, or a service answering for somewhere else */
function agrees(a, H){
  if (!a || !H) return true;
  let s = 0, n = 0;
  for (let i = 0; i < a.length; i += 97) { const v = a[i], g = H[i]; if (v === v && v !== 0 && g === g) { s += Math.abs(v - g); n++; } }
  return !n || s / n < 150;
}
const within = (p, ms) => Promise.race([p, new Promise(r => setTimeout(() => r(null), ms))]);

/* ---------------- source kinds ---------------- */
/* WCS 2.0 that reprojects to Web Mercator itself: the answer lands on the ring grid as it is */
/* A picture on the ring's own projection but in its own frame g ([west, south, east, north], Web Mercator metres),
   laid onto the ring's cells: the four values round each cell centre, weighed by nearness; a cell with too little
   data round it stays empty. Half a cell past the picture's edge still counts as on it. */
function place(ctx, t, g){
  const W = ctx.W, out = new Float32Array(W * W).fill(NaN), d = t.data, tw = t.W, th = t.H;
  const X = new Float64Array(W), Y = new Float64Array(W);
  for (let i = 0; i < W; i++) {
    X[i] = (MR * ctx.lonOf[i] * D2R - g[0]) / (g[2] - g[0]) * tw - 0.5;
    Y[i] = (g[3] - MR * Math.log(Math.tan(Math.PI / 4 + ctx.latOf[i] * D2R / 2))) / (g[3] - g[1]) * th - 0.5;
  }
  for (let j = 0; j < W; j++) {
    let fy = Y[j]; if (fy < -0.5 || fy > th - 0.5) continue;
    fy = Math.min(th - 1, Math.max(0, fy));
    const y0 = Math.floor(fy), y1 = Math.min(th - 1, y0 + 1), v = fy - y0, r0 = y0 * tw, r1 = y1 * tw;
    for (let i = 0; i < W; i++) {
      let fx = X[i]; if (fx < -0.5 || fx > tw - 0.5) continue;
      fx = Math.min(tw - 1, Math.max(0, fx));
      const x0 = Math.floor(fx), x1 = Math.min(tw - 1, x0 + 1), u = fx - x0;
      const a = d[r0 + x0], b = d[r0 + x1], c = d[r1 + x0], e = d[r1 + x1];
      let s = 0, w = 0, q;
      if (a === a) { q = (1 - u) * (1 - v); s += a * q; w += q; }
      if (b === b) { q = u * (1 - v); s += b * q; w += q; }
      if (c === c) { q = (1 - u) * v; s += c * q; w += q; }
      if (e === e) { q = u * v; s += e * q; w += q; }
      if (w > 0.25) out[j * W + i] = s / w;
    }
  }
  return out;
}
function wcs3857(base, id, ax, wrap){
  ax = ax || ['X', 'Y'];
  return async ctx => {
    const b = ctx.box;
    const url = (wrap || (u => u))(base + (base.includes('?') ? '&' : '?') + 'service=WCS&request=GetCoverage&version=2.0.1&CoverageId=' + encodeURIComponent(id) +
      '&format=image/tiff&subsettingCrs=' + C3857 + '&outputCrs=' + C3857 +
      '&subset=' + ax[0] + '(' + b.x0.toFixed(2) + ',' + b.x1.toFixed(2) + ')&subset=' + ax[1] + '(' + b.y0.toFixed(2) + ',' + b.y1.toFixed(2) + ')' +
      '&scalesize=' + (ax[2] || ax[0]) + '(' + ctx.W + '),' + (ax[3] || ax[1]) + '(' + ctx.W + ')');
    const t = clean(await decodeTiff(await fetchBuf(url, ctx.race ? 140000 : undefined, ctx)));
    if (!t) return null;
    /* The picture is laid where it says it is, not where it was asked to be. The two differ when a service works
       on a grid of its own. The Environment Agency's is the British grid, turned from true north by up to three
       degrees at the ends of England: asked for a square, it answers with the square that holds the square that
       holds it, up to a tenth wider in Cornwall, Norfolk and Kent (nothing on 2 degrees west), in the number of
       cells asked for. Until 13 December 2026 that answer was taken to be the square asked for, which drew
       England's laser survey that much too near the middle of the ring. Finland keeps to its own cells over the
       box asked. A picture that does not say where it is, or names somewhere that cannot be this place, is taken
       to cover what was asked. */
    const mx = (b.x0 + b.x1) / 2, my = (b.y0 + b.y1) / 2, wide = b.x1 - b.x0;
    let g = t.box;
    if (!g || !(g[0] < mx && g[2] > mx && g[1] < my && g[3] > my && g[2] - g[0] > wide / 3 && g[2] - g[0] < wide * 3)) g = [b.x0, b.y0, b.x1, b.y1];
    const tol = 0.3 * wide / ctx.W;
    if (t.W === ctx.W && t.H === ctx.W && Math.abs(g[0] - b.x0) < tol && Math.abs(g[2] - b.x1) < tol && Math.abs(g[1] - b.y0) < tol && Math.abs(g[3] - b.y1) < tol) return t.data;
    return place(ctx, t, g);
  };
}
/* WCS 2.0 on a latitude and longitude grid (ETRS89 or WGS84), resampled here */
function wcsLatLon(base, id, ax, degPx){
  return async ctx => {
    const b = ctx.geo, pad = 0.0005;
    const s = b.s - pad, n = b.n + pad, w = b.w - pad, e = b.e + pad;
    const nx = Math.min(1600, Math.ceil((e - w) / degPx.lon)), ny = Math.min(1600, Math.ceil((n - s) / degPx.lat));
    const url = base + (base.includes('?') ? '&' : '?') + 'service=WCS&request=GetCoverage&version=2.0.1&CoverageId=' + encodeURIComponent(id) +
      '&format=image/tiff&subset=' + ax.lat + '(' + s.toFixed(6) + ',' + n.toFixed(6) + ')&subset=' + ax.lon + '(' + w.toFixed(6) + ',' + e.toFixed(6) + ')' +
      (ax.scale ? '&scalesize=' + ax.lat + '(' + ny + '),' + ax.lon + '(' + nx + ')' : '');
    const t = clean(await decodeTiff(await fetchBuf(url)));
    if (!t) return null;
    return resample(ctx, [{ W: t.W, H: t.H, data: t.data, px: (la, lo) => [(lo - w) / (e - w) * t.W, (n - la) / (n - s) * t.H] }]);
  };
}
/* ArcGIS ImageServer exportImage in Web Mercator, straight onto the ring grid */
function arcgis3857(base, extra){
  return async ctx => {
    const b = ctx.box;
    const url = base + '/exportImage?bbox=' + [b.x0, b.y0, b.x1, b.y1].map(v => v.toFixed(2)).join(',') + '&bboxSR=3857&imageSR=3857&size=' + ctx.W + ',' + ctx.W +
      '&format=tiff&pixelType=F32&interpolation=RSP_BilinearInterpolation&f=image' + (extra || '');
    const t = clean(await decodeTiff(await fetchBuf(url, 40000)));
    return t && t.W === ctx.W ? t.data : null;
  };
}
/* Cloud-optimised GeoTIFF tiles on a projected grid: read only the window the ring needs, at about
   the ring's own resolution, from each tile that touches it */
/* GeoTIFFs are read a range at a time by the geotiff library, which never gives up on a request. One that hangs (the worker
   waiting on a bucket) keeps its place on the connection for good, and enough of them stop everything else that goes through
   the workers: seen 21 December 2026 in a long Scout visit, when buildings, tree heights and the US points all stopped
   answering until the page was left. So each range request gets 25 seconds and is then dropped */
function gtOpen(G, href, o){
  if (!G.BaseClient || !G.fromCustomClient || typeof AbortController === 'undefined') return G.fromUrl(href, o);
  class Timed extends G.BaseClient {
    async request({ headers, credentials, signal } = {}) {
      const ac = new AbortController(), t = setTimeout(() => ac.abort(), 25000), off = () => ac.abort();
      if (signal) signal.addEventListener('abort', off);
      try { const r = await fetch(this.url, { headers, credentials, signal: ac.signal }), buf = await r.arrayBuffer();
        return { ok: r.ok, status: r.status, getHeader: n => r.headers.get(n), getData: async () => buf }; }
      finally { clearTimeout(t); if (signal) signal.removeEventListener('abort', off); }
    }
  }
  return G.fromCustomClient(new Timed(href), o);
}
async function readCogWindows(ctx, hrefs, proj){
  const G = await GT(), rasters = [];
  const c = ctx.geo, corners = [[c.n, c.w], [c.n, c.e], [c.s, c.w], [c.s, c.e], [(c.n + c.s) / 2, c.w], [(c.n + c.s) / 2, c.e]].map(p => proj(p[0], p[1]));
  const E0 = Math.min(...corners.map(p => p[0])) - 20, E1 = Math.max(...corners.map(p => p[0])) + 20;
  const N0 = Math.min(...corners.map(p => p[1])) - 20, N1 = Math.max(...corners.map(p => p[1])) + 20;
  await Promise.all(hrefs.map(async href => {
    try {
      const tif = await gtOpen(G, href, { allowFullFile: false });
      const img = await tif.getImage();
      const [bx0, by0, bx1, by1] = img.getBoundingBox(), iw = img.getWidth(), ih = img.getHeight();
      const rx = (bx1 - bx0) / iw, ry = (by1 - by0) / ih;
      const wx0 = Math.max(0, Math.floor((E0 - bx0) / rx)), wx1 = Math.min(iw, Math.ceil((E1 - bx0) / rx));
      const wy0 = Math.max(0, Math.floor((by1 - N1) / ry)), wy1 = Math.min(ih, Math.ceil((by1 - N0) / ry));
      if (wx1 <= wx0 || wy1 <= wy0) return;
      const k = Math.max(1, ctx.m / rx), ow = Math.max(2, Math.round((wx1 - wx0) / k)), oh = Math.max(2, Math.round((wy1 - wy0) / k));
      const r = await img.readRasters({ window: [wx0, wy0, wx1, wy1], width: ow, height: oh, interleave: false, resampleMethod: 'bilinear' });
      const t = clean({ W: ow, H: oh, data: r[0], nodata: img.getGDALNoData() }, -120);
      const ex0 = bx0 + wx0 * rx, ny1 = by1 - wy0 * ry, sx = (wx1 - wx0) * rx / ow, sy = (wy1 - wy0) * ry / oh;
      rasters.push({ W: ow, H: oh, data: t.data, px: (la, lo) => { const p = proj(la, lo); return [(p[0] - ex0) / sx, (ny1 - p[1]) / sy]; } });
    } catch (e) {}
  }));
  if (!rasters.length) return null;
  /* project once per pixel, not once per tile */
  const cache = new Map();
  rasters.forEach(r => { const f = r.px; r.px = (la, lo) => f(la, lo); });
  return resample(ctx, rasters);
}

/* Sweden: Lantmäteriet's STAC catalogue is open to the page; the 2.5 km 1 m tiles it points to need
   the Geotorget login, which the worker adds. Bare ground only (Markhöjdmodell). */
function seStac(){
  return async ctx => {
    if (!CFG.proxy) return null;
    const c = ctx.geo;
    const j = await fetch('https://api.lantmateriet.se/stac-hojd/v1/search?limit=40&bbox=' + [c.w, c.s, c.e, c.n].map(v => v.toFixed(5)).join(','))
      .then(r => r.ok ? r.json() : null).catch(() => null);
    const hrefs = (j && j.features || []).filter(f => /^mhm-/.test(f.collection || ''))
      .map(f => f.assets && f.assets.data && f.assets.data.href).filter(Boolean)
      .map(h => CFG.proxy + '/fetch?url=' + encodeURIComponent(h));
    return hrefs.length ? readCogWindows(ctx, hrefs.slice(0, 24), sweref) : null;
  };
}
/* Switzerland: swisstopo STAC, 1 km tiles, newest survey per tile */
function swissStac(collection, pick){
  return async ctx => {
    const c = ctx.geo;
    const j = await fetch('https://data.geo.admin.ch/api/stac/v0.9/collections/' + collection + '/items?limit=100&bbox=' + [c.w, c.s, c.e, c.n].map(v => v.toFixed(5)).join(','))
      .then(r => r.ok ? r.json() : null).catch(() => null);
    if (!j || !j.features || !j.features.length) return null;
    const newest = new Map();
    j.features.forEach(f => {
      const tile = f.id.replace(/^.*_(\d{4}-\d{4})$/, '$1'), year = +(f.id.match(/_(\d{4})_/) || [0, 0])[1];
      const a = Object.values(f.assets).find(x => pick.test(x.href));
      if (!a) return;
      const cur = newest.get(tile);
      if (!cur || year > cur.year) newest.set(tile, { year, href: a.href });
    });
    return readCogWindows(ctx, [...newest.values()].map(v => v.href), lv95);
  };
}

/* New Zealand: LINZ elevation on S3. Tiles follow the Topo50 1:10k grid, so the tile names come from
   the NZTM position; the survey is the newest in the pin's region that holds them. */
const NZ_BASE = 'https://nz-elevation.s3.ap-southeast-2.amazonaws.com/';
const NZ_ROWS = 'AS AT AU AV AW AX AY AZ BA BB BC BD BE BF BG BH BJ BK BL BM BN BP BQ BR BS BT BU BV BW BX BY BZ CA CB CC CD CE CF CG CH CJ CK'.split(' ');
function nzTiles(ctx){
  const c = ctx.geo, pts = [[c.n, c.w], [c.n, c.e], [c.s, c.w], [c.s, c.e], [(c.n + c.s) / 2, (c.w + c.e) / 2]].map(p => nztm(p[0], p[1]));
  const names = new Set();
  const E0 = Math.min(...pts.map(p => p[0])), E1 = Math.max(...pts.map(p => p[0])), N0 = Math.min(...pts.map(p => p[1])), N1 = Math.max(...pts.map(p => p[1]));
  for (let E = E0; E <= E1 + 4799; E += 4800) for (let N = N0; N <= N1 + 7199; N += 7200) {
    const e = Math.min(E, E1), n = Math.min(N, N1);
    const col = Math.floor((e - 988000) / 24000), row = Math.floor((6234000 - n) / 36000);
    if (row < 0 || row >= NZ_ROWS.length) continue;
    const sc = Math.floor((e - (988000 + col * 24000)) / 4800) + 1, sr = Math.floor(((6234000 - row * 36000) - n) / 7200) + 1;
    names.add(NZ_ROWS[row] + String(col).padStart(2, '0') + '_10000_' + String(sr).padStart(2, '0') + String(sc).padStart(2, '0'));
  }
  return [...names];
}
let nzCatalog = null;
function nzCollections(){
  return nzCatalog || (nzCatalog = fetch(NZ_BASE + 'catalog.json').then(r => r.json()).then(j => j.links.filter(l => l.rel === 'child').map(l => l.href.replace(/^\.\//, ''))).catch(() => []));
}
const NZ_REGIONS = [
  ['northland', -36.4, -34.3, 172.5, 174.9], ['auckland', -37.3, -36.1, 174.2, 175.6], ['waikato', -39.4, -36.8, 174.5, 176.5],
  ['bay-of-plenty', -39.1, -37.3, 175.8, 178.6], ['gisborne', -39.1, -37.5, 177.0, 178.7], ['hawkes-bay', -40.5, -38.4, 176.0, 178.1],
  ['taranaki', -39.9, -38.7, 173.6, 175.1], ['manawatu-whanganui', -40.8, -38.4, 174.8, 176.9], ['wellington', -41.7, -40.5, 174.6, 176.5],
  ['tasman', -42.4, -40.4, 171.9, 173.4], ['nelson', -41.4, -41.0, 173.1, 173.6], ['marlborough', -42.6, -40.8, 172.6, 174.5],
  ['west-coast', -44.2, -40.9, 168.1, 172.6], ['canterbury', -45.0, -41.9, 169.5, 174.1], ['otago', -46.7, -44.1, 168.2, 171.3],
  ['southland', -47.4, -44.3, 166.3, 169.4]];
function nzSource(kind){
  return async ctx => {
    const regions = NZ_REGIONS.filter(r => ctx.lat >= r[1] && ctx.lat <= r[2] && ctx.lon >= r[3] && ctx.lon <= r[4]).map(r => r[0]);
    if (!regions.length) return null;
    const all = await nzCollections();
    const cands = all.filter(p => regions.some(r => p.startsWith(r + '/')) && p.includes('/' + kind + '_1m/'))
      .sort((a, b) => (b.match(/(\d{4})(?:-\d{4})?\/[^/]*_1m/) || [0, 0])[1] - (a.match(/(\d{4})(?:-\d{4})?\/[^/]*_1m/) || [0, 0])[1]);
    const tiles = nzTiles(ctx), hrefs = [];
    for (const col of cands) {
      const dir = NZ_BASE + col.replace(/collection\.json$/, '');
      const found = await Promise.all(tiles.map(t => fetch(dir + t + '.tiff', { method: 'HEAD' }).then(r => r.ok ? dir + t + '.tiff' : null).catch(() => null)));
      found.forEach(h => { if (h) hrefs.push(h); });
      if (hrefs.length >= tiles.length) break;
      if (hrefs.length && cands.indexOf(col) > 3) break;
    }
    return hrefs.length ? readCogWindows(ctx, hrefs, nztm) : null;
  };
}

/* France: IGN Géoplateforme WMS-R answers raw 32-bit heights (BIL) in Web Mercator. One request
   is capped at 2048 px, so a 1024 ring grid is a single call. */
function ignBil(layer){
  return async ctx => {
    const b = ctx.box, W = ctx.W;
    const url = 'https://data.geopf.fr/wms-r/wms?SERVICE=WMS&VERSION=1.3.0&REQUEST=GetMap&LAYERS=' + layer + '&STYLES=&CRS=EPSG:3857&BBOX=' +
      [b.x0, b.y0, b.x1, b.y1].map(v => v.toFixed(2)).join(',') + '&WIDTH=' + W + '&HEIGHT=' + W + '&FORMAT=image/x-bil;bits=32';
    const buf = await fetchBuf(url, 40000);
    if (!buf || buf.byteLength !== W * W * 4) return null;
    const f = new Float32Array(buf), out = new Float32Array(W * W);
    for (let i = 0; i < out.length; i++) { const v = f[i]; out[i] = v > -500 && v < 9000 ? v : NaN; }
    return out;
  };
}
/* Canada: NRCan HRDEM 1 m mosaic, one huge Cloud Optimised GeoTIFF per block, found by STAC search */
function hrdem(kind){
  return async ctx => {
    const c = ctx.geo;
    const j = await fetch('https://datacube.services.geo.ca/stac/api/search?collections=hrdem-mosaic-1m&limit=6&bbox=' + [c.w, c.s, c.e, c.n].map(v => v.toFixed(5)).join(','))
      .then(r => r.ok ? r.json() : null).catch(() => null);
    const hrefs = (j && j.features || []).map(f => f.assets && f.assets[kind] && f.assets[kind].href).filter(Boolean);
    return hrefs.length ? readCogWindows(ctx, hrefs, lcc3979) : null;
  };
}
/* Scotland: Scottish Remote Sensing Portal, open S3. Each survey phase names its tiles its own way
   (10 km, 5 km quarters, 1 km), so the bucket is listed by 10 km square and every file whose name
   starts with a square the ring touches is read, newest phase first. */
const SRSP = 'https://srsp-open-data.s3.eu-west-2.amazonaws.com/';
const SRSP_PHASES = ['national-lidar-programme', 'phase-6', 'phase-5', 'phase-4', 'phase-3', 'phase-2', 'phase-1', 'outer-hebrides', 'orkney-islands-council-23', 'hes'];
function osgbSquare(E, N){
  const L = 'ABCDEFGHJKLMNOPQRSTUVWXYZ', e100 = Math.floor(E / 100000), n100 = Math.floor(N / 100000);
  const l1 = (19 - n100) - (19 - n100) % 5 + Math.floor((e100 + 10) / 5), l2 = (19 - n100) * 5 % 25 + e100 % 5;
  return L[l1] + L[l2];
}
function srsp(kind){
  return async ctx => {
    const c = ctx.geo, pts = [[c.n, c.w], [c.n, c.e], [c.s, c.w], [c.s, c.e]].map(p => osgb(p[0], p[1]));
    const E0 = Math.min(...pts.map(p => p[0])), E1 = Math.max(...pts.map(p => p[0])), N0 = Math.min(...pts.map(p => p[1])), N1 = Math.max(...pts.map(p => p[1]));
    if (E0 < 0 || N0 < 500000) return null;
    const sq = new Set();
    for (let E = Math.floor(E0 / 10000) * 10000; E <= E1; E += 10000) for (let N = Math.floor(N0 / 10000) * 10000; N <= N1; N += 10000)
      sq.add(osgbSquare(E, N) + Math.floor(E % 100000 / 10000) + Math.floor(N % 100000 / 10000));
    /* only tiles that actually touch the ring: 1 km and 5 km names say where they are */
    const touches = key => {
      const m = key.match(/\/([A-Z]{2})(\d+)(NE|NW|SE|SW)?_/); if (!m || m[2].length % 2) return false;
      const L = 'ABCDEFGHJKLMNOPQRSTUVWXYZ', l1 = L.indexOf(m[1][0]), l2 = L.indexOf(m[1][1]);
      const e100 = ((l1 - 2) % 5) * 5 + (l2 % 5), n100 = (19 - Math.floor(l1 / 5) * 5) - Math.floor(l2 / 5);
      const h = m[2].length / 2, size = Math.pow(10, 5 - h);
      let e = e100 * 100000 + (+m[2].slice(0, h)) * size, n = n100 * 100000 + (+m[2].slice(h)) * size, s2 = size;
      if (m[3]) { s2 = size / 2; if (m[3][1] === 'E') e += s2; if (m[3][0] === 'N') n += s2; }
      return e < E1 && e + s2 > E0 && n < N1 && n + s2 > N0;
    };
    for (const ph of SRSP_PHASES) {
      const keys = [];
      await Promise.all([...sq].map(async q => {
        const t = await fetch(SRSP + '?list-type=2&prefix=' + encodeURIComponent('lidar/' + ph + '/' + kind + '/27700/gridded/' + q)).then(r => r.ok ? r.text() : '').catch(() => '');
        [...t.matchAll(/<Key>([^<]+\.tif)<\/Key>/g)].forEach(m => { if (touches(m[1])) keys.push(SRSP + m[1]); });
      }));
      if (keys.length) { const r = await readCogWindows(ctx, keys.slice(0, 16), osgb); if (share(r) > 0.3) return r; }
    }
    return null;
  };
}

/* ---------------- global overlays ---------------- */
/* Tree height from Meta and WRI (about 1 m, near global). The bucket refuses browser requests, so it
   goes through the worker. Quadkey tiles at level 9, Web Mercator.
   A place near a tile's edge needs two or more of them. One that fails is asked again, twice; if it still fails, what there
   is comes back marked .partial, or, with nothing at all, null with ctx.canFailed set, so that a wood missing for want of
   an answer is never taken for bare ground and kept. They are read side by side, each within a time limit, so that one
   that hangs does not hold back the trees of the other (Sweden, 25 December 2026: a clump lost 76 m from an edge). A tile
   the bucket does not have (open sea) is no failure. */
function quadkey(tx, ty, z){ let q = ''; for (let i = z; i > 0; i--) { let d = 0, m = 1 << (i - 1); if (tx & m) d++; if (ty & m) d += 2; q += d; } return q; }
let canPart = null;
async function metaCanopy(ctx){
  if (!CFG.proxy) return null;
  const z = 9, n = Math.pow(2, z), G = await GT(), rasters = [];
  const c = ctx.geo, tx0 = Math.floor((c.w + 180) / 360 * n), tx1 = Math.floor((c.e + 180) / 360 * n);
  const tyOf = la => Math.floor((1 - Math.log(Math.tan(la * D2R) + 1 / Math.cos(la * D2R)) / Math.PI) / 2 * n);
  const ty0 = tyOf(c.n), ty1 = tyOf(c.s), t0 = Date.now(), cap = ctx.patient === undefined ? 55000 : 26000; let lost = 0;
  /* 1: read, or nothing there to read; 0: failed */
  const one = async (tx, ty) => { for (let go = 0; go < 3; go++) {
    const href = CFG.proxy.replace(/\/$/, '') + '/canopy/' + quadkey(tx, ty, z) + '.tif';
    try {
      /* bigger reads mean far fewer round trips through the worker to the bucket */
      const tif = await gtOpen(G, href, { allowFullFile: false, blockSize: CFG.canopyBlock || 4194304 });
      let img = await tif.getImage();
      const [bx0, by0, bx1, by1] = img.getBoundingBox();
      /* a grid kilometres across (Shotfinder's) reads the smallest overview still about as fine as it is,
         not every metre of the tile */
      if (ctx.mMerc > 3 * (bx1 - bx0) / img.getWidth()) { try { const nI = await tif.getImageCount(); for (let q = 1; q < nI; q++) { const ov = await tif.getImage(q); if (ov.getWidth() < (bx1 - bx0) / (1.5 * ctx.mMerc)) break; img = ov; } } catch (e) {} }
      const iw = img.getWidth(), ih = img.getHeight();
      const rx = (bx1 - bx0) / iw, ry = (by1 - by0) / ih, b = ctx.box;
      const wx0 = Math.max(0, Math.floor((b.x0 - bx0) / rx)), wx1 = Math.min(iw, Math.ceil((b.x1 - bx0) / rx));
      const wy0 = Math.max(0, Math.floor((by1 - b.y1) / ry)), wy1 = Math.min(ih, Math.ceil((by1 - b.y0) / ry));
      if (wx1 <= wx0 || wy1 <= wy0) return 1;
      const k = Math.max(1, ctx.mMerc / rx), ow = Math.max(2, Math.round((wx1 - wx0) / k)), oh = Math.max(2, Math.round((wy1 - wy0) / k));
      const rr = await img.readRasters({ window: [wx0, wy0, wx1, wy1], width: ow, height: oh, interleave: false });
      const t = clean({ W: ow, H: oh, data: rr[0], nodata: img.getGDALNoData() }, -1, 120);
      const ex0 = bx0 + wx0 * rx, ny1 = by1 - wy0 * ry, sx = (wx1 - wx0) * rx / ow, sy = (wy1 - wy0) * ry / oh;
      rasters.push({ W: ow, H: oh, data: t.data, px: (la, lo) => [(MR * lo * D2R - ex0) / sx, (ny1 - MR * Math.log(Math.tan(Math.PI / 4 + la * D2R / 2))) / sy] });
      return 1;
    } catch (e) {
      /* not there, or not answering? */
      const st = await within(fetch(href, { headers: { Range: 'bytes=0-15' } }).then(r => { try { if (r.body) r.body.cancel().catch(() => {}); } catch (e) {} return r.status; }).catch(() => 0), 8000);
      if (st === 404 || st === 410) return 1;
      if (go === 2 || Date.now() - t0 > cap) return 0;
      await new Promise(r => setTimeout(r, 700 * (go + 1)));
    }
  } return 0; };
  const jobs = [];
  for (let tx = tx0; tx <= tx1; tx++) for (let ty = ty0; ty <= ty1; ty++) jobs.push(within(one(tx, ty), cap).then(v => { if (!v) lost++; }));
  await Promise.all(jobs);
  /* a second go that does worse than the first does not lose what the first one had */
  const key = [ctx.box.x0, ctx.box.y0, ctx.W].join('/'), had = canPart && canPart.key === key ? canPart.a : null;
  if (!rasters.length) { if (lost) { ctx.canFailed = true; return had; } ctx.canNone = true; return null; }
  const out = resample(ctx, rasters); if (!out) return had;
  if (lost) { out.partial = true; if (had) for (let i = 0; i < out.length; i++) if (!(out[i] === out[i])) out[i] = had[i]; canPart = { key, a: out }; }
  else if (had) canPart = null;
  return out;
}
/* Buildings from OpenStreetMap by way of OpenFreeMap's open vector tiles (no key, answers web pages).
   Each footprint comes with render_height: the tagged height, or floors at 3 m, or a default. */
let ofmP = null;
function ofm(){
  return ofmP || (ofmP = Promise.all([
    fetch('https://tiles.openfreemap.org/planet').then(r => r.json()),
    import('https://cdn.jsdelivr.net/npm/@mapbox/vector-tile@2.0.3/+esm'),
    import('https://cdn.jsdelivr.net/npm/pbf@4.0.1/+esm'),
  ]).then(([tj, VT, P]) => ({ url: tj.tiles[0], VT, Pbf: P.default || P.Pbf || P })).catch(e => { ofmP = null; throw e; }));
}
async function ofmBuildings(ctx){
  const { url, VT, Pbf } = await ofm();
  const z = 14, n = 1 << z, c = ctx.geo, W = ctx.W, out = new Float32Array(W * W).fill(NaN);
  const txOf = lo => Math.floor((lo + 180) / 360 * n), tyOf = la => { const s = Math.sin(la * D2R); return Math.floor((1 - Math.log((1 + s) / (1 - s)) / (2 * Math.PI)) / 2 * n); };
  const PX = lon => (lon - ctx.lonOf[0]) / (ctx.lonOf[W - 1] - ctx.lonOf[0]) * (W - 1);
  const yOfLat = la => { let lo = 0, hi = W - 1; while (hi - lo > 1) { const m = (lo + hi) >> 1; if (ctx.latOf[m] > la) lo = m; else hi = m; } return lo + (ctx.latOf[lo] - la) / (ctx.latOf[lo] - ctx.latOf[hi] || 1); };
  let count = 0;
  const jobs = [];
  for (let tx = txOf(c.w); tx <= txOf(c.e); tx++) for (let ty = tyOf(c.n); ty <= tyOf(c.s); ty++) jobs.push([tx, ty]);
  await Promise.all(jobs.map(async ([tx, ty]) => {
    const buf = await fetchBuf(url.replace('{z}', z).replace('{x}', tx).replace('{y}', ty), 30000);
    if (!buf) return;
    let L;
    try { L = new VT.VectorTile(new Pbf(new Uint8Array(buf))).layers.building; } catch (e) { return; }
    if (!L) return;
    const ext = L.extent;
    for (let k = 0; k < L.length; k++) {
      const f = L.feature(k), h = +f.properties.render_height || 7;
      if (!(h > 0.5)) continue;
      const rings = f.loadGeometry().map(r => r.map(p => {
        const lon = (tx + p.x / ext) / n * 360 - 180, yy = Math.PI - 2 * Math.PI * (ty + p.y / ext) / n;
        return [PX(lon) + 0.5, yOfLat(R2D * Math.atan(Math.sinh(yy))) + 0.5];
      }));
      fillRings(out, W, rings, h); count++;
    }
  }));
  return count ? { heights: out, count } : null;
}
/* Bridges and viaducts, as a mask on the ring's grid: every road or railway the open map marks as a
   bridge, drawn at its real width. A surface model shows a viaduct as a long raised strip, which
   would otherwise be taken for a line of trees. */
async function ofmStructures(ctx){
  const { url, VT, Pbf } = await ofm();
  const z = 14, n = 1 << z, c = ctx.geo, W = ctx.W, mask = new Uint8Array(W * W);
  const txOf = lo => Math.floor((lo + 180) / 360 * n), tyOf = la => { const q = Math.sin(la * D2R); return Math.floor((1 - Math.log((1 + q) / (1 - q)) / (2 * Math.PI)) / 2 * n); };
  const PX = lon => (lon - ctx.lonOf[0]) / (ctx.lonOf[W - 1] - ctx.lonOf[0]) * (W - 1);
  const yOfLat = la => { let lo = 0, hi = W - 1; while (hi - lo > 1) { const m = (lo + hi) >> 1; if (ctx.latOf[m] > la) lo = m; else hi = m; } return lo + (ctx.latOf[lo] - la) / (ctx.latOf[lo] - ctx.latOf[hi] || 1); };
  const mpp = (ctx.box.x1 - ctx.box.x0) / W * Math.cos(((c.n + c.s) / 2) * D2R);
  const WIDTH = { rail: 9, transit: 8, motorway: 26, trunk: 20, primary: 14, secondary: 12, tertiary: 10, minor: 9, service: 7, path: 4, track: 5 };
  const stamp = (x, y, r) => { const r2 = r * r, x0 = Math.max(0, Math.floor(x - r)), x1 = Math.min(W - 1, Math.ceil(x + r)), y0 = Math.max(0, Math.floor(y - r)), y1 = Math.min(W - 1, Math.ceil(y + r));
    for (let j = y0; j <= y1; j++) for (let i = x0; i <= x1; i++) if ((i - x) * (i - x) + (j - y) * (j - y) <= r2) mask[j * W + i] = 1; };
  let count = 0;
  /* water too (sea, rivers, lakes): nothing standing on it is a tree */
  const wtmp = new Float32Array(W * W).fill(NaN);
  let wcount = 0;
  const jobs = [];
  for (let tx = txOf(c.w); tx <= txOf(c.e); tx++) for (let ty = tyOf(c.n); ty <= tyOf(c.s); ty++) jobs.push([tx, ty]);
  await Promise.all(jobs.map(async ([tx, ty]) => {
    const buf = await fetchBuf(url.replace('{z}', z).replace('{x}', tx).replace('{y}', ty), 30000);
    if (!buf) return;
    let T, L; try { T = new VT.VectorTile(new Pbf(new Uint8Array(buf))); L = T.layers.transportation; } catch (e) { return; }
    const WL = T.layers.water;
    if (WL) for (let k = 0; k < WL.length; k++) {
      const f = WL.feature(k); if (f.type !== 3) continue;
      const wx = WL.extent;
      fillRings(wtmp, W, f.loadGeometry().map(rg => rg.map(p => { const lon = (tx + p.x / wx) / n * 360 - 180, yy = Math.PI - 2 * Math.PI * (ty + p.y / wx) / n; return [PX(lon) + 0.5, yOfLat(R2D * Math.atan(Math.sinh(yy))) + 0.5]; })), 1);
      wcount++;
    }
    if (!L) return;
    const ext = L.extent;
    for (let k = 0; k < L.length; k++) {
      const f = L.feature(k), pr = f.properties;
      if (pr.brunnel !== 'bridge' || f.type !== 2) continue;
      const r = Math.max(1, (WIDTH[pr.class] || 8) / mpp / 2);
      f.loadGeometry().forEach(line => {
        const pts = line.map(p => { const lon = (tx + p.x / ext) / n * 360 - 180, yy = Math.PI - 2 * Math.PI * (ty + p.y / ext) / n; return [PX(lon), yOfLat(R2D * Math.atan(Math.sinh(yy)))]; });
        for (let q = 1; q < pts.length; q++) {
          const [ax, ay] = pts[q - 1], [bx, by] = pts[q], steps = Math.max(1, Math.ceil(Math.hypot(bx - ax, by - ay) / Math.max(0.5, r / 2)));
          for (let t = 0; t <= steps; t++) stamp(ax + (bx - ax) * t / steps, ay + (by - ay) * t / steps, r);
        }
      });
      count++;
    }
  }));
  let water = null;
  if (wcount) { water = new Uint8Array(W * W); for (let i = 0; i < water.length; i++) if (wtmp[i] === wtmp[i]) water[i] = 1; }
  return count || water ? { mask, count, water } : null;
}
/* Paths, tracks and roads over a box, as lines of [lat, lon], from the same open tiles as the
   buildings: the transportation layer at z14 carries footpaths and tracks as well as roads. */
async function ofmPaths(s, w, n, e){
  const { url, VT, Pbf } = await ofm();
  const z = 14, N = 1 << z;
  const txOf = lo => Math.floor((lo + 180) / 360 * N), tyOf = la => { const q = Math.sin(la * D2R); return Math.floor((1 - Math.log((1 + q) / (1 - q)) / (2 * Math.PI)) / 2 * N); };
  const jobs = [];
  for (let tx = txOf(w); tx <= txOf(e); tx++) for (let ty = tyOf(n); ty <= tyOf(s); ty++) jobs.push([tx, ty]);
  if (jobs.length > 64) return null;
  const KEEP = /^(path|track|minor|service|tertiary|secondary|primary|trunk|pedestrian|footway|cycleway|bridleway|steps|living_street|residential|unclassified)$/;
  const lines = [];
  await Promise.all(jobs.map(async ([tx, ty]) => {
    const buf = await fetchBuf(url.replace('{z}', z).replace('{x}', tx).replace('{y}', ty), 30000);
    if (!buf) return;
    let L; try { L = new VT.VectorTile(new Pbf(new Uint8Array(buf))).layers.transportation; } catch (err) { return; }
    if (!L) return;
    const ext = L.extent;
    for (let k = 0; k < L.length; k++) {
      const f = L.feature(k); if (f.type !== 2) continue;
      const cls = String(f.properties.class || ''), sub = String(f.properties.subclass || '');
      if (!KEEP.test(cls) && !KEEP.test(sub)) continue;
      f.loadGeometry().forEach(r => lines.push(r.map(p => { const lon = (tx + p.x / ext) / N * 360 - 180, yy = Math.PI - 2 * Math.PI * (ty + p.y / ext) / N; return [R2D * Math.atan(Math.sinh(yy)), lon]; })));
    }
  }));
  return lines;
}
/* scanline fill, even-odd across all rings together so courtyards stay open. With a roof, each
   pixel takes the roof's height there: a spire or a pyramid rises to its apex over the middle, a dome
   curves up to it, and a pitched roof is drawn at its mean height. */
/* The outlines are in pixels counted from the grid's top left corner, a pixel's middle at +0.5. PX and yOfLat count from the
   middle of the first pixel, so every caller that uses them adds a half: without it, every map building and every lake stood
   half a pixel to the north-west of its place (a metre on the finest grid), and a strip of the map's building was left
   standing along the north and west sides of a model that took its place (La Palma, 22 December 2026) */
function fillRings(out, W, rings, h, roof){
  let ymin = 1e9, ymax = -1e9;
  rings.forEach(r => r.forEach(p => { if (p[1] < ymin) ymin = p[1]; if (p[1] > ymax) ymax = p[1]; }));
  let hp = () => h;
  if (roof && roof.shape !== 'flat' && roof.rh > 0) {
    const o = rings[0]; let cx = 0, cy = 0; o.forEach(p => { cx += p[0]; cy += p[1]; }); cx /= o.length; cy /= o.length;
    let R = 0; o.forEach(p => { R = Math.max(R, Math.hypot(p[0] - cx, p[1] - cy)); }); R = Math.max(R, 0.5);
    const e = h - roof.rh;
    hp = roof.shape === 'mid' ? () => h - roof.rh / 2
      : roof.shape === 'dome' ? (x, y) => { const t = Math.min(1, Math.hypot(x + 0.5 - cx, y + 0.5 - cy) / R); return e + roof.rh * Math.sqrt(1 - t * t); }
      : (x, y) => { const t = Math.min(1, Math.hypot(x + 0.5 - cx, y + 0.5 - cy) / R); return e + roof.rh * (1 - t); };
  }
  const y0 = Math.max(0, Math.floor(ymin)), y1 = Math.min(W - 1, Math.ceil(ymax));
  for (let y = y0; y <= y1; y++) {
    const yc = y + 0.5, xs = [];
    rings.forEach(pts => { for (let k = 0, m = pts.length - 1; k < pts.length; m = k++) { const a = pts[m], b = pts[k]; if ((a[1] > yc) !== (b[1] > yc)) xs.push(a[0] + (yc - a[1]) / (b[1] - a[1]) * (b[0] - a[0])); } });
    xs.sort((a, b) => a - b);
    for (let k = 0; k + 1 < xs.length; k += 2) {
      const xa = Math.max(0, Math.ceil(xs[k] - 0.5)), xb = Math.min(W - 1, Math.floor(xs[k + 1] - 0.5));
      for (let x = xa; x <= xb; x++) { const i = y * W + x, v = hp(x, y); out[i] = out[i] === out[i] ? Math.max(out[i], v) : v; }
    }
  }
}
/* Overture's roof_shape and roof_height. Without a roof height, a spire on a part that stands on
   something (and is no more than three times as tall as it is wide) is taken to be all spire, other
   spires one and a half widths tall, domes half a width, pitched roofs a third. */
const ROOF_POINT = /^(pyramidal|cone|conical|spire|skillion)$/, ROOF_DOME = /^(dome|spherical|onion)$/, ROOF_MID = /^(gabled|hipped|half-hipped|gambrel|mansard|round|saltbox|side_hipped|crosspitched)$/;
function roofOf(q, h, mh, wM){
  const s = String(q.roof_shape || '').toLowerCase(), span = Math.max(0, h - mh), given = +q.roof_height;
  const shape = ROOF_POINT.test(s) ? 'point' : ROOF_DOME.test(s) ? 'dome' : ROOF_MID.test(s) ? 'mid' : 'flat';
  if (shape === 'flat' || span <= 0) return { shape: 'flat', rh: 0 };
  let rh = given > 0 ? Math.min(given, span)
    : shape === 'point' ? (mh > 0 && span <= 3 * wM ? span : Math.min(span, 1.5 * wM))
    : shape === 'dome' ? Math.min(span, 0.5 * wM) : Math.min(span, 0.35 * wM);
  return { shape, rh };
}
async function buildings(ctx){
  if (bldSource() === 'overture') {
    const o = await overtureBuildings(ctx).catch(() => null);
    if (o) return o;
  }
  const a = await ofmBuildings(ctx).catch(() => null);
  return a || osmBuildings(ctx).catch(() => null);
}

/* ---------------- Overture buildings (trial) ----------------
   One global building layer: OpenStreetMap first, then Microsoft, Google and Esri outlines where OSM
   has none, with heights from OSM tags, Microsoft's imagery model and USGS lidar. Read here straight
   from Overture's own tile archive, pinned to one release; the plan is for the worker to keep its
   own copy (see the terrain project notes). The default since 3.0.14; ?bld=osm (remembered) goes
   back to OpenStreetMap alone, ?bld=overture returns. */
function bldSource(){
  try {
    const q = /[?&]bld=(overture|osm)\b/.exec(location.search);
    if (q) { localStorage.setItem('noctography.scout.buildings', q[1]); return q[1]; }
    return localStorage.getItem('noctography.scout.buildings') === 'osm' ? 'osm' : 'overture';
  } catch (e) { return 'overture'; }
}
/* Overture keeps only its newest releases in its archive. 2026-09-23.1, which this was pinned to, had gone by 14 December
   2026, and with it the buildings of every place the worker had not already kept. So the pinned release is opened first, and
   if the archive no longer has it, the archive's own list is read and the newest release it holds is used for the rest of
   the visit. Nothing is asked of the archive until a tile is wanted from it: normally the worker's copy answers first. */
const OV_PIN = '2026-11-18.0';
function ovArchive(PM){
  let open = null;
  const base = CFG.overtureBase || 'https://overturemaps-extras-us-west-2.s3.us-west-2.amazonaws.com/tiles/';
  const at = async rel => { const pm = new PM.PMTiles(base + rel + '/buildings.pmtiles'); await pm.getHeader(); return pm; };
  const find = async () => {
    try { return await at(CFG.overture || OV_PIN); } catch (e) {}
    /* <Prefix>tiles/2026-11-18.0/</Prefix> and so on, one for each release the archive holds */
    const r = await fetch(base.replace(/tiles\/$/, '') + '?list-type=2&prefix=tiles/&delimiter=/');
    const rels = r.ok ? [...(await r.text()).matchAll(/<Prefix>tiles\/(\d{4}-\d\d-\d\d\.\d+)\/<\/Prefix>/g)].map(m => m[1]).sort() : [];
    if (!rels.length) throw new Error('no Overture release in the archive');
    return at(rels[rels.length - 1]);
  };
  return { getZxy: async (z, x, y) => (await (open || (open = find().catch(e => { open = null; throw e; })))).getZxy(z, x, y) };
}
let ovP = null;
function overture(){
  return ovP || (ovP = Promise.all([
    import('https://cdn.jsdelivr.net/npm/pmtiles@4.3.0/+esm'),
    import('https://cdn.jsdelivr.net/npm/@mapbox/vector-tile@2.0.3/+esm'),
    import('https://cdn.jsdelivr.net/npm/pbf@4.0.1/+esm'),
  ]).then(([PM, VT, P]) => ({
    pm: ovArchive(PM),
    VT, Pbf: P.default || P.Pbf || P,
  })).catch(e => { ovP = null; throw e; }));
}
/* the height ladder: a measured or mapped height, then floors, then what this kind of building
   usually is, then a house */
const OV_GUESS = { house: 7, detached: 7, semidetached_house: 7, terrace: 8, bungalow: 4.5, residential: 8, apartments: 12,
  garage: 3, garages: 3, shed: 3, hut: 3, carport: 3, roof: 4, outbuilding: 3, barn: 8, farm_auxiliary: 6, greenhouse: 4,
  commercial: 10, office: 14, retail: 7, supermarket: 8, hotel: 10, industrial: 9, warehouse: 9, factory: 10,
  church: 16, chapel: 9, cathedral: 30, mosque: 14, temple: 10, school: 9, university: 14, college: 12, hospital: 18,
  stadium: 20, sports_hall: 10, parking: 10, transportation: 8, train_station: 14, civic: 12, public: 12, castle: 18 };
/* Guesses are only for buildings with no height and no floor count, which in a city are rare and in
   the countryside are most of them: so a hotel is a three-storey one (an observatory residence on La
   Palma came out at 20 m), and a small footprint is a small building whatever it is called. */
function ringArea(rg){ if (!rg) return 0; let a = 0; for (let i = 0, j = rg.length - 1; i < rg.length; j = i++) a += (rg[j][0] + rg[i][0]) * (rg[j][1] - rg[i][1]); return Math.abs(a) / 2; }
function ovHeight(q, area){
  const h = +q.height, mh = +q.min_height || 0;
  if (h > 1 && h < 900) return [h, 'm'];
  const fl = +q.num_floors;
  if (fl > 0 && fl < 200) return [mh + fl * 3.2 + 1, 'f'];
  let g = OV_GUESS[q.class] || OV_GUESS[q.subtype] || 7;
  if (area > 0) g = area < 12 ? Math.min(g, 2.5) : area < 30 ? Math.min(g, 3.5) : area < 60 ? Math.min(g, 5) : g;
  return [g, 'g'];
}
/* A tile from the worker's own copy where it has the buildings route, otherwise straight from
   Overture. The worker answers 204 for a tile with nothing in it, and 404 if it has no buildings
   route yet, which sends every later tile straight to Overture for this session. */
let ovViaProxy = null, ovProxyBad = 0;
async function ovTile(pm, z, tx, ty){
  if (CFG.proxy && ovViaProxy !== false) {
    /* 20 seconds, then dropped: a request left hanging holds its place on the connection (see gtOpen) */
    const ac = typeof AbortController !== 'undefined' ? new AbortController() : null, tm = ac ? setTimeout(() => ac.abort(), 20000) : 0;
    try {
      const r = await fetch(CFG.proxy + '/buildings/' + z + '/' + tx + '/' + ty, ac ? { signal: ac.signal } : undefined);
      if (r.status === 204) { ovViaProxy = true; ovProxyBad = 0; return null; }
      if (r.ok) {
        ovViaProxy = true; ovProxyBad = 0;
        let b = new Uint8Array(await r.arrayBuffer());
        /* normally unpacked by the browser on the way in; if it arrives still packed, unpack it here */
        if (b[0] === 0x1f && b[1] === 0x8b && typeof DecompressionStream !== 'undefined')
          b = new Uint8Array(await new Response(new Blob([b]).stream().pipeThrough(new DecompressionStream('gzip'))).arrayBuffer());
        return b;
      }
      /* a worker that keeps failing (its own release gone from the archive, as in December 2026) is not asked again this visit */
      if (r.status === 404 || (r.status >= 500 && ++ovProxyBad >= 4)) ovViaProxy = false;
    } catch (e) {} finally { if (tm) clearTimeout(tm); }
  }
  const r = await pm.getZxy(z, tx, ty);
  return r && r.data ? new Uint8Array(r.data) : null;
}
/* Lighthouses and observatory domes, which the building data has as outlines with no height (or not
   at all). From noctography-structures.json: lighthouses at their OpenStreetMap positions with Wikidata
   heights, and the telescopes on La Palma and Tenerife from
   OpenStreetMap with enclosure sizes. Drawn out to 20 km whatever their height: a lighthouse on a
   far headland is exactly what a long lens is pointed at. */
const STRUCT_URL = (() => { try { return new URL('noctography-structures.json?v=6', document.currentScript && document.currentScript.src || location.href).href; } catch (e) { return 'noctography-structures.json?v=4'; } })();
let structP = null;
function circle(lat, lon, r, n){
  const pts = new Float64Array(n * 2), cl = Math.cos(lat * D2R);
  for (let i = 0; i < n; i++) { const a = i / n * 2 * Math.PI; pts[i * 2] = lon + r * Math.sin(a) / (111320 * cl); pts[i * 2 + 1] = lat + r * Math.cos(a) / 111320; }
  return pts;
}
async function farStructures(o){
  const S = await (structP || (structP = fetch(STRUCT_URL).then(r => r.ok ? r.json() : null).catch(() => null)));
  if (!S) { structP = null; return { list: [] }; }
  const lat = o.lat, lon = o.lon, cl = Math.cos(lat * D2R), list = [];
  const near = (la, lo) => { const d = Math.hypot((la - lat) * 111320, (lo - lon) * 111320 * cl); return d <= o.rMax ? d : -1; };
  for (const [la, lo, h] of S.L || []) {
    const d = near(la, lo); if (d < 0) continue;
    const rb = clampS(h * 0.14, 2, 8);
    list.push({ h, mh: 0, pts: circle(la, lo, rb, 10), c: [lo, la], d, taper: 0.72, roof: { shape: 'dome', rh: Math.min(h * 0.25, rb) } });
  }
  for (const [la, lo, h, dia, kind] of S.O || []) {
    const d = near(la, lo); if (d < 0) continue;
    const rb = Math.max(1.5, dia / 2);
    list.push(kind === 'T'
      ? { h, mh: 0, pts: circle(la, lo, rb, 10), c: [lo, la], d, taper: 0.9, roof: { shape: 'flat', rh: 0 } }
      : { h, mh: 0, pts: circle(la, lo, rb, 14), c: [lo, la], d, roof: { shape: 'dome', rh: Math.min(h * 0.6, rb) } });
  }
  /* landmarks from hand profiles (v3): the decks, cables and arches of the great bridges, the Opera
     House shells, the Statue of Liberty above its pedestal, the Angel of the North. Each part is a
     block from its bottom to its top, in metres above sea level or above the ground under it */
  for (const [nm, abs, parts] of S.P || []) for (const [h, mh, taper, shape, rh, ll] of parts) {
    const m = ll.length / 2, pts = new Float64Array(m * 2); let cla = 0, clo = 0;
    for (let i = 0; i < m; i++) { pts[i * 2] = ll[i * 2 + 1]; pts[i * 2 + 1] = ll[i * 2]; cla += ll[i * 2]; clo += ll[i * 2 + 1]; }
    cla /= m; clo /= m; const d = near(cla, clo); if (d < 0) continue;
    list.push({ h, mh, pts, c: [clo, cla], d, taper, roof: { shape, rh }, abs: !!abs, hand: nm });
  }
  /* foreground models (noctography-foregrounds.js): each one in range joins the list as the outline of a landmark
     drawn by hand, a centimetre high, so the rule below and the ones in Scout HD take Scout's own copy of it out */
  const NF = window.NoctoForegrounds;
  if (NF && NF.structures) { try { const all = await NF.structures(o, list); if (all && all !== list) { list.length = 0; for (const q of all) list.push(q); } } catch (e) {} }
  /* a lighthouse or a dome drawn by hand is not drawn again from the list beside it */
  const hands = list.filter(q => q.hand);
  return { list: hands.length ? list.filter(q => q.hand || !hands.some(h2 => Math.hypot((h2.c[1] - q.c[1]) * 111320, (h2.c[0] - q.c[0]) * 111320 * cl) < 30)) : list };
}
const clampS = (v, a, b) => Math.max(a, Math.min(b, v));
/* Buildings beyond the inner ring, for skylines across a harbour or a river: outlines and heights
   only, for Scout to stand up as blocks. Only the zoom-14 tiles carry heights, so those are read out
   to rMax. The further away, the taller a building has to be to reach the skyline: 10 m to 3 km,
   then 0.3 per cent of the distance (24 m at 8 km). o: { lat, lon, rMax, skip: {n,s,w,e}, cap, par } */
async function farBuildings(o){
  const { pm, VT, Pbf } = await overture();
  const z = 14, n = 1 << z, lat = o.lat, lon = o.lon, cl = Math.cos(lat * D2R), sk = o.skip;
  const txOf = lo => Math.floor((lo + 180) / 360 * n), tyOf = la => { const s = Math.sin(la * D2R); return Math.floor((1 - Math.log((1 + s) / (1 - s)) / (2 * Math.PI)) / 2 * n); };
  const tLat = y => R2D * Math.atan(Math.sinh(Math.PI - 2 * Math.PI * y / n));
  const dm = (la, lo) => Math.hypot((la - lat) * 111320, (lo - lon) * 111320 * cl);
  const inSkip = (la, lo) => sk && la < sk.n && la > sk.s && lo > sk.w && lo < sk.e;
  const dLat = o.rMax / 111320, dLon = o.rMax / (111320 * cl), jobs = [];
  for (let tx = txOf(lon - dLon); tx <= txOf(lon + dLon); tx++) for (let ty = tyOf(lat + dLat); ty <= tyOf(lat - dLat); ty++) {
    const w = tx / n * 360 - 180, e = (tx + 1) / n * 360 - 180, N = tLat(ty), S = tLat(ty + 1);
    if (sk && N < sk.n && S > sk.s && w > sk.w && e < sk.e) continue;
    if (dm(Math.max(S, Math.min(N, lat)), Math.max(w, Math.min(e, lon))) > o.rMax) continue;
    jobs.push([tx, ty]);
  }
  const list = [];
  const one = async ([tx, ty]) => {
    let data = null;
    try { data = await ovTile(pm, z, tx, ty); } catch (e) { return; }
    if (!data || !data.length) return;
    let T; try { T = new VT.VectorTile(new Pbf(data)); } catch (e) { return; }
    const i0 = list.length;
    ['building', 'building_part'].forEach(name => {
      const L = T.layers[name]; if (!L) return;
      const ext = L.extent;
      for (let k = 0; k < L.length; k++) {
        const f = L.feature(k), q = f.properties;
        if (f.type !== 3 || q.is_underground === true || q.is_underground === 'true') continue;
        const [h, how] = ovHeight(q);
        if (name === 'building_part' && how === 'g') continue;
        if (h < 10) continue;
        const rings = f.loadGeometry(); if (!rings.length) continue;
        const area = rg => { let a = 0; for (let i = 0, j = rg.length - 1; i < rg.length; j = i++) a += (rg[j].x + rg[i].x) * (rg[j].y - rg[i].y); return a; };
        const s0 = Math.sign(area(rings[0]));
        rings.forEach(rg => {
          if (rg.length < 4 || Math.sign(area(rg)) !== s0) return;
          const m = rg.length - (rg[0].x === rg[rg.length - 1].x && rg[0].y === rg[rg.length - 1].y ? 1 : 0);
          if (m < 3) return;
          const pts = new Float64Array(m * 2); let cx = 0, cy = 0;
          for (let i = 0; i < m; i++) {
            const lo = (tx + rg[i].x / ext) / n * 360 - 180, la = R2D * Math.atan(Math.sinh(Math.PI - 2 * Math.PI * (ty + rg[i].y / ext) / n));
            pts[i * 2] = lo; pts[i * 2 + 1] = la; cx += lo; cy += la;
          }
          cx /= m; cy /= m;
          const d = dm(cy, cx);
          if (d > o.rMax || inSkip(cy, cx) || h < Math.max(10, d * 0.003)) return;
          let a0 = 1e9, a1 = -1e9, b0 = 1e9, b1 = -1e9;
          for (let i = 0; i < m; i++) { const lo = pts[i * 2], la = pts[i * 2 + 1]; if (lo < a0) a0 = lo; if (lo > a1) a1 = lo; if (la < b0) b0 = la; if (la > b1) b1 = la; }
          const mh = Math.max(0, +q.min_height || 0), wM = Math.max(1, Math.min((a1 - a0) * 111320 * cl, (b1 - b0) * 111320));
          let ar = 0; for (let i = 0, j = m - 1; i < m; j = i++) ar += (pts[j * 2] - pts[i * 2]) * (pts[j * 2 + 1] + pts[i * 2 + 1]);
          const e = { h, mh, pts, c: [cx, cy], d, roof: roofOf(q, h, mh, wM), ar: Math.abs(ar) / 2 * 111320 * 111320 * cl };
          if (name === 'building_part') e.part = 1; else e.bb = [a0, a1, b0, b1];
          list.push(e);
        });
      }
    });
    /* A building drawn in parts is left to its parts, which know its shape: the Shard is eight leaning shards
       to 310 m, and its whole outline at the full height stood a 310 m block round them. An outline goes when
       two or more parts stand inside it (ovPartsWin). A podium under a tower keeps its own outline, as it is
       lower than the tower */
    const parts = list.slice(i0).filter(q => q.part);
    if (parts.length > 1) for (let k = list.length - 1; k >= i0; k--) {
      const q = list[k], bb = q.bb; if (!bb) continue;
      const inn = parts.filter(p => p.c[0] > bb[0] && p.c[0] < bb[1] && p.c[1] > bb[2] && p.c[1] < bb[3]);
      if (ovPartsWin(inn, q.h, q.ar)) list.splice(k, 1);
    }
  };
  /* nearest tiles first, and a pool rather than batches: a batch waited for its slowest tile (Seattle, 98 tiles, about 10 s) */
  jobs.sort((p, q) => Math.hypot(p[0] - txOf(lon), p[1] - tyOf(lat)) - Math.hypot(q[0] - txOf(lon), q[1] - tyOf(lat)));
  let next = 0; const lane = async () => { while (next < jobs.length) await one(jobs[next++]); };
  await Promise.all(Array.from({ length: Math.max(1, o.par || 4) }, lane));
  if (o.cap && list.length > o.cap) { list.sort((a, b) => b.h / Math.max(1, b.d) - a.h / Math.max(1, a.d)); list.length = o.cap; }
  return { list, tiles: jobs.length };
}
/* An outline whose parts say more than it does. Before 15 December 2026 an outline went only when a part stood as
   tall as it, so a tower whose outline carries its full height and whose parts stop a little short stayed a solid
   column: the Space Needle's outline is 184 m, its legs, saucer and top stop at 170 m. Now it goes when two or more
   parts with heights of their own stand inside it, the tallest reaches three quarters of its height, and together
   they cover half its outline or more. inn: [{ h, ar }]; ar in any unit, the same as the outline's */
function ovPartsWin(inn, h, ar){
  /* a part that starts in the air (mh, 3 m or more) counts only where a part standing on the ground reaches up to it: the
     Space Needle's saucer stands on its legs, but Torre del Oro's two top parts have only the outline under them, which
     must then stay, or they float with nothing below (15 December 2026) */
  const gt = inn.reduce((m, p) => p.mh >= 3 ? m : Math.max(m, p.h), 0);
  inn = inn.filter(p => !(p.mh >= 3) || gt >= p.mh - 3);
  if (inn.length < 2) return false;
  let top = 0, sum = 0; for (const p of inn) { if (p.h > top) top = p.h; sum += p.ar || 0; }
  /* parts that rise well above their outline: the outline is the base they stand on, not a column they replace, so it stays
     and they are drawn on top. Flinders Street Station's outline is 20 m with a 35 m clock tower and two 24 m wings covering a
     fifth of it; dropping it took most of the station away and left its dome in the air (20 December 2026) */
  if (top > h + 3) return false;
  return top >= h - 1 || (top >= h * 0.75 && sum >= ar * 0.5);
}
const tileArea = rg => { let a = 0; for (let i = 0, j = rg.length - 1; i < rg.length; j = i++) a += (rg[j].x - rg[i].x) * (rg[j].y + rg[i].y); return Math.abs(a) / 2; };
/* the building outlines in one tile that its parts stand in for, by index */
function ovDrop(T){
  const drop = new Set(), P = T.layers.building_part, B = T.layers.building;
  if (!P || !B || P.length < 2) return drop;
  const pp = [];
  for (let k = 0; k < P.length; k++) {
    const f = P.feature(k); if (f.type !== 3) continue;
    const [h, how] = ovHeight(f.properties); if (how === 'g') continue;
    const rg = f.loadGeometry()[0]; if (!rg || rg.length < 3) continue;
    let x = 0, y = 0; for (const p of rg) { x += p.x; y += p.y; }
    pp.push({ x: x / rg.length, y: y / rg.length, h, ar: tileArea(rg), mh: Math.max(0, +f.properties.min_height || 0) });
  }
  if (pp.length < 2) return drop;
  for (let k = 0; k < B.length; k++) {
    const f = B.feature(k); if (f.type !== 3) continue;
    const rg = f.loadGeometry()[0]; if (!rg || rg.length < 3) continue;
    let x0 = 1e9, x1 = -1e9, y0 = 1e9, y1 = -1e9; for (const p of rg) { if (p.x < x0) x0 = p.x; if (p.x > x1) x1 = p.x; if (p.y < y0) y0 = p.y; if (p.y > y1) y1 = p.y; }
    const inn = pp.filter(p => p.x > x0 && p.x < x1 && p.y > y0 && p.y < y1);
    if (ovPartsWin(inn, ovHeight(f.properties)[0], tileArea(rg))) drop.add(k);
  }
  return drop;
}
async function overtureBuildings(ctx){
  const { pm, VT, Pbf } = await overture();
  const z = 14, n = 1 << z, c = ctx.geo, W = ctx.W, out = new Float32Array(W * W).fill(NaN);
  const txOf = lo => Math.floor((lo + 180) / 360 * n), tyOf = la => { const s = Math.sin(la * D2R); return Math.floor((1 - Math.log((1 + s) / (1 - s)) / (2 * Math.PI)) / 2 * n); };
  const PX = lon => (lon - ctx.lonOf[0]) / (ctx.lonOf[W - 1] - ctx.lonOf[0]) * (W - 1);
  const yOfLat = la => { let lo = 0, hi = W - 1; while (hi - lo > 1) { const m = (lo + hi) >> 1; if (ctx.latOf[m] > la) lo = m; else hi = m; } return lo + (ctx.latOf[lo] - la) / (ctx.latOf[lo] - ctx.latOf[hi] || 1); };
  const stats = { m: 0, f: 0, g: 0, ml: 0 };
  let count = 0;
  /* parts that start well above the ground (hang): the Space Needle's top, a skybridge, the upper floors of a tower that
     oversail its base. A height for each patch of ground cannot hold them without filling down to the ground, which stood
     the Needle up as a column as wide as its top. They are handed to Scout HD instead, to be stood up as blocks from their
     own lowest height (15 December 2026). k: the pixel under the middle, so a national survey that covers it wins */
  const hang = [];
  const hangOf = (f, tx, ty, ext, q, h, mh) => {
    const rg = (f.loadGeometry() || [])[0]; if (!rg || rg.length < 3) return;
    const m = rg.length - (rg[0].x === rg[rg.length - 1].x && rg[0].y === rg[rg.length - 1].y ? 1 : 0); if (m < 3) return;
    const pts = new Float64Array(m * 2); let cx = 0, cy = 0, a0 = 1e9, a1 = -1e9, b0 = 1e9, b1 = -1e9;
    for (let i = 0; i < m; i++) {
      const lo = (tx + rg[i].x / ext) / n * 360 - 180, la = R2D * Math.atan(Math.sinh(Math.PI - 2 * Math.PI * (ty + rg[i].y / ext) / n));
      pts[i * 2] = lo; pts[i * 2 + 1] = la; cx += lo; cy += la; if (lo < a0) a0 = lo; if (lo > a1) a1 = lo; if (la < b0) b0 = la; if (la > b1) b1 = la;
    }
    cx /= m; cy /= m; if (cy > c.n || cy < c.s || cx < c.w || cx > c.e) return;
    const wM = Math.max(1, Math.min((a1 - a0) * 111320 * Math.cos(cy * D2R), (b1 - b0) * 111320));
    const pi = Math.max(0, Math.min(W - 1, Math.round(PX(cx)))), pj = Math.max(0, Math.min(W - 1, Math.round(yOfLat(cy))));
    hang.push({ h, mh, pts, c: [cx, cy], roof: roofOf(q, h, mh, wM), hang: 1, k: pj * W + pi });
  };
  const jobs = [];
  for (let tx = txOf(c.w); tx <= txOf(c.e); tx++) for (let ty = tyOf(c.n); ty <= tyOf(c.s); ty++) jobs.push([tx, ty]);
  await Promise.all(jobs.map(async ([tx, ty]) => {
    let data = null;
    try { data = await ovTile(pm, z, tx, ty); } catch (e) { return; }
    if (!data || !data.length) return;
    let T;
    try { T = new VT.VectorTile(new Pbf(data)); } catch (e) { return; }
    /* whole buildings first, then their parts on top: a tower on a podium is two parts, and only
       the parts know the tower is the tall bit. An outline its parts stand in for is left out (ovDrop) */
    const drop = ovDrop(T);
    ['building', 'building_part'].forEach(name => {
      const L = T.layers[name]; if (!L) return;
      const ext = L.extent;
      for (let k = 0; k < L.length; k++) {
        const f = L.feature(k), q = f.properties;
        if (q.is_underground === true || q.is_underground === 'true' || f.type !== 3) continue;
        if (name === 'building' && drop.has(k)) continue;
        const [h0, how] = ovHeight(q);
        /* a part with no height of its own says nothing new: guessing 7 m for it would flatten a
           tower or a sail down to a shed */
        if (name === 'building_part' && how === 'g') continue;
        const rings = f.loadGeometry().map(rg => rg.map(p => {
          const lon = (tx + p.x / ext) / n * 360 - 180, yy = Math.PI - 2 * Math.PI * (ty + p.y / ext) / n;
          return [PX(lon) + 0.5, yOfLat(R2D * Math.atan(Math.sinh(yy))) + 0.5];
        }));
        const h = how === 'g' ? ovHeight(q, ringArea(rings[0]) * (ctx.m || 1) * (ctx.m || 1))[0] : h0;
        const mh0 = Math.max(0, +q.min_height || 0);
        /* a part with no thickness of its own (a deck or floor plate, as the Needle's has at 154 m) is stood up 1 m thick */
        if (name === 'building_part' && mh0 >= 3) { hangOf(f, tx, ty, ext, q, Math.max(h, mh0 + 1), mh0); continue; }
        fillRings(out, W, rings, h, (() => { let x0 = 1e9, x1 = -1e9, y0 = 1e9, y1 = -1e9; (rings[0] || []).forEach(p => { if (p[0] < x0) x0 = p[0]; if (p[0] > x1) x1 = p[0]; if (p[1] < y0) y0 = p[1]; if (p[1] > y1) y1 = p[1]; }); return roofOf(q, h, Math.max(0, +q.min_height || 0), Math.max(1, Math.min(x1 - x0, y1 - y0)) * (ctx.m || 1)); })());
        if (name === 'building' && rings[0] && rings[0].some(p => p[0] >= 0 && p[0] < W && p[1] >= 0 && p[1] < W)) { count++; stats[how]++; if (/Microsoft|Google|Esri/.test(q['@geometry_source'] || '')) stats.ml++; }
      }
    });
  }));
  if (!count) return null;
  const fmt = v => v.toLocaleString('en-GB');
  return { heights: out, count, src: 'overture', stats, hang: hang.length ? hang : null,
    name: fmt(count) + ' Overture buildings (' + fmt(stats.m) + ' measured, ' + fmt(stats.f) + ' from floors, ' + fmt(stats.g) + ' guessed)',
    credit: 'Buildings \u00a9 Overture Maps Foundation, from OpenStreetMap, Microsoft, Google and Esri Community Maps' };
}
/* The Overpass API: two public servers direct from the browser first, which works, then through the
   worker (on 18 October the servers gave a Cloudflare worker 500 or refused it outright). An answer
   counts only if it parses and carries elements. */
const OVERPASS = ['https://overpass.private.coffee/api/interpreter', 'https://overpass-api.de/api/interpreter'];
async function overpass(q, ms){
  /* a busy server can answer 200 with no elements and a runtime error in its remark: that is a
     failure, not an empty place, and is never kept for offline use */
  const O = window.NoctoOffline, urls = OVERPASS.concat(CFG.proxy ? [CFG.proxy.replace(/\/$/, '') + '/overpass'] : []).map(b => b + '?data=' + encodeURIComponent(q));
  const good = buf => { try { const j = JSON.parse(new TextDecoder().decode(buf)); return j && Array.isArray(j.elements) && !/runtime error|timed out|out of memory|rate.?limit/i.test(j.remark || '') ? j : null; } catch (e) { return null; } };
  if (O) for (const u of urls) { const hit = await O.get(u), j = hit && good(hit); if (j) return j; }
  for (const u of urls) {
    const ac = new AbortController(), t = setTimeout(() => ac.abort(), ms);
    try { const r = await fetch(u, { signal: ac.signal }); if (!r.ok) continue; const buf = await r.arrayBuffer(), j = good(buf); if (!j) continue; if (O) O.put(u, buf); return j; }
    catch (e) {} finally { clearTimeout(t); }
  }
  return null;
}
/* Towers, masts, chimneys and water towers from OpenStreetMap, the only place their heights are kept.
   One Overpass question per place, out to 20 km, for those with a height tag. Kept if 15 m or more and
   tall enough for their distance to reach the skyline (0.2 per cent: 40 m at 20 km); duplicates within
   30 m merged, tallest kept. Shaped by kind: a mast a thin taper, a chimney a tapering column, a
   cooling tower a wide short one, other towers in between. */
const towerP = new Map();
const tagHeight = s => { const t = String(s || '').trim().toLowerCase().replace(',', '.'), v = parseFloat(t); return v > 0 ? (/(ft|feet|'|\u2032)$/.test(t) ? v * 0.3048 : v) : NaN; };
async function osmTowers(o){
  const lat = o.lat, lon = o.lon, rMax = o.rMax || 20000, k = lat.toFixed(3) + ',' + lon.toFixed(3) + ',' + Math.round(rMax);
  let p = towerP.get(k);
  if (!p) { p = overpass('[out:json][timeout:25];nwr["man_made"~"^(mast|tower|chimney|water_tower)$"]["height"](around:' + Math.round(rMax) + ',' + lat.toFixed(5) + ',' + lon.toFixed(5) + ');out center tags;', 20000); towerP.set(k, p); }
  const j = await p;
  if (!j) { towerP.delete(k); return []; }
  const cl = Math.cos(lat * D2R), keep = [];
  for (const el of j.elements) {
    const t = el.tags || {}, la = el.lat != null ? el.lat : el.center && el.center.lat, lo = el.lon != null ? el.lon : el.center && el.center.lon;
    if (la == null || lo == null || t.ruins === 'yes' || t['demolished:man_made'] || t['removed:man_made']) continue;
    const h = tagHeight(t.height); if (!(h >= 15 && h <= 700)) continue;
    const d = Math.hypot((la - lat) * 111320, (lo - lon) * 111320 * cl); if (d > rMax || h < d * 0.002) continue;
    const mm = t.man_made, tt = t['tower:type'] || '', con = t['tower:construction'] || '';
    let rb, taper, roof = { shape: 'flat', rh: 0 };
    if (mm === 'chimney') { rb = clampS(h * 0.045, 1.5, 9); taper = 0.55; }
    else if (mm === 'water_tower') { rb = clampS(h * 0.22, 3, 12); taper = 1; roof = { shape: 'dome', rh: Math.min(h * 0.15, rb) }; }
    else if (tt === 'cooling') { rb = clampS(h * 0.4, 15, 60); taper = 0.62; }
    else if (mm === 'mast' || /lattice|guyed/.test(con)) { rb = clampS(h * 0.006, 0.8, 3); taper = 0.3; }
    else { rb = clampS(h * 0.035, 2, 12); taper = 0.6; }
    keep.push({ la, lo, h, d, rb, taper, roof });
  }
  keep.sort((a, b) => b.h - a.h);
  const list = [];
  for (const s of keep) {
    if (list.some(q => Math.hypot((q.c[1] - s.la) * 111320, (q.c[0] - s.lo) * 111320 * cl) < 30)) continue;
    list.push({ h: s.h, mh: 0, pts: circle(s.la, s.lo, s.rb, 10), c: [s.lo, s.la], d: s.d, taper: s.taper, roof: s.roof });
  }
  return list;
}
/* Fallback: OpenStreetMap buildings, through overpass() above */
async function osmBuildings(ctx){
  const c = ctx.geo, q = '[out:json][timeout:25];(way[building](' + [c.s, c.w, c.n, c.e].map(v => v.toFixed(5)).join(',') + ');rel[building](' + [c.s, c.w, c.n, c.e].map(v => v.toFixed(5)).join(',') + '););out geom tags;';
  const j = await overpass(q, 35000);
  if (!j || !j.elements || !j.elements.length) return null;
  const W = ctx.W, out = new Float32Array(W * W).fill(NaN);
  const PX = lon => (lon - ctx.lonOf[0]) / (ctx.lonOf[W - 1] - ctx.lonOf[0]) * (W - 1);
  const yOfLat = la => { let lo = 0, hi = W - 1; while (hi - lo > 1) { const m = (lo + hi) >> 1; if (ctx.latOf[m] > la) lo = m; else hi = m; } return lo + (ctx.latOf[lo] - la) / (ctx.latOf[lo] - ctx.latOf[hi] || 1); };
  let count = 0;
  const heightOf = t => {
    const h = parseFloat((t.height || '').replace(',', '.'));
    if (h > 1 && h < 400) return h;
    const lv = parseFloat(t['building:levels']);
    if (lv > 0 && lv < 120) return lv * 3 + (t['roof:levels'] ? 1.5 : 1);
    return { church: 16, cathedral: 30, castle: 18, industrial: 9, warehouse: 9, retail: 7, commercial: 12, apartments: 15, garage: 3, shed: 3, hut: 3 }[t.building] || 7;
  };
  const fill = (ring, h) => {
    const pts = ring.map(p => [PX(p.lon) + 0.5, yOfLat(p.lat) + 0.5]);
    const y0 = Math.max(0, Math.floor(Math.min(...pts.map(p => p[1])))), y1 = Math.min(W - 1, Math.ceil(Math.max(...pts.map(p => p[1]))));
    for (let y = y0; y <= y1; y++) {
      const yc = y + 0.5, xs = [];
      for (let k = 0, m = pts.length - 1; k < pts.length; m = k++) {
        const a = pts[m], b = pts[k];
        if ((a[1] > yc) !== (b[1] > yc)) xs.push(a[0] + (yc - a[1]) / (b[1] - a[1]) * (b[0] - a[0]));
      }
      xs.sort((a, b) => a - b);
      for (let k = 0; k + 1 < xs.length; k += 2) {
        const xa = Math.max(0, Math.ceil(xs[k] - 0.5)), xb = Math.min(W - 1, Math.floor(xs[k + 1] - 0.5));
        for (let x = xa; x <= xb; x++) { const i = y * W + x; out[i] = out[i] === out[i] ? Math.max(out[i], h) : h; }
      }
    }
  };
  j.elements.forEach(el => {
    const h = heightOf(el.tags || {});
    if (el.type === 'way' && el.geometry && el.geometry.length > 2) { fill(el.geometry, h); count++; }
    else if (el.type === 'relation' && el.members) el.members.filter(m => m.role === 'outer' && m.geometry && m.geometry.length > 2).forEach(m => { fill(m.geometry, h); count++; });
  });
  return count ? { heights: out, count } : null;
}

/* Services that refuse browser requests go through the worker's /fetch route */
function viaProxy(kind){
  return async ctx => {
    if (!CFG.proxy) return null;
    const realFetch = fetchBuf;
    return kind(ctx, url => realFetch(CFG.proxy.replace(/\/$/, '') + '/fetch?url=' + encodeURIComponent(url), 40000));
  };
}
/* WCS 1.0 on ArcGIS servers, which reproject to Web Mercator when asked; 2.0 there refuses it */
function wcs1Via(base, id){
  return viaProxy(async (ctx, get) => {
    const b = ctx.box;
    const url = base + '?service=WCS&request=GetCoverage&version=1.0.0&coverage=' + encodeURIComponent(id) + '&crs=EPSG:3857&bbox=' +
      [b.x0, b.y0, b.x1, b.y1].map(v => v.toFixed(2)).join(',') + '&width=' + ctx.W + '&height=' + ctx.W + '&format=GeoTIFF';
    const t = clean(await decodeTiff(await get(url)));
    return t && t.W === ctx.W && t.H === ctx.W ? t.data : null;
  });
}
function wcs3857Via(base, id, ax){
  return viaProxy(async (ctx, get) => {
    const b = ctx.box;
    const url = base + '?service=WCS&request=GetCoverage&version=2.0.1&CoverageId=' + encodeURIComponent(id) +
      '&format=image/tiff&subsettingCrs=' + C3857 + '&outputCrs=' + C3857 +
      '&subset=' + ax[0] + '(' + b.x0.toFixed(2) + ',' + b.x1.toFixed(2) + ')&subset=' + ax[1] + '(' + b.y0.toFixed(2) + ',' + b.y1.toFixed(2) + ')' +
      '&scalesize=' + ax[0] + '(' + ctx.W + '),' + ax[1] + '(' + ctx.W + ')';
    const t = clean(await decodeTiff(await get(url)));
    return t && t.W === ctx.W && t.H === ctx.W ? t.data : null;
  });
}

/* Denmark answers only on its own grid (ETRS89 UTM 32), so ask on that grid and resample */
async function dkWcs(ctx, coverage){
  const c = ctx.geo, pts = [[c.n, c.w], [c.n, c.e], [c.s, c.w], [c.s, c.e]].map(p => utm32(p[0], p[1]));
  const E0 = Math.floor(Math.min(...pts.map(p => p[0])) - 10), E1 = Math.ceil(Math.max(...pts.map(p => p[0])) + 10);
  const N0 = Math.floor(Math.min(...pts.map(p => p[1])) - 10), N1 = Math.ceil(Math.max(...pts.map(p => p[1])) + 10);
  const k = Math.max(0.4, ctx.m), w = Math.min(2048, Math.round((E1 - E0) / k)), h = Math.min(2048, Math.round((N1 - N0) / k));
  const t = clean(await decodeTiff(await fetchBuf('https://api.dataforsyningen.dk/dhm_wcs_DAF?service=WCS&request=GetCoverage&version=1.0.0&coverage=' + coverage +
    '&crs=EPSG:25832&bbox=' + [E0, N0, E1, N1].join(',') + '&width=' + w + '&height=' + h + '&format=GTiff&token=' + encodeURIComponent(CFG.tokens.dk), 40000)), -20);
  if (!t) return null;
  return resample(ctx, [{ W: t.W, H: t.H, data: t.data, px: (la, lo) => { const p = utm32(la, lo); return [(p[0] - E0) / (E1 - E0) * t.W, (N1 - p[1]) / (N1 - N0) * t.H]; } }]);
}

/* ---------------- the sources ---------------- */
const EA = 'https://environment.data.gov.uk/spatialdata/';
/* the page first, then the worker: the Environment Agency's coverage answers sometimes come back
   without the headers a web page needs, while the same request from the worker works */
function direct(base, id, ax){
  const a = wcs3857(base, id, ax), b = wcs3857(base, id, ax, u => CFG.proxy + '/fetch?url=' + encodeURIComponent(u));
  return async ctx => {
    /* a big read (Shotfinder's) asks both at once: a page request the answer's headers then refuse has
       already cost the whole of the server's time. The first to start answering is read and the other is
       cancelled, so the answer is downloaded once; if that one has no data after all, the other is asked */
    if (ctx.race && CFG.proxy) {
      const acs = [new AbortController(), new AbortController()]; let won = -1;
      const run = (f, i) => f({ ...ctx, signal: acs[i].signal, head: () => { if (won >= 0 && won !== i) return false; won = i; acs[1 - i].abort(); return true; } }).catch(() => null);
      const rr = await Promise.all([run(a, 0), run(b, 1)]);
      if (share(rr[0]) > 0.05) return rr[0]; if (share(rr[1]) > 0.05) return rr[1];
      if (won >= 0) { try { const q = await [a, b][1 - won]({ ...ctx, race: false }); if (share(q) > 0.05) return q; } catch (e) {} }
      return rr[0] || rr[1] || null;
    }
    let r = null, err = null;
    try { r = await a(ctx); } catch (e) { err = e; }
    if (share(r) > 0.05) return r;
    if (CFG.proxy) { try { const q = await b(ctx); if (share(q) > 0.05) return q; r = r || q; } catch (e) { err = e; } }
    if (err) throw err;
    return r;
  };
}
/* Canada's box reaches south over the northern US states, and asking the Canadian survey about Seattle or Chicago cost
   some seconds before the US source was tried. This says no only where the place is plainly south of the border; near the
   border and on the lakes it says yes, and the survey is asked as before. Rough on purpose: a wrong yes costs a wait, a
   wrong no would lose Canada its survey. */
function notUSA(lat, lon){
  if (lon < -122.76) return lat >= 48.2;
  if (lon < -95.16) return lat >= 48.99;
  if (lon < -89.5) return lat >= 47.95;
  if (lon < -84.8) return lat >= 46.4;
  if (lon < -83.6) return lat >= 45.9;
  if (lon < -82.7) return !(lat > 42.5 && lat < 45.3);
  if (lon < -82.4) return true;
  if (lon < -79.1) return lat >= 41.43 + (lon + 82.4) / 3;
  if (lon < -78.85) return true;
  if (lon < -76.5) return lat >= 43.3;
  if (lon < -74.7) return lat >= 43.95;
  if (lon < -67.5) return lat >= 44.98;
  return true;
}
/* South Tyrol (Autonome Provinz Bozen - Südtirol), added 20 December 2026. Two laser surveys on one WCS, each as a surface and
   as bare ground: a 2.5 m grid over the whole province, and a 0.5 m grid over the settled valleys only (Santa Maddalena has
   it; Seceda, the Drei Zinnen and Lake Braies do not). The ring asks for both and lays the fine one over the coarse. A grid
   coarser than 2 m a cell, or more than 4.5 km across (Shotfinder's), asks for the 2.5 m one alone: the server reads every 0.5 m cell under the box,
   and a 20 km box at 0.5 m did not answer in three minutes. Answers are asked for deflated, a third of the bytes.
   Scout's ground (Mapterhorn) already holds the province's 2.5 m bare ground; what this adds is the surface: trees,
   roofs and walls as surveyed. */
function bzWcs(kind){
  const base = 'https://geoservices9.civis.bz.it/geoserver/ows?geotiff:compression=DEFLATE', ax = ['X', 'Y', 'i', 'j'];
  const fine = wcs3857(base, 'p_bz-Elevation__Digital' + kind + 'Model-0.5m', ax), coarse = wcs3857(base, 'p_bz-Elevation__Digital' + kind + 'Model-2.5m', ax);
  return async ctx => {
    const side = (ctx.box.x1 - ctx.box.x0) * Math.cos(ctx.lat * D2R), m = side / ctx.W;
    const [a, b] = await Promise.all([m <= 2 && side <= 4500 ? fine(ctx).catch(() => null) : null, coarse(ctx).catch(() => null)]);
    if (!a || !b) return a || b;
    const out = Float32Array.from(b);
    for (let i = 0; i < out.length; i++) { const v = a[i]; if (v === v && v !== 0) out[i] = v; }
    return out;
  };
}
const SOURCES = [
  { id: 'ea', name: 'Environment Agency LIDAR', credit: 'LIDAR \u00a9 Environment Agency', box: [49.85, 55.82, -6.45, 1.8], scales: true,
    surface: direct(EA + 'lidar-composite-digital-surface-model-first-return-dsm-1m/wcs', 'df4e3ec3-315e-48aa-aaaf-b5ae74d7b2bb__Lidar_Composite_Elevation_FZ_DSM_1m', ['X', 'Y', 'i', 'j']),
    terrain: direct(EA + 'lidar-composite-digital-terrain-model-dtm-1m/wcs', '13787b9a-26a4-4775-8523-806d13af58fc__Lidar_Composite_Elevation_DTM_1m', ['X', 'Y', 'i', 'j']) },
  { id: 'sc', name: 'Scottish LiDAR', credit: 'LiDAR \u00a9 Scottish Government, OGL', box: [54.6, 60.9, -8.7, -0.7],
    surface: srsp('dsm'), terrain: srsp('dtm') },
  { id: 'fr', name: 'IGN France', credit: 'RGE ALTI, LiDAR HD \u00a9 IGN, Licence Ouverte', box: [41.3, 51.1, -5.2, 9.6], scales: true,
    surface: ignBil('ELEVATION.ELEVATIONGRIDCOVERAGE.HIGHRES.MNS'), terrain: ignBil('ELEVATION.ELEVATIONGRIDCOVERAGE.HIGHRES') },
  { id: 'ca', name: 'NRCan HRDEM (Canada)', credit: 'HRDEM \u00a9 Natural Resources Canada, OGL-Canada', box: [41.6, 83.2, -141.1, -52.5], where: notUSA,
    surface: hrdem('dsm'), terrain: hrdem('dtm') },
  { id: 'nl', name: 'AHN (Netherlands)', credit: 'AHN \u00a9 Rijkswaterstaat, CC0', box: [50.7, 53.7, 3.2, 7.3], scales: true,
    surface: wcs3857('https://service.pdok.nl/rws/ahn/wcs/v1_0', 'dsm_05m', ['x', 'y']),
    terrain: wcs3857('https://service.pdok.nl/rws/ahn/wcs/v1_0', 'dtm_05m', ['x', 'y']) },
  { id: 'nrw', name: 'Geobasis NRW', credit: 'DOM/DGM \u00a9 Geobasis NRW, dl-de/zero-2-0', box: [50.3, 52.6, 5.8, 9.5], scales: true,
    surface: wcs3857('https://www.wcs.nrw.de/geobasis/wcs_nw_dom', 'nw_dom', ['x', 'y']),
    terrain: wcs3857('https://www.wcs.nrw.de/geobasis/wcs_nw_dgm', 'nw_dgm', ['x', 'y']) },
  { id: 'be', name: 'Digitaal Vlaanderen', credit: 'DHMV \u00a9 Digitaal Vlaanderen', box: [50.67, 51.51, 2.54, 5.92],
    surface: wcsLatLon('https://geo.api.vlaanderen.be/el-dsm/wcs', 'EL.GridCoverage.DSM', { lat: 'y', lon: 'x', scale: true }, { lat: 0.000009, lon: 0.000014 }),
    terrain: wcsLatLon('https://geo.api.vlaanderen.be/el-dtm/wcs', 'EL.GridCoverage.DTM', { lat: 'y', lon: 'x', scale: true }, { lat: 0.000009, lon: 0.000014 }) },
  { id: 'ch', name: 'swisstopo', credit: 'swissSURFACE3D, swissALTI3D \u00a9 swisstopo', box: [45.8, 47.85, 5.9, 10.55], rock: { line: 2400, mixed: 2000, steep: 0.7 },
    surface: swissStac('ch.swisstopo.swisssurface3d-raster', /_0\.5_2056_5728\.tif$/),
    terrain: swissStac('ch.swisstopo.swissalti3d', /_2_2056_5728\.tif$/) },
  { id: 'bz', name: 'Autonome Provinz Bozen (South Tyrol)', credit: 'DOM, DGM \u00a9 Autonome Provinz Bozen - S\u00fcdtirol, CC0', box: [46.2, 47.1, 10.35, 12.5], scales: true, rock: { line: 2300, mixed: 2000, steep: 0.7 },
    surface: bzWcs('Elevation'), terrain: bzWcs('Terrain') },
  { id: 'dk', name: 'Dataforsyningen (Denmark)', credit: 'DHM \u00a9 Klimadatastyrelsen', box: [54.5, 57.8, 8.0, 15.2], needs: 'dk', scales: true,
    surface: ctx => dkWcs(ctx, 'dhm_overflade'), terrain: ctx => dkWcs(ctx, 'dhm_terraen') },
  { id: 'es', name: 'IGN Espa\u00f1a MDT', credit: 'MDT \u00a9 Instituto Geogr\u00e1fico Nacional', box: [35.85, 43.9, -9.4, 4.4], terrainOnly: true,
    terrain: wcsLatLon('https://servicios.idee.es/wcs-inspire/mdt', 'Elevacion4258_5', { lat: 'Lat', lon: 'Long' }, { lat: 0.000045, lon: 0.000045 }) },
  { id: 'es-can', name: 'IGN Espa\u00f1a MDT (Canarias)', credit: 'MDT \u00a9 Instituto Geogr\u00e1fico Nacional', box: [27.6, 29.5, -18.2, -13.3], terrainOnly: true,
    terrain: wcsLatLon('https://servicios.idee.es/wcs-inspire/mdt', 'Elevacion4258_5', { lat: 'Lat', lon: 'Long' }, { lat: 0.000045, lon: 0.000045 }) },
  { id: 'nz', name: 'LINZ (New Zealand)', credit: 'Elevation \u00a9 Toit\u016b Te Whenua LINZ, CC BY 4.0', box: [-47.5, -34.0, 166.0, 179.0],
    surface: nzSource('dsm'), terrain: nzSource('dem') },
  /* Sweden before Norway: their boxes overlap, and the Swedish catalogue says no in a fraction of a second */
  { id: 'se', name: 'Lantm\u00e4teriet (Sweden)', credit: 'Markh\u00f6jdmodell \u00a9 Lantm\u00e4teriet, CC BY 4.0', box: [55.3, 69.1, 10.9, 24.2], proxy: true, terrainOnly: true,
    terrain: seStac() },
  /* through the worker; the services answer, but not to web pages. Not yet tested end to end. */
  { id: 'no', name: 'Kartverket (Norway)', credit: 'H\u00f8ydedata \u00a9 Kartverket, CC BY 4.0', box: [57.9, 71.3, 4.5, 31.2], proxy: true,
    surface: wcs1Via('https://wcs.geonorge.no/skwms1/wcs.hoyde-dom-nhm-25833', 'nhm_dom_topo_25833'),
    terrain: wcs1Via('https://wcs.geonorge.no/skwms1/wcs.hoyde-dtm-nhm-25833', 'nhm_dtm_topo_25833') },
  { id: 'es-mds', name: 'IGN Espa\u00f1a MDS', credit: 'MDS \u00a9 Instituto Geogr\u00e1fico Nacional', box: [35.85, 43.9, -9.4, 4.4], proxy: true,
    surface: viaProxy(async (ctx, get) => { const b = ctx.geo, p = 0.0005; const t = clean(await decodeTiff(await get('https://servicios.idee.es/wcs-inspire/mds?service=WCS&request=GetCoverage&version=2.0.1&CoverageId=Elevacion4258_5&format=image/tiff&subset=Lat(' + (b.s - p) + ',' + (b.n + p) + ')&subset=Long(' + (b.w - p) + ',' + (b.e + p) + ')')));
      if (!t) return null; return resample(ctx, [{ W: t.W, H: t.H, data: t.data, px: (la, lo) => [(lo - b.w + p) / (b.e - b.w + 2 * p) * t.W, (b.n + p - la) / (b.n - b.s + 2 * p) * t.H] }]); }) },
  /* keyed: switched on by NoctoSurfaces.config({ tokens }). The Australian services answered from the
     browser asking for a token, so they should work once one is set; not yet tested with a key. */
  { id: 'nsw', name: 'NSW Spatial Services', credit: 'Elevation \u00a9 Spatial Services NSW, CC BY 4.0', box: [-37.6, -28.1, 140.9, 153.7], needs: 'nsw', terrainOnly: true,
    terrain: ctx => arcgis3857('https://portal.spatial.nsw.gov.au/server/rest/services/NSW_Elevation_Model/ImageServer', '&token=' + encodeURIComponent(CFG.tokens.nsw))(ctx) },
  { id: 'qld', name: 'Queensland Spatial', credit: 'Elevation \u00a9 State of Queensland, CC BY 4.0', box: [-29.2, -9.0, 137.9, 153.6], needs: 'qld', terrainOnly: true,
    terrain: ctx => arcgis3857('https://spatial.information.qld.gov.au/arcgis/rest/services/Elevation/QldDem/ImageServer', '&token=' + encodeURIComponent(CFG.tokens.qld))(ctx) },
  { id: 'fi', name: 'Maanmittauslaitos (Finland)', credit: 'Korkeusmalli \u00a9 Maanmittauslaitos, CC BY 4.0', box: [59.7, 70.1, 19.0, 31.6], needs: 'fi', terrainOnly: true,
    terrain: ctx => wcs3857('https://avoin-karttakuva.maanmittauslaitos.fi/ortokuvat-ja-korkeusmallit/wcs/v2?api-key=' + encodeURIComponent(CFG.tokens.fi), 'korkeusmalli_2m', ['E', 'N'])(ctx) },
  { id: 'es-mds-can', name: 'IGN Espa\u00f1a MDS', credit: 'MDS \u00a9 Instituto Geogr\u00e1fico Nacional', box: [27.6, 29.5, -18.2, -13.3], proxy: true,
    surface: viaProxy(async (ctx, get) => { const b = ctx.geo, p = 0.0005; const t = clean(await decodeTiff(await get('https://servicios.idee.es/wcs-inspire/mds?service=WCS&request=GetCoverage&version=2.0.1&CoverageId=Elevacion4258_5&format=image/tiff&subset=Lat(' + (b.s - p) + ',' + (b.n + p) + ')&subset=Long(' + (b.w - p) + ',' + (b.e + p) + ')')));
      if (!t) return null; return resample(ctx, [{ W: t.W, H: t.H, data: t.data, px: (la, lo) => [(lo - b.w + p) / (b.e - b.w + 2 * p) * t.W, (b.n + p - la) / (b.n - b.s + 2 * p) * t.H] }]); }) },
  /* the bare ground as before, and now the survey's own points over it where the USGS's public copy has them (usgsPoints) */
  { id: 'us', name: 'USGS 3DEP', credit: '3DEP \u00a9 USGS', box: [18.0, 72.0, -180.0, -64.0],
    terrain: ctx => usTerrain(ctx), surface: ctx => usgsPoints(ctx) },
];

/* ---------------- USGS 3DEP point clouds (15 December 2026) ----------------
   The US survey's laser points themselves, from the USGS's public copy on Amazon (usgs-lidar-public: one Entwine octree
   a survey, in Web Mercator, laszip files). Until now the US had the survey's bare ground only, with trees from Meta's
   satellite model and buildings from Overture, many of them guessed. The points give measured trees, roofs, rock spires
   and arches, as England has from the Environment Agency's survey.
   - Which survey: noctography-usgs.json, coarse outlines of the 2,287 surveys (to about 2 km), newest first; the octree
     itself says whether it has points at the place.
   - How much: an octree holds every point once, thinned into levels. Round the pin (PT.core metres each way) levels are
     read down to about a point a pixel, and round the subject Scout is aimed at (PT.focus); the rest of the ring two
     levels short of that, drawn four pixels wide. The plan
     is cut back a level at a time to stay under PT.budget points (a level is about three quarters of everything above it).
   - Decoding: laz-perf (WebAssembly) in a few workers, which also drop every point outside the ring.
   - Heights: the points' own heights can be in feet or on another datum, so they are slid onto the 3DEP bare ground by
     the middle difference at their own ground points, and kept as heights above that ground.
   - What is solid: a raised pixel is rock or a structure where Meta's model sees no tree there (ptKind); everything else
     raised is left to be drawn as trees. */
const PT = { base: 'https://s3-us-west-2.amazonaws.com/usgs-lidar-public/', lib: 'https://cdn.jsdelivr.net/npm/laz-perf@0.0.7/lib/worker/',
  index: (() => { try { return new URL('noctography-usgs.json?v=1', document.currentScript && document.currentScript.src || location.href).href; } catch (e) { return 'noctography-usgs.json?v=1'; } })(),
  core: 300, fcore: 300, focus: null, budget: 5e6, outer: true, on: true, open: 70, stats: null };
let ptIdxP = null, ptPool = null; const ptJobs = new Map();
function ptIndex(){ return ptIdxP || (ptIdxP = fetch(PT.index).then(r => r.ok ? r.json() : null).then(j => j && j.r ? j.r : null).catch(() => { ptIdxP = null; return null; })); }
const PT_WORKER = `importScripts(LIB + 'laz-perf.js'); let LP = null; const ready = createLazPerf({ locateFile: f => LIB + f }).then(m => { LP = m; });
onmessage = async e => { const q = e.data; try { await ready;
  const r = await fetch(q.url); if (!r.ok) throw new Error('http ' + r.status);
  const d = new Uint8Array(await r.arrayBuffer()), dv = new DataView(d.buffer), fmt = dv.getUint8(104) & 63;
  const sx = dv.getFloat64(131, true), sy = dv.getFloat64(139, true), sz = dv.getFloat64(147, true), ox = dv.getFloat64(155, true), oy = dv.getFloat64(163, true), oz = dv.getFloat64(171, true);
  const fp = LP._malloc(d.length); LP.HEAPU8.set(d, fp); const z = new LP.LASZip(); z.open(fp, d.length);
  const n = z.getCount(), pl = z.getPointLength(), pp = LP._malloc(pl), W = q.W, cb = fmt >= 6 ? 16 : 15, cm = fmt >= 6 ? 255 : 31;
  let px = new Int32Array(n), pz = new Float32Array(n), pc = new Uint8Array(n), m = 0;
  for (let i = 0; i < n; i++) { z.getPoint(pp); const I = LP.HEAP32, U = LP.HEAPU8, a = pp >> 2;
    const ii = Math.floor((I[a] * sx + ox - q.x0) * q.k), jj = Math.floor((q.y1 - (I[a + 1] * sy + oy)) * q.k);
    if (ii < 0 || jj < 0 || ii >= W || jj >= W) continue;
    const rb = U[pp + 14], one = (fmt >= 6 ? rb >> 4 : (rb >> 3) & 7) <= 1 ? 32 : 0;
    px[m] = jj * W + ii; pz[m] = I[a + 2] * sz + oz; pc[m] = (U[pp + cb] & cm & 31) | one; m++; }
  z.delete(); LP._free(fp); LP._free(pp);
  if (m < n) { px = px.slice(0, m); pz = pz.slice(0, m); pc = pc.slice(0, m); }
  postMessage({ id: q.id, px, pz, pc, n, bytes: d.length }, [px.buffer, pz.buffer, pc.buffer]);
} catch (err) { postMessage({ id: q.id, err: String(err) }); } };`;
function ptWorkers(){
  if (ptPool) return ptPool;
  const n = Math.max(2, Math.min(4, (navigator.hardwareConcurrency || 4) - 1)), url = URL.createObjectURL(new Blob(['const LIB = ' + JSON.stringify(PT.lib) + ';\n' + PT_WORKER], { type: 'text/javascript' }));
  const ws = [], wait = new Map(); let seq = 0, next = 0;
  for (let i = 0; i < n; i++) { const w = new Worker(url); w.onmessage = e => { const f = wait.get(e.data.id); if (f) { wait.delete(e.data.id); f(e.data); } }; w.onerror = () => {}; ws.push(w); }
  return ptPool = { n, run: q => new Promise(res => { const id = ++seq; wait.set(id, res); setTimeout(() => { if (wait.has(id)) { wait.delete(id); res({ err: 'timeout' }); } }, 60000); ws[next++ % n].postMessage({ ...q, id }); }) };
}
const mercX = lon => lon * 20037508.342789244 / 180, mercY = lat => Math.log(Math.tan((90 + lat) * Math.PI / 360)) * 6378137;
/* the surveys whose outline holds the pin (or a spot 1.5 km from it: the outlines are coarse), newest first */
function ptCands(idx, lat, lon){
  const inR = (x, y, r) => { let c = false; for (let i = 0, k = r.length - 2; i < r.length; k = i, i += 2) { const xi = r[i], yi = r[i + 1], xk = r[k], yk = r[k + 1]; if ((yi > y) !== (yk > y) && x < (xk - xi) * (y - yi) / (yk - yi) + xi) c = !c; } return c; };
  const pts = [[0, 0], [1.5, 0], [-1.5, 0], [0, 1.5], [0, -1.5]].map(d => [(lon + d[0] / 100) * 100, (lat + d[1] / 100) * 100]);
  return idx.filter(s => s[2].some(r => pts.some(p => inR(p[0], p[1], r)))).sort((a, b) => (b[1] || 2013.5) - (a[1] || 2013.5));
}
/* one survey's points for the ring: { hs: metres above the bare ground (NaN: no point), na, ns: pulses and whole pulses a pixel,
   c6: classed as building, st } or null where it has nothing here */
async function ptRead(ctx, name, terr, st){
  const base = PT.base + name + '/', ept = await fetch(base + 'ept.json').then(r => r.ok ? r.json() : null);
  if (!ept || !ept.bounds || String((ept.srs || {}).horizontal) !== '3857' || ept.dataType !== 'laszip') return null;
  const b = ept.bounds, S = b[3] - b[0], span = ept.span || 128, W = ctx.W, B = ctx.box, mm = (B.x1 - B.x0) / W;
  const sp = d => S / span / Math.pow(2, d);
  let Dc = 0; while (Dc < 22 && sp(Dc) > 1.15 * mm) Dc++;
  const Do = Math.max(0, Dc - 2), Dmin = PT.outer ? Math.max(0, Do - 1) : Do + 1;
  /* full detail round the eye and round the subject (PT.focus: the pin Scout is aimed at), where it is in the ring */
  const mk = (la, lo, r) => { const x = mercX(lo), y = mercY(la), c = r / Math.cos(la * D2R); return { x0: Math.max(B.x0, x - c), x1: Math.min(B.x1, x + c), y0: Math.max(B.y0, y - c), y1: Math.min(B.y1, y + c) }; };
  const cores = [mk(ctx.lat, ctx.lon, PT.core)], fo = ctx.ptFocus;
  if (fo) { const c2 = mk(fo.lat, fo.lon, PT.fcore); if (c2.x1 > c2.x0 && c2.y1 > c2.y0) cores.push(c2); }
  const H = new Map(), key = n => n.join('-');
  const loadH = async k => { const j = await fetch(base + 'ept-hierarchy/' + k + '.json').then(r => r.ok ? r.json() : null); if (j) for (const q in j) H.set(q, j[q]); else H.set(k, 0); };
  await loadH('0-0-0-0');
  let level = [[0, 0, 0, 0]]; const picks = [];
  for (let d = 0; d <= Dc && level.length; d++) {
    const ptr = level.filter(n => H.get(key(n)) === -1);
    for (let i = 0; i < ptr.length; i += 6) await Promise.all(ptr.slice(i, i + 6).map(n => loadH(key(n))));
    const next = [], size = S / Math.pow(2, d + 1), boxes = d + 1 <= Do ? [B] : cores;
    for (const n of level) {
      const c = H.get(key(n)); if (c === undefined || c === -1) continue;
      if (c > 0 && d >= Dmin) picks.push({ k: key(n), c, d });
      if (d < Dc) for (let q = 0; q < 8; q++) {
        const x = n[1] * 2 + (q & 1), y = n[2] * 2 + ((q >> 1) & 1), z = n[3] * 2 + (q >> 2), x0 = b[0] + x * size, y0 = b[1] + y * size;
        if (!boxes.some(box => !(x0 > box.x1 || x0 + size < box.x0 || y0 > box.y1 || y0 + size < box.y0))) continue;
        const ck = (d + 1) + '-' + x + '-' + y + '-' + z; if (H.has(ck)) next.push([d + 1, x, y, z]);
      }
    }
    level = next;
  }
  if (!picks.some(p => p.d >= Do)) return null;
  /* over the budget: the deepest level goes, then the next */
  let dmax = picks.reduce((m, p) => Math.max(m, p.d), 0);
  const total = () => picks.reduce((s, p) => s + (p.d <= dmax ? p.c : 0), 0);
  while (total() > PT.budget && dmax > Math.max(Dmin, Do)) dmax--;
  const jobs = picks.filter(p => p.d <= dmax);
  st.by = {}; for (const j of jobs) { const e = st.by[j.d] || (st.by[j.d] = [0, 0]); e[0]++; e[1] += j.c; }
  st.survey = name; st.nodes = jobs.length; st.planned = total(); st.depths = [Dmin, Do, Dc, dmax]; st.spacing = +(sp(dmax) * Math.cos(ctx.lat * D2R)).toFixed(2);
  const pool = ptWorkers(), q = { W, x0: B.x0, y1: B.y1, k: W / (B.x1 - B.x0) }, got = [];
  st.bytes = 0; st.read = 0; st.failed = 0;
  await Promise.all(jobs.map(async j => { const r = await pool.run({ ...q, url: base + 'ept-data/' + j.k + '.laz' }); if (!r || r.err) { st.failed++; return; } st.bytes += r.bytes; st.read += r.n; r.d = j.d; got.push(r); }));
  if (!got.length || st.failed > jobs.length / 3) throw new Error('points failed');
  const t0 = performance.now(), N = W * W;
  /* feet or metres, and the slide onto the bare ground, from the points classed as ground (or the lowest fifth of all) */
  const dif = [], rat = [], low = [];
  for (const r of got) { const step = Math.max(1, Math.floor(r.px.length / 4000));
    for (let i = 0; i < r.px.length; i += step) { const t = terr[r.px[i]]; if (!(t === t) || t === 0) continue; const c = r.pc[i] & 31; if (c === 7 || c === 18) continue;
      if (c === 2) { dif.push(r.pz[i] - t); if (t > 30) rat.push(r.pz[i] / t); } else low.push(r.pz[i] - t); } }
  const med = (a, f) => { if (!a.length) return NaN; a.sort((x, y) => x - y); return a[Math.floor(a.length * (f == null ? 0.5 : f))]; };
  const rr = med(rat), ft = rr > 3.1 && rr < 3.45 ? 0.3048 : 1;
  let dz;
  if (ft !== 1) { const d2 = []; for (const r of got) { const step = Math.max(1, Math.floor(r.px.length / 4000)); for (let i = 0; i < r.px.length; i += step) { const t = terr[r.px[i]]; if ((r.pc[i] & 31) === 2 && t === t && t !== 0) d2.push(r.pz[i] * ft - t); } } dz = med(d2); }
  else dz = dif.length >= 200 ? med(dif) : med(low, 0.15);
  st.feet = ft !== 1; st.dz = +(+dz).toFixed(2);
  if (!(Math.abs(dz) < 80)) return null;
  const hs = new Float32Array(N).fill(NaN), na = new Uint8Array(N), ns = new Uint8Array(N), c6 = new Uint8Array(N);
  /* where the deepest level was read, a point is one pixel; elsewhere it is drawn wide, but never into those pixels */
  const fine = new Uint8Array(N);
  if (dmax > Do) for (const j of jobs) { if (j.d !== dmax) continue; const a = j.k.split('-'), sz = S / Math.pow(2, dmax), nx = b[0] + a[1] * sz, ny = b[1] + a[2] * sz;
    const i0 = Math.max(0, Math.floor((nx - B.x0) * q.k)), i1 = Math.min(W, Math.ceil((nx + sz - B.x0) * q.k)), j0 = Math.max(0, Math.floor((B.y1 - ny - sz) * q.k)), j1 = Math.min(W, Math.ceil((B.y1 - ny) * q.k));
    for (let y = j0; y < j1; y++) fine.fill(1, y * W + i0, y * W + i1); }
  const ro = Math.max(0, Math.ceil(sp(Math.min(Do, dmax)) / mm / 2)), full = dmax >= Dc; let used = 0;
  for (const r of got) { const px = r.px, pz = r.pz, pc = r.pc;
    for (let i = 0; i < px.length; i++) {
      const p = px[i], c = pc[i] & 31; if (c === 7 || c === 18) continue;
      const t = terr[p]; if (!(t === t) || t === 0) continue;
      const h = pz[i] * ft - dz - t; if (h < -4 || h > 330) continue;
      used++;
      if (na[p] < 255) na[p]++; if ((pc[i] & 32) && ns[p] < 255) ns[p]++; if (c === 6) c6[p] = 1;
      const ii = p % W, jj = (p - ii) / W, rad = fine[p] ? (full ? 0 : 1) : ro;
      if (!rad) { if (!(hs[p] >= h)) hs[p] = h; continue; }
      for (let y = Math.max(0, jj - rad); y <= Math.min(W - 1, jj + rad); y++) for (let x = Math.max(0, ii - rad), o = y * W; x <= Math.min(W - 1, ii + rad); x++) if (!(hs[o + x] >= h) && (rad < 2 || !fine[o + x])) hs[o + x] = h;
    } }
  /* single empty pixels among full ones take the middle of what is round them, twice over */
  for (let pass = 0; pass < 2; pass++) { const add = [];
    for (let j = 1; j < W - 1; j++) for (let i = 1, o = j * W; i < W - 1; i++) { const p = o + i; if (hs[p] === hs[p]) continue; const t = terr[p]; if (!(t === t) || t === 0) continue;
      const v = []; for (let b2 = -1; b2 <= 1; b2++) for (let a = -1; a <= 1; a++) { const u = hs[p + b2 * W + a]; if (u === u) v.push(u); }
      if (v.length >= 5) { v.sort((x, y) => x - y); add.push(p, v[v.length >> 1]); } }
    for (let i = 0; i < add.length; i += 2) hs[add[i]] = add[i + 1]; }
  st.used = used; st.gridMs = Math.round(performance.now() - t0);
  return { hs, na, ns, c6 };
}
/* The same grids by way of the lidar worker (CFG.lidar, worker/noctography-lidar.js), where there is one: it reads and decodes
   the points on Cloudflare and keeps each map tile it makes, so a place is a few small tiles, not 13 to 33 MB of point
   files. The inner ring is laid out on the map's own tiles, so a worker tile at the ring's zoom is the ring's pixels as
   they stand; round the eye and the subject those are asked for, and over the rest of the ring tiles two zooms out, each
   pixel drawn four wide. undefined: the ring is not on the tile grid (read in the page instead); null: nothing here */
const PT_M = 20037508.342789244;
let ptWorkerBad = false;
async function ptTile(survey, z, x, y, st){
  /* a worker that does not answer in 30 seconds counts as failed (the page then reads the points itself): without this a hung
     request held the whole surface up for two minutes (21 December 2026) */
  const url = CFG.lidar + '/lidar/v1/' + survey + '/' + z + '/' + x + '/' + y, ac = typeof AbortController !== 'undefined' ? new AbortController() : null, tm = ac ? setTimeout(() => ac.abort(), 30000) : 0;
  let r, buf; try { r = await fetch(url, ac ? { signal: ac.signal } : undefined); if (r.ok && r.status !== 204) buf = await r.arrayBuffer(); } finally { if (tm) clearTimeout(tm); }
  if (r.status === 204) return null;
  if (!r.ok) throw new Error('lidar worker ' + r.status);
  if (buf.byteLength !== 4112 + 65536 * 3 || new Uint8Array(buf, 0, 4).join() !== '78,76,84,49') throw new Error('lidar tile');
  const dv = new DataView(buf), u = new Uint16Array(buf, 4112, 65536);
  for (let j = 0; j < 256; j++) { let prev = 0; for (let i = 0, o = j * 256; i < 256; i++) { prev = (prev + u[o + i]) & 65535; u[o + i] = prev; } }
  st.tiles = (st.tiles || 0) + 1; st.built = (st.built || 0) + (/^built/.test(r.headers.get('x-lidar') || '') ? 1 : 0);
  try { const e = performance.getEntriesByName(url).pop(); st.bytes = (st.bytes || 0) + (e && e.transferSize || 0); } catch (e) {}
  return { z0: dv.getFloat32(4, true), step: dv.getFloat32(8, true), g: new Float32Array(buf, 16, 1024), u, f: new Uint8Array(buf, 4112 + 131072, 65536) };
}
function ptFill(hs, terr, W){
  for (let pass = 0; pass < 2; pass++) { const add = [];
    for (let j = 1; j < W - 1; j++) for (let i = 1, o = j * W; i < W - 1; i++) { const p = o + i; if (hs[p] === hs[p]) continue; const t = terr[p]; if (!(t === t) || t === 0) continue;
      const v = []; for (let b2 = -1; b2 <= 1; b2++) for (let a = -1; a <= 1; a++) { const u = hs[p + b2 * W + a]; if (u === u) v.push(u); }
      if (v.length >= 5) { v.sort((x, y) => x - y); add.push(p, v[v.length >> 1]); } }
    for (let i = 0; i < add.length; i += 2) hs[add[i]] = add[i + 1]; }
}
async function ptTiles(ctx, name, terr, st){
  const W = ctx.W, B = ctx.box, N = W * W, mm = (B.x1 - B.x0) / W, zf = Math.log2(2 * PT_M / 256 / mm), z = Math.round(zf), n = Math.pow(2, z);
  const fx = (B.x0 + PT_M) / (2 * PT_M) * n, fy = (PT_M - B.y1) / (2 * PT_M) * n, tx0 = Math.round(fx), ty0 = Math.round(fy), nt = W / 256;
  if (Math.abs(zf - z) > 0.01 || Math.abs(fx - tx0) > 0.01 || Math.abs(fy - ty0) > 0.01 || nt !== Math.round(nt) || z < 14 || z > 17) return undefined;
  const mk = (la, lo, r) => { const x = mercX(lo), y = mercY(la), c = r / Math.cos(la * D2R); return { x0: x - c, x1: x + c, y0: y - c, y1: y + c }; };
  const cores = [mk(ctx.lat, ctx.lon, PT.core)]; if (ctx.ptFocus) cores.push(mk(ctx.ptFocus.lat, ctx.ptFocus.lon, PT.fcore));
  const ts = 2 * PT_M / n, fine = new Uint8Array(nt * nt), want = [];
  for (let j = 0; j < nt; j++) for (let i = 0; i < nt; i++) { const x0 = B.x0 + i * ts, y1 = B.y1 - j * ts;
    if (cores.some(c => !(x0 > c.x1 || x0 + ts < c.x0 || y1 < c.y0 || y1 - ts > c.y1))) { fine[j * nt + i] = 1; want.push([z, tx0 + i, ty0 + j]); } }
  /* the tile under the eye first: it says whether this survey has anything here, and whether the worker is there at all */
  const ei = Math.max(0, Math.min(nt - 1, Math.floor((mercX(ctx.lon) - B.x0) / ts))), ej = Math.max(0, Math.min(nt - 1, Math.floor((B.y1 - mercY(ctx.lat)) / ts)));
  const got = new Map(), key = t => t.join('/'), first = [z, tx0 + ei, ty0 + ej];
  const t1 = await ptTile(name, first[0], first[1], first[2], st); if (!t1) return null; got.set(key(first), t1);
  if (PT.outer) for (let y = Math.floor(ty0 / 4); y <= Math.floor((ty0 + nt - 1) / 4); y++) for (let x = Math.floor(tx0 / 4); x <= Math.floor((tx0 + nt - 1) / 4); x++) want.push([z - 2, x, y]);
  const todo = want.filter(t => !got.has(key(t))); let nx = 0;
  const run = async () => { while (nx < todo.length) { const t = todo[nx++]; got.set(key(t), await ptTile(name, t[0], t[1], t[2], st)); } };
  await Promise.all([run(), run(), run(), run(), run(), run(), run(), run()]);
  const t0 = performance.now(), zr = new Float32Array(N).fill(NaN), na = new Uint8Array(N), ns = new Uint8Array(N), c6 = new Uint8Array(N), gz = [], gt = [];
  for (const [k, t] of got) { if (!t) continue; const a = k.split('/').map(Number), coarse = a[0] !== z, s = coarse ? 4 : 1;
    const ox = (coarse ? a[1] * 4 - tx0 : a[1] - tx0) * 256, oy = (coarse ? a[2] * 4 - ty0 : a[2] - ty0) * 256;
    for (let q = 0; q < 1024; q++) { const g = t.g[q]; if (!(g === g)) continue; const px = ox + ((q & 31) * 8 + 4) * s, py = oy + ((q >> 5) * 8 + 4) * s; if (px < 0 || py < 0 || px >= W || py >= W) continue; const tv = terr[py * W + px]; if (tv === tv && tv !== 0) { gz.push(g); gt.push(tv); } }
    for (let j = 0; j < 256; j++) for (let i = 0, o = j * 256; i < 256; i++) { const q = t.u[o + i]; if (q === 65535) continue; const v = t.z0 + q * t.step, f = t.f[o + i], X = ox + i * s, Y = oy + j * s;
      if (!coarse) { if (X < 0 || Y < 0 || X >= W || Y >= W) continue; const p = Y * W + X; zr[p] = v; na[p] = f >> 2; ns[p] = f & 1 ? f >> 2 : 0; c6[p] = f & 2 ? 1 : 0; continue; }
      for (let b = 0; b < 4; b++) { const yy = Y + b; if (yy < 0 || yy >= W) continue; for (let c = 0; c < 4; c++) { const xx = X + c; if (xx < 0 || xx >= W || fine[(yy >> 8) * nt + (xx >> 8)]) continue; const p = yy * W + xx; zr[p] = v; if (f & 2) c6[p] = 1; } } } }
  /* feet or metres, and the slide onto the bare ground, from the tiles' ground heights */
  const med = a => { if (!a.length) return NaN; a.sort((x, y) => x - y); return a[a.length >> 1]; };
  const rr = med(gz.map((g, i) => gt[i] > 30 ? g / gt[i] : NaN).filter(v => v === v)), ft = rr > 3.1 && rr < 3.45 ? 0.3048 : 1;
  let dz = med(gz.map((g, i) => g * ft - gt[i]));
  if (gz.length < 30) { const low = []; for (let p = 0; p < N; p += 7) { const t = terr[p]; if (zr[p] === zr[p] && t === t && t !== 0) low.push(zr[p] * ft - t); } low.sort((x, y) => x - y); dz = low.length ? low[Math.floor(low.length * 0.15)] : NaN; }
  st.survey = name; st.via = 'worker'; st.feet = ft !== 1; st.dz = +(+dz).toFixed(2);
  if (!(Math.abs(dz) < 80)) return null;
  for (let p = 0; p < N; p++) { const v = zr[p]; if (!(v === v)) continue; const t = terr[p]; if (!(t === t) || t === 0) { zr[p] = NaN; continue; } const h = v * ft - dz - t; zr[p] = h < -4 || h > 330 ? NaN : h; }
  ptFill(zr, terr, W);
  st.gridMs = Math.round(performance.now() - t0);
  return { hs: zr, na, ns, c6 };
}
/* Shotfinder's grid in the US (obstacles): the survey's own surface from the lidar worker's tiles, at the zoom nearest the grid's
   cells (z 14, a pixel of about 7 m, for its usual 10 km at 5 m), each pixel slid onto the bare ground as the ring's are. At most
   64 tiles; a tile is asked of the survey that covers its middle. NaN where no survey has points (20 December 2026) */
async function ptObstacles(ctx){
  if (!CFG.lidar || ptWorkerBad) return null;
  const idx = await ptIndex(); if (!idx) return null;
  const B = ctx.box, W = ctx.W, N = W * W, mm = (B.x1 - B.x0) / W;
  const z = Math.max(12, Math.min(16, Math.floor(Math.log2(2 * PT_M / 256 / mm)))), n = Math.pow(2, z), ts = 2 * PT_M / n, pxm = ts / 256;
  const tx0 = Math.floor((B.x0 + PT_M) / ts), tx1 = Math.floor((B.x1 + PT_M) / ts), ty0 = Math.floor((PT_M - B.y1) / ts), ty1 = Math.floor((PT_M - B.y0) / ts);
  if ((tx1 - tx0 + 1) * (ty1 - ty0 + 1) > 64) return null;
  const terr = await within(usTerrain(ctx), 60000); if (!terr) return null;
  const lonX = x => x / PT_M * 180, latY = y => (2 * Math.atan(Math.exp(y / PT_M * Math.PI)) - Math.PI / 2) / D2R;
  const want = []; for (let ty = ty0; ty <= ty1; ty++) for (let tx = tx0; tx <= tx1; tx++) {
    const cx = (tx + 0.5) * ts - PT_M, cy = PT_M - (ty + 0.5) * ts, c = ptCands(idx, latY(cy), lonX(cx));
    if (c.length) want.push({ tx, ty, c: c.slice(0, 2).map(s => s[0]) }); }
  if (!want.length) return null;
  const st = {}, got = new Map(); let k = 0, bad = 0;
  const run = async () => { while (k < want.length && bad < 3) { const w = want[k++];
    for (const s of w.c) { let t = null; try { t = await ptTile(s, z, w.tx, w.ty, st); } catch (e) { bad++; break; } if (t) { got.set(w.tx + '/' + w.ty, { t, s }); break; } } } };
  await Promise.all([run(), run(), run(), run(), run(), run(), run(), run()]);
  if (!got.size) return null;
  /* feet or metres, and the slide onto the bare ground, for each survey, from the tiles' ground heights against the grid's ground */
  const cell = (x, y) => { const i = Math.floor((x - B.x0) / mm), j = Math.floor((B.y1 - y) / mm); return i >= 0 && j >= 0 && i < W && j < W ? j * W + i : -1; };
  const fit = new Map();
  for (const [key, { t, s }] of got) { const [tx, ty] = key.split('/').map(Number), f = fit.get(s) || { gz: [], gt: [] }; fit.set(s, f);
    for (let q = 0; q < 1024; q++) { const g = t.g[q]; if (!(g === g)) continue;
      const p = cell((tx * 256 + (q & 31) * 8 + 4) * pxm - PT_M, PT_M - (ty * 256 + (q >> 5) * 8 + 4) * pxm); if (p < 0) continue;
      const tv = terr[p]; if (tv === tv && tv !== 0) { f.gz.push(g); f.gt.push(tv); } } }
  const med = a => { if (!a.length) return NaN; a.sort((x, y) => x - y); return a[a.length >> 1]; };
  for (const f of fit.values()) { const rr = med(f.gz.map((g, i) => f.gt[i] > 30 ? g / f.gt[i] : NaN).filter(v => v === v)); f.ft = rr > 3.1 && rr < 3.45 ? 0.3048 : 1; f.dz = med(f.gz.map((g, i) => g * f.ft - f.gt[i])); }
  const nd = new Float32Array(N).fill(NaN); let have = 0;
  for (let j = 0; j < W; j++) { const y = B.y1 - (j + 0.5) * mm, TY = Math.floor((PT_M - y) / ts), pj = Math.min(255, Math.floor(((PT_M - y) / ts - TY) * 256));
    for (let i = 0; i < W; i++) { const p = j * W + i, tv = terr[p]; if (!(tv === tv) || tv === 0) continue;
      const x = B.x0 + (i + 0.5) * mm, TX = Math.floor((x + PT_M) / ts), e = got.get(TX + '/' + TY); if (!e) continue;
      const f = fit.get(e.s); if (!(Math.abs(f.dz) < 80)) continue;
      const pi = Math.min(255, Math.floor(((x + PT_M) / ts - TX) * 256)), q = e.t.u[pj * 256 + pi]; if (q === 65535) continue;
      const h = (e.t.z0 + q * e.t.step) * f.ft - f.dz - tv; if (h < -4 || h > 330) continue;
      nd[p] = Math.max(0, h); have++; } }
  if (!have) return null;
  if (ctx.got && st.bytes) ctx.got(st.bytes);
  return { nd, have, z, tiles: got.size, name: 'USGS 3DEP lidar' + (fit.size === 1 ? ' (' + fit.keys().next().value + ')' : ''), st };
}
async function ptJob(ctx, st){
  const t0 = performance.now(), idx = await ptIndex(); if (!idx) throw new Error('no index');
  const cands = ptCands(idx, ctx.lat, ctx.lon); st.cands = cands.map(c => c[0]);
  if (!cands.length) return null;
  const terr = await usTerrain(ctx); if (!terr) throw new Error('no ground');
  for (const c of cands.slice(0, 3)) {
    /* the worker first; if it is not there or fails, the page reads the points itself for the rest of this visit */
    let g;
    if (CFG.lidar && !ptWorkerBad) { try { g = await ptTiles(ctx, c[0], terr, st); } catch (e) { ptWorkerBad = true; st.worker = String(e); } }
    if (g === undefined) g = await ptRead(ctx, c[0], terr, st);
    if (!g) continue;
    const N = ctx.W * ctx.W, out = new Float32Array(N).fill(NaN); let n = 0;
    for (let i = 0; i < N; i++) { const h = g.hs[i]; if (h === h) { out[i] = terr[i] + (h > 0.3 ? h : 0); n++; } }
    st.share = +(n / N).toFixed(3); st.ms = Math.round(performance.now() - t0);
    if (n < N * 0.02) continue;
    out.pt = g; out.label = 'USGS 3DEP lidar' + (c[1] ? ' (' + c[1] + ')' : ''); g.survey = c[0]; g.ft = st.feet ? 0.3048 : 1; g.dz = st.dz;
    return out;
  }
  return null;
}
/* The ring's surface from the points. They can take a while (20 MB is not unusual), and the ground is already on screen, so
   the first ask waits a while (below) and then lets the trees and buildings from elsewhere go up; the job carries on, and Scout
   comes back for it (ctx.ptPending, as it does for late tree heights) */
/* Live and VR on a phone, and data saver (Scout calls PT.setHold): no survey points are fetched while the phone is the
   view. The ring goes up from the trees and buildings, is not kept offline (it is pending), and Scout comes back for the
   points once the hold lifts. A ring already kept with its points is read from the store as before, never from here. */
let ptHeld = null;
PT.setHold = on => {
  on = !!on; if (on === !!PT.hold) return; PT.hold = on;
  if (!on && ptHeld) { const r = ptHeld.r; ptHeld = null; r(true); }
};
async function usgsPoints(ctx){
  if (!PT.on || typeof Worker === 'undefined') return null;
  if (PT.hold) { if (!ptHeld) { let r; const p = new Promise(q => { r = q; }); ptHeld = { p, r }; } ctx.ptPending = ptHeld.p; return null; }
  const coarse = !!(window.matchMedia && matchMedia('(pointer: coarse)').matches);
  if (coarse && !PT.set) { PT.core = Math.min(PT.core, 150); PT.fcore = Math.min(PT.fcore, 200); PT.outer = false; PT.budget = Math.min(PT.budget, 1.4e6); PT.set = 1; }
  const fo = PT.focus && PT.focus.lat === PT.focus.lat ? PT.focus : null; ctx.ptFocus = fo;
  const k = [ctx.box.x0, ctx.box.y0, ctx.W, fo ? fo.lat.toFixed(4) + ',' + fo.lon.toFixed(4) : ''].join('/');
  let job = ptJobs.get(k);
  if (!job) { const st = { at: Date.now() }; job = ptJob(ctx, st).then(v => { st.ok = !!v; return v; }, e => { st.err = String(e); ptJobs.delete(k); throw e; }); job.st = st; PT.stats = st;
    ptJobs.set(k, job); if (ptJobs.size > 3) ptJobs.delete(ptJobs.keys().next().value); }
  if (ctx.patient) return within(job, 120000);
  /* the wait: six seconds at least, and for as long as the tree heights and the buildings are still on their way themselves
     (nothing could be drawn before them anyway), to twenty seconds. They are asked for here so they load alongside */
  const others = Promise.all([rm(ctx, 'can', metaCanopy).catch(() => null), rm(ctx, 'bld', buildings).catch(() => null)]);
  const late = ms => new Promise(r => setTimeout(() => r(undefined), ms));
  const v = await Promise.race([job, Promise.all([others, late(6000)]).then(() => undefined), late(20000)]);
  if (v === undefined) { ctx.ptPending = job.then(x => !!x, () => false); return null; }
  return v;
}
/* Openings under rock round the subject (a natural arch, a rock bridge), from the survey's own points (21 December 2026).
   A surface holds one height a pixel, so an arch stands as a wall. Here the points within PT.open metres of the subject Scout is
   aimed at are read again, every level of the survey, and kept as columns: one list of heights a pixel. Over a rock pixel
   whose points fall into two groups with nothing between them (4 m or more, and most of the column's height), the lower group is
   the ground under the span and the upper group is the span. The laser sees a span's top and, at its edges, its sides, never
   its underside: the underside is put at the lowest point of the upper group within two pixels, at least a metre under the top.
   Each such pixel goes down to its lower group in the surface (and in the bare ground, where that stood higher), and is handed
   back as a block in the air (hang) from the underside to the top, marked rock so that Scout HD draws it with the photograph, as
   it does rock, and not as a building.
   Only read where rock stands 5 m or more near the subject; about 3 to 6 MB the first time (Delicate Arch), then kept with the
   ring. Returns the blocks, null for none, or a promise (the read is still on its way: Scout comes back) */
const ptOpenJobs = new Map();
async function ptColumns(name, B, W, i0, j0, n){
  const base = PT.base + name + '/', ept = await fetch(base + 'ept.json').then(r => r.ok ? r.json() : null);
  if (!ept || !ept.bounds || String((ept.srs || {}).horizontal) !== '3857' || ept.dataType !== 'laszip') return null;
  const b = ept.bounds, S = b[3] - b[0], pm = (B.x1 - B.x0) / W, box = { x0: B.x0 + i0 * pm, x1: B.x0 + (i0 + n) * pm, y1: B.y1 - j0 * pm, y0: B.y1 - (j0 + n) * pm };
  const H = new Map(), key = q => q.join('-');
  const loadH = async k => { const j = await fetch(base + 'ept-hierarchy/' + k + '.json').then(r => r.ok ? r.json() : null); if (j) for (const q in j) H.set(q, j[q]); else H.set(k, 0); };
  await loadH('0-0-0-0');
  let level = [[0, 0, 0, 0]]; const picks = [];
  for (let d = 0; d <= 24 && level.length; d++) {
    const ptr = level.filter(q => H.get(key(q)) === -1);
    for (let i = 0; i < ptr.length; i += 6) await Promise.all(ptr.slice(i, i + 6).map(q => loadH(key(q))));
    const next = [], sz = S / Math.pow(2, d), half = sz / 2;
    for (const q of level) {
      const c = H.get(key(q)); if (c === undefined || c === -1) continue;
      /* a node high in the tree spreads its points over kilometres: it is read only if about 300 of them or more fall in the box */
      if (c > 0) { const x0 = b[0] + q[1] * sz, y0 = b[1] + q[2] * sz, ox = Math.max(0, Math.min(box.x1, x0 + sz) - Math.max(box.x0, x0)), oy = Math.max(0, Math.min(box.y1, y0 + sz) - Math.max(box.y0, y0));
        if (c * ox * oy / (sz * sz) >= 300) picks.push(key(q)); }
      for (let e = 0; e < 8; e++) { const x = q[1] * 2 + (e & 1), y = q[2] * 2 + ((e >> 1) & 1), z = q[3] * 2 + (e >> 2), x0 = b[0] + x * half, y0 = b[1] + y * half;
        if (x0 > box.x1 || x0 + half < box.x0 || y0 > box.y1 || y0 + half < box.y0) continue;
        const ck = (d + 1) + '-' + x + '-' + y + '-' + z; if (H.has(ck)) next.push([d + 1, x, y, z]); }
    }
    level = next;
  }
  if (!picks.length || picks.length > 60) return null;
  const pool = ptWorkers(), q = { W: n, x0: box.x0, y1: box.y1, k: 1 / pm }, cols = new Map(); let bytes = 0, bad = 0;
  await Promise.all(picks.map(async k => { const r = await pool.run({ ...q, url: base + 'ept-data/' + k + '.laz' }); if (!r || r.err) { bad++; return; } bytes += r.bytes;
    for (let i = 0; i < r.px.length; i++) { const c = r.pc[i] & 31; if (c === 7 || c === 18) continue; const p = r.px[i]; let a = cols.get(p); if (!a) cols.set(p, a = []); a.push(r.pz[i]); } }));
  if (bad > picks.length / 3) return null;
  return { cols, n, i0, j0, bytes, nodes: picks.length };
}
function ptOpen(ctx, g, surface, terrain, kind, can){
  const W = ctx.W, B = ctx.box, pm = (B.x1 - B.x0) / W;
  /* kind 6: rock that Scout HD leaves sharp (its 3 by 3 median would wear a leg two pixels wide down to a stump, and fill a narrow
     opening): the changed pixels, and the rock within two pixels of a span */
  const again = () => { for (const e of g.open.px) { const p = e[0], t = terrain[p]; if (t === t) { if (e[1] < t) terrain[p] = e[1]; surface[p] = e[1]; kind[p] = 6; g.hs[p] = Math.max(0, e[1] - t); } }
    for (const p of g.open.sharp) if (kind[p] === 5 || (kind[p] === 0 && g.hs[p] >= 2.5)) kind[p] = 6; return g.open.blocks; };
  if (g.open) return g.open.blocks.length ? again() : null;
  const fo = ctx.ptFocus; if (!fo || !g.survey || !PT.open || typeof Worker === 'undefined') return null;
  /* not where a foreground model stands at the subject: a lookout's cab on its legs is the model's to draw */
  try { const NF = window.NoctoForegrounds; if (NF && NF.near && NF.near(fo.lat, fo.lon, 40).length) return null; } catch (e) {}
  const mpp = pm * Math.cos(ctx.lat * D2R), R = Math.ceil(PT.open / mpp), n = 2 * R + 1, hs = g.hs;
  const i0 = Math.round((mercX(fo.lon) - B.x0) / pm) - R, j0 = Math.round((B.y1 - mercY(fo.lat)) / pm) - R;
  if (i0 < 1 || j0 < 1 || i0 + n > W - 1 || j0 + n > W - 1) return null;
  let rock = 0; for (let j = 0; j < n; j++) for (let i = 0, o = (j0 + j) * W + i0; i < n; i++) if (kind[o + i] === 5 && hs[o + i] >= 5) rock++;
  if (rock < 6) return null;
  const key = [g.survey, B.x0, B.y0, W, i0, j0].join('/'); let job = ptOpenJobs.get(key);
  if (!job) { job = ptColumns(g.survey, B, W, i0, j0, n).catch(() => null); job.then(v => { job.v = v; job.done = true; }); ptOpenJobs.set(key, job); if (ptOpenJobs.size > 3) ptOpenJobs.delete(ptOpenJobs.keys().next().value); }
  if (!job.done) return job;
  const C = job.v; if (!C) return null;
  /* heights here are above sea level, from the points alone: under a wide bridge the bare-ground model is smeared across the
     gap (at Rainbow Bridge it runs 26 to 49 m above the creek bed), so nothing below is measured from it */
  const lo = new Float32Array(n * n).fill(NaN), hi = new Float32Array(n * n).fill(1e9), top = new Float32Array(n * n).fill(NaN), bot = new Float32Array(n * n).fill(NaN), gr = new Float32Array(n * n), cand = new Uint8Array(n * n);
  for (const [q, a] of C.cols) { const i = q % n, j = (q - i) / n, p = (j0 + j) * W + i0 + i, t = terrain[p], k0 = kind[p], cn = can ? can[p] : NaN; if (a.length < 3 || !(t === t) || t === 0) continue;
    const z = Float32Array.from(a).sort(), zb = z[0] * g.ft - g.dz, u = z[z.length - 1] * g.ft - g.dz; bot[q] = zb; top[q] = u;
    if (k0 === 2 || k0 === 3 || k0 === 4 || a.length < 5) continue;
    /* rock for sure (kind 5, or the tree model sees no tree here), or not known: then only a wide, clean gap counts */
    const sure = k0 === 5 || (cn === cn && cn < 1.5); if (!sure && cn === cn) continue;
    let gap = 0, at = 0; for (let e = 1; e < z.length; e++) { const d = z[e] - z[e - 1]; if (d > gap) { gap = d; at = e; } }
    gap *= g.ft; const l = z[at - 1] * g.ft - g.dz, h = z[at] * g.ft - g.dz;
    if (gap < 4 || u - l < 6 || (at < 2 && gap < 8) || z.length - at < 2 || gap < 0.45 * (u - l) || l - zb > 0.5 * (u - zb) + 3 || (!sure && (gap < 6 || gap < 0.7 * (u - l)))) continue;
    lo[q] = l; hi[q] = h; gr[q] = gap / (u - l); cand[q] = 1; }
  /* a pixel that straddles the edge of a cliff or a fin has the top and the ground beside it too: such pixels lie in a line one
     wide, so only pixels in a block of four are kept (1); the rest of what follows marks 2: span with no ground seen, 3: shadow */
  const keep = new Uint8Array(n * n), in4 = (i, j) => i >= 0 && j >= 0 && i < n - 1 && j < n - 1 && cand[j * n + i] && cand[j * n + i + 1] && cand[(j + 1) * n + i] && cand[(j + 1) * n + i + 1];
  for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) if (cand[j * n + i] && (in4(i, j) || in4(i - 1, j) || in4(i, j - 1) || in4(i - 1, j - 1))) keep[j * n + i] = 1;
  /* The laser reaches the ground under a span only from the side it comes in on, so the far half of a span has its top and
     nothing under it, and beyond that there may be shadow with no points at all. From each kept pixel, each side the ground was
     seen from is found (open ground reached through such pixels), and the line is carried on the other way: through such
     pixels, then up to four with no ground seen and a top that carries on from the last (the rest of the span), then up to
     four of shadow, and it must come out on open ground. Then those pixels are span and shadow too; a cliff behind an overhang
     never comes out. A wide span (Rainbow Bridge, 10 m across) has the ground seen only at its two edges, each a line one pixel
     wide: those count, and up to eight pixels of span between them, where both edges have a clean gap (six tenths of the height or
     more: the side of a fin or a cliff sends points back all the way down, an edge in the air does not). Open ground: points
     within 3 m of each other, no higher than the ground under the span allowing for a slope */
  const inb = (x, y) => x >= 0 && y >= 0 && x < n && y < n, seen = q => bot[q] === bot[q], open = (q, l, k) => seen(q) && !cand[q] && top[q] - bot[q] < 3 && top[q] < l + 3 + 0.7 * k * mpp;
  const DIR = [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [-1, -1], [1, -1], [-1, 1]], mark = [];
  for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) { const q = j * n + i; if (!cand[q]) continue; const kq = keep[q] === 1; if (!kq && gr[q] < 0.6) continue;
    for (const d of DIR) { let x = i, y = j, k = 0; do { x += d[0]; y += d[1]; k++; } while (k < 8 && inb(x, y) && cand[y * n + x]);
      if (!inb(x, y) || !open(y * n + x, lo[q], k)) continue;
      let nt = 0, nv = 0, far = 0, fr = 1, pt = top[q], so = hi[q], ok = false; const path = []; x = i; y = j;
      for (k = 1; k <= 24; k++) { x -= d[0]; y -= d[1]; if (!inb(x, y)) break; const e = y * n + x;
        if (cand[e]) { if (nv) break; if (nt) { far++; if (gr[e] < fr) fr = gr[e]; } if (hi[e] < so) so = hi[e]; path.push([e, 1]); pt = top[e]; continue; }
        if (open(e, lo[q], k)) { ok = true; break; }
        if (!seen(e)) { if (++nv > 4) break; path.push([e, 3]); continue; }
        if (nv || far || bot[e] < lo[q] + 4 || Math.abs(top[e] - pt) > 6 || ++nt > 8) break;
        path.push([e, 2]); pt = top[e]; }
      const both = far >= 1 && fr >= 0.6;
      if (ok && (both || (kq && nt <= 4))) { mark.push([q, 1, lo[q], so]); for (const m of path) mark.push([m[0], m[1], lo[q], so]); } } }
  for (const m of mark) { const e = m[0]; if (keep[e] === 1) continue; if (m[1] === 1) { keep[e] = 1; continue; } if (m[1] === 2 || !keep[e]) keep[e] = m[1]; if (!(lo[e] <= m[2])) lo[e] = m[2]; if (m[1] === 2 && m[3] < hi[e]) hi[e] = m[3]; }
  /* a pixel left standing inside a span (too few points for a gap to show, or a top with nothing seen under it on any line)
     would stand as a needle under it: where the span carries on at both sides of it, straight across, it is span too */
  for (let pass = 0; pass < 2; pass++) { const add = [];
    for (let j = 1; j < n - 1; j++) for (let i = 1; i < n - 1; i++) { const q = j * n + i; if (keep[q]) continue;
      for (const d of [[1, 0], [0, 1], [1, 1], [1, -1]]) { const a = (j + d[1]) * n + i + d[0], b = (j - d[1]) * n + i - d[0];
        if (!(keep[a] === 1 || keep[a] === 2) || !(keep[b] === 1 || keep[b] === 2)) continue;
        const tq = seen(q) ? top[q] : (top[a] + top[b]) / 2; if (Math.abs(tq - top[a]) > 6 && Math.abs(tq - top[b]) > 6) continue;
        add.push([q, Math.min(lo[a], lo[b]), Math.min(hi[a], hi[b]), tq]); break; } }
    for (const m of add) { keep[m[0]] = 2; lo[m[0]] = m[1]; hi[m[0]] = m[2]; top[m[0]] = m[3]; } }
  /* and a sliver left standing at the edge of a span (one or two pixels with the span's top over them but no clean gap of their
     own): raised, next to the span, at about its height, and with at most one raised neighbour that is not span. A leg or an
     abutment has more rock beside it and stays */
  { const add = [], sp = e => keep[e] === 1 || keep[e] === 2;
    for (let j = 1; j < n - 1; j++) for (let i = 1; i < n - 1; i++) { const q = j * n + i; if (keep[q] || !seen(q)) continue;
      let ref = -1, solid = 0;
      for (let b = -1; b <= 1; b++) for (let a = -1; a <= 1; a++) { if (!a && !b) continue; const e = (j + b) * n + i + a; if (sp(e)) { if (ref < 0 || lo[e] < lo[ref]) ref = e; } }
      if (ref < 0 || top[q] < lo[ref] + 4 || Math.abs(top[q] - top[ref]) > 6) continue;
      for (let b = -1; b <= 1; b++) for (let a = -1; a <= 1; a++) { if (!a && !b) continue; const e = (j + b) * n + i + a; if (!keep[e] && seen(e) && top[e] > lo[ref] + 4) solid++; }
      if (solid <= 1) add.push([q, lo[ref], hi[ref]]); }
    for (const m of add) { keep[m[0]] = 2; lo[m[0]] = m[1]; hi[m[0]] = m[2]; } }
  /* px: each pixel that changes, with the height its ground goes to (the bare ground goes down with it where it stood higher);
     blocks: the span over it, in metres above that ground */
  const px = [], blocks = [], lonX = x => x / PT_M * 180, latY = y => (2 * Math.atan(Math.exp(y / PT_M * Math.PI)) - Math.PI / 2) / D2R;
  let spans = 0;
  for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) { const q = j * n + i, kq = keep[q]; if (!kq) continue;
    const p = (j0 + j) * W + i0 + i, t = terrain[p]; if (!(t === t) || !(lo[q] === lo[q])) continue;
    if (kq === 3) { px.push([p, +lo[q].toFixed(2)]); continue; }
    let so = hi[q]; for (let b = -2; b <= 2; b++) for (let a = -2; a <= 2; a++) { const x = i + a, y = j + b; if (!inb(x, y) || !(keep[y * n + x] === 1 || keep[y * n + x] === 2)) continue; if (hi[y * n + x] < so) so = hi[y * n + x]; }
    so = Math.min(so, top[q] - 1); if (so < lo[q] + 2) continue;
    const x0 = B.x0 + (i0 + i) * pm, y1 = B.y1 - (j0 + j) * pm, w = lonX(x0), e = lonX(x0 + pm), nn = latY(y1), ss = latY(y1 - pm), tf = Math.min(t, lo[q]);
    px.push([p, +lo[q].toFixed(2)]); spans++;
    blocks.push({ h: +(top[q] - tf).toFixed(2), mh: +(so - tf).toFixed(2), pts: Float64Array.of(w, nn, e, nn, e, ss, w, ss), c: [(w + e) / 2, (nn + ss) / 2], roof: { shape: 'flat', rh: 0, rock: 1 }, hang: 1, k: p }); }
  /* and where there is a span, plain ground in the box that the points put 4 m or more under the bare-ground model goes down to
     the points: the smear beside the bridge, which would stand in front of the opening */
  if (spans) for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) { const q = j * n + i; if (keep[q] || cand[q] || !seen(q) || top[q] - bot[q] >= 3) continue;
    const p = (j0 + j) * W + i0 + i, t = terrain[p]; if (t === t && top[q] < t - 4) px.push([p, +top[q].toFixed(2)]); }
  const sharp = []; { const mk = new Uint8Array(n * n); for (const b of blocks) { const i = b.k % W - i0, j = (b.k - b.k % W) / W - j0; for (let y = Math.max(0, j - 2); y <= Math.min(n - 1, j + 2); y++) for (let x = Math.max(0, i - 2); x <= Math.min(n - 1, i + 2); x++) mk[y * n + x] = 1; }
    for (let q = 0; q < n * n; q++) if (mk[q]) sharp.push((j0 + (q - q % n) / n) * W + i0 + q % n); }
  g.open = { px, blocks, sharp };
  if (PT.stats) PT.stats.open = { blocks: blocks.length, nodes: C.nodes, bytes: C.bytes };
  return blocks.length ? again() : null;
}
/* What a ring asks for is kept for a little while by the ring's own box (ringMemo): when the points or the tree heights come
   late, Scout asks for the whole ring again, and without this the bare ground, the tree heights and the buildings were all
   fetched a second time (17 s at the Golden Gate on 15 December 2026) */
const ringMemo = new Map();
function rm(ctx, what, fn){
  const k = what + '/' + [ctx.box.x0, ctx.box.y0, ctx.W].join('/'); let p = ringMemo.get(k);
  if (!p) { p = Promise.resolve().then(() => fn(ctx)); ringMemo.set(k, p); p.then(v => { if (!v || v.partial) ringMemo.delete(k); }, () => ringMemo.delete(k)); if (ringMemo.size > 6) ringMemo.delete(ringMemo.keys().next().value); }
  return p;
}
const usTerrain = ctx => rm(ctx, 'ust', arcgis3857('https://elevation.nationalmap.gov/arcgis/rest/services/3DEPElevation/ImageServer')).catch(() => null);
/* which raised pixels of a point surface are solid: 2 where the points class it a building; 5 (rock, or a structure no map
   has: drawn as ground at its full height, with the photograph over it) where Meta's tree model (can) sees no tree and four
   in ten pulses or more came back whole, or with no tree model, where nearly all did. Overture's outlines make their own
   pixels buildings afterwards. A solid pixel with fewer than three raised neighbours is a wire or a bird, and goes back to
   the ground */
function ptKind(ctx, surface, terrain, can){
  const g = surface.pt, W = ctx.W, N = W * W, kind = new Uint8Array(N), hs = g.hs; let solid = 0;
  for (let p = 0; p < N; p++) { const h = hs[p]; if (!(h >= 2.5)) continue;
    const a = g.na[p], fs = a ? g.ns[p] / a : -1, c = can ? can[p] : NaN;
    if (g.c6[p]) kind[p] = 2; else if (c === c ? c < 1.5 : fs >= 0.85) kind[p] = 5; }
  for (let j = 1; j < W - 1; j++) for (let i = 1, o = j * W; i < W - 1; i++) { const p = o + i; if (kind[p] !== 5) continue;
    let n = 0; for (let b = -1; b <= 1; b++) for (let a = -1; a <= 1; a++) if ((a || b) && hs[p + b * W + a] >= 2.5) n++;
    if (n < 3) { kind[p] = 0; g.drop = g.drop || []; g.drop.push(p); } else solid++; }
  /* the edge of a roof or a rock face sends pulses back in pieces, as a tree does: a raised pixel with three solid neighbours
     or more at much its own height is solid too */
  const add = [];
  for (let j = 1; j < W - 1; j++) for (let i = 1, o = j * W; i < W - 1; i++) { const p = o + i, h = hs[p]; if (kind[p] || !(h >= 2.5)) continue;
    let n = 0; for (let b = -1; b <= 1; b++) for (let a = -1; a <= 1; a++) { const q = p + b * W + a; if (kind[q] && Math.abs(hs[q] - h) < 3) n++; }
    if (n >= 3) add.push(p); }
  for (const p of add) kind[p] = 5;
  if (g.drop) for (const p of g.drop) { hs[p] = 0; if (terrain && terrain[p] === terrain[p]) surface[p] = terrain[p]; }
  if (PT.stats) PT.stats.solid = solid;
  return kind;
}
/* Overture's parts that start in the air, over a point surface: the points have the part too, but as a surface they fill it
   down to the ground (the Space Needle's saucer, a column 40 m wide). Inside such a part's outline, pixels the points
   raise to the part's own height go back down to Overture's ground-standing building there, or to the ground, and the
   part is stood up as a block as elsewhere */
function ptCarve(ctx, S, terrain, bld){
  if (!bld || !bld.hang || !terrain) return bld ? bld.hang : null;
  const W = ctx.W, B = ctx.box, k = W / (B.x1 - B.x0), tmp = new Float32Array(W * W).fill(NaN);
  for (const b of bld.hang) {
    const ring = []; let x0 = 1e9, x1 = -1e9, y0 = 1e9, y1 = -1e9;
    for (let i = 0; i < b.pts.length; i += 2) { const x = (mercX(b.pts[i]) - B.x0) * k, y = (B.y1 - mercY(b.pts[i + 1])) * k; ring.push([x, y]); if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
    /* the points draw the part a few metres wider than the map does: the outline is grown by three and a half pixels */
    { let cx = 0, cy = 0, R = 0; for (const p of ring) { cx += p[0]; cy += p[1]; } cx /= ring.length; cy /= ring.length; for (const p of ring) R += Math.hypot(p[0] - cx, p[1] - cy); R = Math.max(1, R / ring.length);
      const s = (R + 3.5) / R; for (const p of ring) { p[0] = cx + (p[0] - cx) * s; p[1] = cy + (p[1] - cy) * s; } x0 -= 4; x1 += 4; y0 -= 4; y1 += 4; }
    fillRings(tmp, W, [ring], 1);
    for (let y = Math.max(0, Math.floor(y0)); y <= Math.min(W - 1, Math.ceil(y1)); y++) for (let x = Math.max(0, Math.floor(x0)); x <= Math.min(W - 1, Math.ceil(x1)); x++) {
      const p = y * W + x; if (!(tmp[p] === tmp[p])) continue; tmp[p] = NaN;
      const t = terrain[p], v = S[p]; if (!(t === t) || !(v === v) || v - t < b.mh - 3) continue;
      const gh = bld.heights[p]; S[p] = t + (gh === gh ? Math.min(v - t, gh) : 0);
    }
  }
  return bld.hang;
}

/* A mountain survey's surface stands above its bare ground on cliffs, towers and boulder fields as it does on woods (the bare
   ground is smoothed there), and a raised pixel that no map calls a building is drawn as trees: the scree under the Drei
   Zinnen came out wooded (20 December 2026). For a source marked rock, a raised pixel is rock (kind 5, drawn as ground at
   its full height) where no tree can be: above the tree line (rock.line, metres); or where Meta's tree-height model sees no
   tree (under 1.5 m) and the place is near the tree line (above rock.mixed) or the bare ground is steep (rock.steep, rise
   over run). Meta alone will not do lower down: it misses trees the survey has (the trees by Santa Maddalena church
   became mounds). Without Meta's answer only the tree line is used. */
function rockKind(ctx, surface, terrain, can, R){
  const W = ctx.W, kind = new Uint8Array(W * W), d = 2 * (ctx.box.x1 - ctx.box.x0) / W * Math.cos(ctx.lat * D2R), s2 = R.steep * R.steep; let n = 0;
  for (let j = 0; j < W; j++) for (let i = 0, p = j * W; i < W; i++, p++) {
    const t = terrain[p]; if (!(surface[p] - t >= 2.5)) continue;
    if (t >= R.line) { kind[p] = 5; n++; continue; }
    const c = can ? can[p] : NaN; if (!(c < 1.5)) continue;
    if (t >= R.mixed) { kind[p] = 5; n++; continue; }
    if (i < 1 || j < 1 || i >= W - 1 || j >= W - 1) continue;
    const gx = (terrain[p + 1] - terrain[p - 1]) / d, gy = (terrain[p + W] - terrain[p - W]) / d;
    if (gx * gx + gy * gy >= s2) { kind[p] = 5; n++; }
  }
  return n ? kind : null;
}
/* The whole answer for one ring: national surface and terrain where there is one, then trees and
   buildings from the global sources over whatever is left bare. */
async function fetchFor(ctx){
  /* coverage boxes are rough and overlap at borders, so every source whose box holds the pin is
     tried in turn until one has data here */
  const cands = SOURCES.filter(s => ctx.lat >= s.box[0] && ctx.lat <= s.box[1] && ctx.lon >= s.box[2] && ctx.lon <= s.box[3] && (!s.where || s.where(ctx.lat, ctx.lon)) && (!s.needs || CFG.tokens[s.needs]) && (!s.proxy || CFG.proxy));
  const credits = [], names = [];
  let surface = null, terrain = null, pending = null, kind = null, degraded = false, used = null, treesShort = false;
  for (const src of cands) {
    /* a source that errors (rather than answering "nothing here") is having a bad day: the result
       is marked so it is not kept offline, and the next visit asks again */
    const [a, b] = await Promise.all([src.surface ? src.surface(ctx).catch(() => { degraded = true; return null; }) : null, src.terrain ? src.terrain(ctx).catch(() => { degraded = true; return null; }) : null]);
    if (share(a) > 0.05 && agrees(a, ctx.H)) surface = a;
    if (share(b) > 0.05 && agrees(b, ctx.H)) terrain = b;
    if (surface || terrain) { credits.push(src.credit); names.push(surface && surface.label || src.name); used = src; break; }
  }
  /* a point surface still on its way: Scout comes back for it; one that is here says which of its raised pixels are solid */
  if (ctx.ptPending) pending = ctx.ptPending;
  let ptk = null, ptCan = null; const ptG = surface && surface.pt ? surface.pt : null;
  if (surface && surface.pt) { const can = await within(rm(ctx, 'can', metaCanopy).catch(() => null), ctx.patient ? 30000 : 12000); if (!can || can.partial) treesShort = true; ptk = ptKind(ctx, surface, terrain, can); ptCan = can; }
  else if (surface && terrain && used && used.rock) { const can = await within(rm(ctx, 'can', metaCanopy).catch(() => null), ctx.patient ? 30000 : 12000);
    if (!can || can.partial) treesShort = true; ptk = rockKind(ctx, surface, terrain, can, used.rock); if (can && ptk) credits.push('Canopy height \u00a9 Meta and WRI');
    /* the tree model did not answer (in testing it often failed on a first visit, and twice hung for minutes): it is asked
       again and Scout comes back once, when it answers or after 45 seconds, so that the patient pass's result is the one
       kept offline */
    if (!can && !ctx.patient) { const p0 = pending, p1 = within(rm(ctx, 'can', metaCanopy).catch(() => null), 45000).then(() => true); pending = p0 ? Promise.all([p0, p1]).then(() => true) : p1; } }
  let hang = null;
  /* national surface covers most of the ring: done. Otherwise lay trees and buildings on the ground */
  if (share(surface) < 0.6) {
    const base = terrain || ctx.H;
    /* neither may hold the view up for long: the ground is already on screen */
    const canP = rm(ctx, 'can', metaCanopy).catch(() => null);
    const [can, bld] = await Promise.all([within(canP, ctx.patient ? 30000 : 12000), within(rm(ctx, 'bld', buildings).catch(() => null), 20000)]);
    /* a tree-height file that failed, or did not come in time: the trees may be short. Not kept, and Scout asks once more */
    if (can ? can.partial : true) treesShort = true;
    if (can && can.partial && !ctx.patient) { const p0 = pending, p1 = new Promise(r => setTimeout(() => r(true), 4000)); pending = p0 ? Promise.all([p0, p1]).then(() => true) : p1; }
    /* tree height still on its way: say so, and let the caller come back for it */
    if (!can && !ctx.patient) { const p0 = pending, p1 = canP.then(v => !!v || (ctx.canFailed ? new Promise(q => setTimeout(() => q(true), 4000)) : false)); pending = p0 ? Promise.all([p0, p1]).then(a => a[0] || a[1]) : p1; }
    if (can || bld) {
      const out = surface ? Float32Array.from(surface) : new Float32Array(ctx.W * ctx.W).fill(NaN);
      /* what each raised pixel is, so trees and houses can be drawn as themselves: 1 tree, 2 building */
      kind = new Uint8Array(out.length);
      for (let i = 0; i < out.length; i++) {
        if (bld && bld.heights[i] === bld.heights[i]) kind[i] = 2;
        if (out[i] === out[i]) continue;
        const g = base[i]; if (!(g === g)) continue;
        let v = g;
        if (can && can[i] === can[i] && can[i] > 1) { v = Math.max(v, g + can[i]); kind[i] = 1; }
        if (bld && bld.heights[i] === bld.heights[i]) { v = Math.max(v, g + bld.heights[i]); kind[i] = 2; }
        out[i] = v;
      }
      /* Overture's parts that start in the air, where no national survey covers the patch under them */
      if (bld && bld.hang) { const had = surface; hang = had && had.pt ? ptCarve(ctx, out, terrain || base, bld) : had ? bld.hang.filter(b => !(had[b.k] === had[b.k])) : bld.hang; }
      surface = out;
      if (can) { if (!credits.includes('Canopy height \u00a9 Meta and WRI')) credits.push('Canopy height \u00a9 Meta and WRI'); names.push('Meta tree height'); }
      if (bld) { credits.push(bld.credit || 'Buildings \u00a9 OpenStreetMap contributors'); names.push(bld.name || bld.count + ' OpenStreetMap buildings'); }
      if (!terrain) terrain = Float32Array.from(base);
    }
  }
  /* a national surface model has roofs in it but does not say which bumps they are: OpenStreetMap
     outlines mark them, so they are drawn as buildings rather than woods */
  if (surface && !kind) {
    const [bld, brg] = await Promise.all([within(rm(ctx, 'bld', buildings).catch(() => null), 8000), within(ofmStructures(ctx).catch(() => null), 8000)]);
    if (bld || brg) {
      kind = new Uint8Array(surface.length);
      if (bld && surface.pt) hang = ptCarve(ctx, surface, terrain, bld);
      /* 3: a bridge or viaduct, drawn solid like a building, never as trees; 4: water */
      if (brg && brg.water) for (let i = 0; i < kind.length; i++) if (brg.water[i]) kind[i] = 4;
      if (brg) for (let i = 0; i < kind.length; i++) if (brg.mask[i]) kind[i] = 3;
      if (bld) for (let i = 0; i < kind.length; i++) if (bld.heights[i] === bld.heights[i]) kind[i] = 2;
      credits.push(bld && bld.src === 'overture' ? 'Building outlines \u00a9 Overture Maps Foundation \u00b7 bridges \u00a9 OpenStreetMap contributors' : 'Building and bridge outlines \u00a9 OpenStreetMap contributors');
    }
  }
  if (ptk) { if (!kind) kind = ptk; else for (let i = 0; i < kind.length; i++) if (!kind[i] && ptk[i]) kind[i] = ptk[i]; }
  /* openings under rock round the subject (ptOpen): the read is given a while, and if it is still on its way Scout comes back */
  if (ptG && surface && terrain && kind && ctx.ptFocus) { try { let op = ptOpen(ctx, ptG, surface, terrain, kind, ptCan);
      if (op && op.then) { const job = op; await within(job, ctx.patient ? 60000 : 20000); op = ptOpen(ctx, ptG, surface, terrain, kind, ptCan);
        if (op && op.then) { op = null; if (!ctx.patient) { const p0 = pending, p1 = within(job, 60000).then(() => true); pending = p0 ? Promise.all([p0, p1]).then(() => true) : p1; } } }
      if (op && op.length) hang = (hang || []).concat(op); } catch (e) {} }
  /* nothing yet, but the trees may still come: Scout is told to come back */
  if (!surface && !terrain) return pending ? { surface: null, terrain: null, kind: null, name: '', credit: '', terrainOnly: true, pending, degraded: true, hang: null } : null;
  if (surface || terrain) degraded = degraded && !names.some(n => cands.some(c => c.name === n));
  if (treesShort && !ctx.canNone) degraded = true;
  return { surface, terrain, kind, name: names.join(' + '), credit: credits.join(' \u00b7 '), terrainOnly: !surface, pending, degraded, hang };
}

/* ---------------- obstacles, for Shotfinder ----------------
   What stands above the bare ground over a grid round a subject, in metres, for lines of sight across a
   town: a national surface less its terrain where there is one (buildings, trees and walls as surveyed),
   else mapped buildings over the tree height; NaN where nothing is known. Only sources that scale their
   answer on the server are asked for a grid this coarse: the others would send every metre of it. */
async function obstacles(ctx){
  const N = ctx.W * ctx.W, nd = new Float32Array(N).fill(NaN), names = [], credits = [];
  const cands = SOURCES.filter(s => s.scales && s.surface && s.terrain && ctx.lat >= s.box[0] && ctx.lat <= s.box[1] && ctx.lon >= s.box[2] && ctx.lon <= s.box[3] && (!s.where || s.where(ctx.lat, ctx.lon)) && (!s.needs || CFG.tokens[s.needs]) && (!s.proxy || CFG.proxy));
  let got = 0;
  for (const src of cands) {
    const [a, b] = await Promise.all([within(src.surface(ctx).catch(() => null), 150000), within(src.terrain(ctx).catch(() => null), 150000)]);
    if (!(share(a) > 0.05 && share(b) > 0.05)) continue;
    for (let i = 0; i < N; i++) { const s = a[i], g = b[i]; if (s === s && g === g && s !== 0 && g !== 0) { nd[i] = Math.min(500, Math.max(0, s - g)); got++; } }
    names.push(src.name); credits.push(src.credit); break;
  }
  /* the US: the survey's own surface, by way of the lidar worker (ptObstacles); the maps fill only what it leaves */
  if (got < N * 0.6 && CFG.lidar && ctx.lat >= 18 && ctx.lat <= 72 && ctx.lon <= -64) {
    const u = await within(ptObstacles(ctx).catch(() => null), 150000);
    if (u) { for (let i = 0; i < N; i++) if (!(nd[i] === nd[i]) && u.nd[i] === u.nd[i]) { nd[i] = u.nd[i]; got++; } names.push(u.name); credits.push('3DEP lidar \u00a9 USGS'); }
  }
  if (got < N * 0.6) {
    const [can, bld] = await Promise.all([within(metaCanopy(ctx).catch(() => null), 60000), within(buildings(ctx).catch(() => null), 60000)]);
    const bh = bld && bld.heights;
    if (can || bh) {
      for (let i = 0; i < N; i++) { if (nd[i] === nd[i]) continue;
        const c = can ? can[i] : NaN, h = bh ? bh[i] : NaN;
        if (c === c || h === h) nd[i] = Math.max(c === c && c > 1 ? c : 0, h === h ? h : 0); }
      if (bh) names.push('mapped buildings');
      if (can) { names.push('Meta tree height'); credits.push('Canopy height \u00a9 Meta and WRI'); }
    }
  }
  return { nd, names, credits };
}

/* the national survey Shotfinder would read buildings and trees from here, by name, or null for maps */
function surveyAt(lat, lon){
  const s = SOURCES.find(s => s.scales && s.surface && s.terrain && lat >= s.box[0] && lat <= s.box[1] && lon >= s.box[2] && lon <= s.box[3] && (!s.where || s.where(lat, lon)) && (!s.needs || CFG.tokens[s.needs]) && (!s.proxy || CFG.proxy));
  return s ? s.name : null;
}

function config(o){ if (o) { if (o.tokens) Object.assign(CFG.tokens, o.tokens); if (o.proxy != null) CFG.proxy = o.proxy; if (o.canopyBlock) CFG.canopyBlock = o.canopyBlock; if (o.overture) CFG.overture = o.overture; if (o.overtureBase) CFG.overtureBase = o.overtureBase; if (o.lidar != null) CFG.lidar = o.lidar; } return { ...CFG }; }
function coverage(lat, lon){ const s = SOURCES.find(s => lat >= s.box[0] && lat <= s.box[1] && lon >= s.box[2] && lon <= s.box[3] && (!s.where || s.where(lat, lon)) && (!s.needs || CFG.tokens[s.needs])); return s ? s.name : null; }

window.NoctoSurfaces = { points: PT, usgsPoints, obstacles, surveyAt, metaCanopy, buildings, overtureBuildings, farBuildings, farStructures, osmTowers, bldSource, ofmPaths, ofmStructures, SOURCES, fetchFor, config, coverage, lv95, nztm, nzTiles, osgb, osgbSquare, lcc3979 };
})();
