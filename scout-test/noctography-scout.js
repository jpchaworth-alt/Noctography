/* Noctography: scouting. The ground as a picture, the sky's own colour, the catalogue, and the night as a strip you drag.
   ------------------------------------------------------------------------------------------
   The skyline module (noctography-terrain.js) turns elevation data into a line: altitude by
   azimuth. This module turns the same data into a landscape you can recognise: a textured
   heightfield, viewed from eye height at the pin, through the same gnomonic lens model the
   framing view and Sky AR already use. The sky is drawn on a 2D canvas underneath; the ground
   is drawn in WebGL on top, so anything behind a ridge is hidden by the ridge itself.

   Data: AWS Terrain Tiles (Terrarium PNG, no key) for height, Esri World Imagery (already the
   Satellite layer on Place) for texture. Three rings at three zooms, because angular detail
   matters near you and coverage matters far away: about 9 km at ~12 m, 60 km at ~50 m, and
   480 km at ~400 m. Each ring is one mesh with one texture atlas. Outer rings skip the ground
   the inner ring already covers.

   Coordinates are a local frame at the pin: x east, y north, z up, metres. Every vertex is
   placed by its true bearing and great-circle distance from the pin, so directions are exact
   from where the camera stands, which is the only place it ever stands. Heights carry the
   curvature drop d²/2R_eff, the same dodge the skyline cast uses, so a far ridge sits where the
   skyline says it does.
   ------------------------------------------------------------------------------------------ */
"use strict";
(function () {
if (window.NoctoScout) return;

const DEM_BASE = 'https://s3.amazonaws.com/elevation-tiles-prod/terrarium/';
const IMG_BASE = 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/';
const TILE = 256;
const D2R = Math.PI / 180, R2D = 180 / Math.PI;
const R_EARTH = 6371000, R_EFF = R_EARTH * 7 / 6;

/* rings: metres per pixel target, tiles across, vertex step in pixels */
const RINGS = [
  { targetM: 12,  n: 3, step: 2 },
  { targetM: 50,  n: 5, step: 4 },
  { targetM: 400, n: 5, step: 5 },
];
const MAX_Z = 14;

function lonToX(lon, z){ return (lon + 180) / 360 * Math.pow(2, z); }
function latToY(lat, z){
  const s = Math.min(85.0511, Math.max(-85.0511, lat)) * D2R;
  return (1 - Math.log(Math.tan(s) + 1 / Math.cos(s)) / Math.PI) / 2 * Math.pow(2, z);
}
function xToLon(x, z){ return x / Math.pow(2, z) * 360 - 180; }
function yToLat(y, z){
  const n = Math.PI - 2 * Math.PI * y / Math.pow(2, z);
  return R2D * Math.atan(0.5 * (Math.exp(n) - Math.exp(-n)));
}
function ringsFor(lat){
  const base = 156543.03392 * Math.cos(lat * D2R);
  return RINGS.map(r => {
    const z = Math.max(3, Math.min(MAX_Z, Math.ceil(Math.log2(base / r.targetM))));
    return { z, n: r.n, step: r.step, mPerPx: base / Math.pow(2, z) };
  });
}
/* bearing and distance from the pin, for placing a vertex */
function bearingDist(lat0, lon0, lat, lon){
  const la0 = lat0 * D2R, la1 = lat * D2R, dLon = (lon - lon0) * D2R;
  const y = Math.sin(dLon) * Math.cos(la1);
  const x = Math.cos(la0) * Math.sin(la1) - Math.sin(la0) * Math.cos(la1) * Math.cos(dLon);
  const br = Math.atan2(y, x);
  const a = Math.sin((la1 - la0) / 2) ** 2 + Math.cos(la0) * Math.cos(la1) * Math.sin(dLon / 2) ** 2;
  const d = 2 * R_EARTH * Math.asin(Math.min(1, Math.sqrt(a)));
  return { br, d };
}

/* ---------------- what one place costs ---------------- */
function plan(lat, lon){
  const rings = ringsFor(lat).map(r => {
    const cx = Math.floor(lonToX(lon, r.z)), cy = Math.floor(latToY(lat, r.z));
    const h = Math.floor(r.n / 2);
    return Object.assign({}, r, { x0: cx - h, y0: cy - h, tiles: r.n * r.n });
  });
  const tiles = rings.reduce((s, r) => s + r.tiles, 0);
  return { rings, tiles, requests: tiles * 2, bytes: tiles * 95000 };
}
function sizeLine(lat, lon){
  const p = plan(lat, lon);
  const mb = p.bytes / 1048576;
  return { tiles: p.tiles, line: 'About ' + mb.toFixed(1) + ' MB of ground and imagery, ' + p.tiles + ' tiles of each.' };
}

/* ---------------- fetch ---------------- */
async function fetchDem(z, x, y){
  const n = Math.pow(2, z);
  x = ((x % n) + n) % n;
  if (y < 0 || y >= n) return null;
  const r = await fetch(DEM_BASE + z + '/' + x + '/' + y + '.png');
  if (!r.ok) return null;
  const img = window.NoctoPNG ? await window.NoctoPNG.rgba(await r.arrayBuffer()) : null;
  if (!img) return null;
  const px = img.px;
  const out = new Float32Array(TILE * TILE);
  for (let i = 0, p = 0; i < out.length; i++, p += 4) {
    const e = (px[p] * 256 + px[p + 1] + px[p + 2] / 256) - 32768;
    out[i] = e < 0 ? 0 : e;   // the sea surface makes the horizon, not the sea bed
  }
  return out;
}
function fetchImg(z, x, y){
  return new Promise(res => {
    const n = Math.pow(2, z);
    x = ((x % n) + n) % n;
    if (y < 0 || y >= n) return res(null);
    const im = new Image();
    im.crossOrigin = 'anonymous';
    im.onload = () => res(im);
    im.onerror = () => res(null);
    im.src = IMG_BASE + z + '/' + y + '/' + x;
  });
}

/* ---------------- a ring: heights, texture atlas, mesh ---------------- */
async function loadRing(r, lat, lon, onTile){
  const W = r.n * TILE;
  const heights = new Float32Array(W * W);
  const atlas = document.createElement('canvas');
  atlas.width = W; atlas.height = W;
  const actx = atlas.getContext('2d');
  actx.fillStyle = '#20242c'; actx.fillRect(0, 0, W, W);
  const jobs = [];
  for (let ty = 0; ty < r.n; ty++) for (let tx = 0; tx < r.n; tx++) jobs.push({ tx, ty });
  let failed = 0;
  const LANES = 6;
  const run = async () => {
    while (jobs.length) {
      const j = jobs.shift();
      const [dem, img] = await Promise.all([
        fetchDem(r.z, r.x0 + j.tx, r.y0 + j.ty).catch(() => null),
        fetchImg(r.z, r.x0 + j.tx, r.y0 + j.ty),
      ]);
      if (dem) {
        for (let py = 0; py < TILE; py++)
          heights.set(dem.subarray(py * TILE, py * TILE + TILE), (j.ty * TILE + py) * W + j.tx * TILE);
      } else failed++;
      if (img) actx.drawImage(img, j.tx * TILE, j.ty * TILE);
      if (onTile) onTile();
    }
  };
  await Promise.all(Array.from({ length: LANES }, run));
  return { heights, atlas, W, failed };
}

/* Vertices at every `step` pixels. Position from bearing and distance; height with the curvature
   drop; normal from the height gradient in the pixel grid, which is good enough for moonlight. */
function buildMesh(r, data, lat, lon, cut){
  const W = data.W, s = r.step, H = data.heights;
  const nv = Math.floor((W - 1) / s) + 1;
  const pos = new Float32Array(nv * nv * 3);
  const uv = new Float32Array(nv * nv * 2);
  const nrm = new Float32Array(nv * nv * 3);
  const inside = new Uint8Array(nv * nv);
  const hAt = (px, py) => H[Math.min(W - 1, Math.max(0, py)) * W + Math.min(W - 1, Math.max(0, px))];
  for (let j = 0; j < nv; j++) {
    const py = Math.min(W - 1, j * s);
    const la = yToLat(r.y0 + (py + 0.5) / TILE, r.z);
    for (let i = 0; i < nv; i++) {
      const px = Math.min(W - 1, i * s);
      const lo = xToLon(r.x0 + (px + 0.5) / TILE, r.z);
      const bd = bearingDist(lat, lon, la, lo);
      const h = hAt(px, py) - bd.d * bd.d / (2 * R_EFF);
      const k = j * nv + i;
      pos[k * 3] = bd.d * Math.sin(bd.br);
      pos[k * 3 + 1] = bd.d * Math.cos(bd.br);
      pos[k * 3 + 2] = h;
      uv[k * 2] = (px + 0.5) / W;
      uv[k * 2 + 1] = (py + 0.5) / W;
      const dzdx = (hAt(px + s, py) - hAt(px - s, py)) / (2 * s * r.mPerPx);
      const dzdy = (hAt(px, py - s) - hAt(px, py + s)) / (2 * s * r.mPerPx);
      const len = Math.hypot(dzdx, dzdy, 1);
      nrm[k * 3] = -dzdx / len; nrm[k * 3 + 1] = -dzdy / len; nrm[k * 3 + 2] = 1 / len;
      if (cut) inside[k] = (la > cut.s && la < cut.n && lo > cut.w && lo < cut.e) ? 1 : 0;
    }
  }
  const idx = new Uint32Array((nv - 1) * (nv - 1) * 6);
  let q = 0;
  for (let j = 0; j < nv - 1; j++) for (let i = 0; i < nv - 1; i++) {
    const a = j * nv + i, b = a + 1, c = a + nv, d = c + 1;
    if (cut && inside[a] && inside[b] && inside[c] && inside[d]) continue;
    idx[q++] = a; idx[q++] = c; idx[q++] = b;
    idx[q++] = b; idx[q++] = c; idx[q++] = d;
  }
  return { pos, uv, nrm, idx: idx.subarray(0, q), count: q };
}
/* the lat/lon box a ring covers, shrunk a little so the seam is a sliver of overlap, not a gap */
function boxOf(r){
  const W = r.n;
  const pad = 0.02 * W;
  return {
    w: xToLon(r.x0 + pad, r.z), e: xToLon(r.x0 + W - pad, r.z),
    n: yToLat(r.y0 + pad, r.z), s: yToLat(r.y0 + W - pad, r.z),
  };
}

/* ---------------- WebGL ---------------- */
const VS = `
attribute vec3 aPos; attribute vec2 aUv; attribute vec3 aNrm;
uniform mat4 uMVP;
varying vec2 vUv; varying vec3 vNrm; varying float vDist;
void main(){
  vUv = aUv; vNrm = aNrm; vDist = length(aPos.xy);
  gl_Position = uMVP * vec4(aPos, 1.0);
}`;
const FS = `
precision mediump float;
uniform sampler2D uTex;
uniform vec3 uSun; uniform vec3 uMoon; uniform float uSunAlt; uniform float uMoonLight;
uniform float uGain; uniform float uHazeM; uniform float uHaze; uniform float uNv; uniform float uTrue;
varying vec2 vUv; varying vec3 vNrm; varying float vDist;
void main(){
  vec3 col = texture2D(uTex, vUv).rgb;
  float luma = dot(col, vec3(0.299, 0.587, 0.114));
  vec3 n = normalize(vNrm);
  /* daylight: the imagery as it is, lit by the sun */
  float day = smoothstep(-6.0, 4.0, uSunAlt);
  vec3 dayCol = col * (0.45 + 0.55 * max(dot(n, uSun), 0.0));
  /* night: desaturated, cool, lit by skyglow and whatever moon there is */
  vec3 base = mix(vec3(luma), col, 0.35) * vec3(0.62, 0.68, 0.82);
  /* a long exposure lifts the ground well above what the eye sees: skyglow alone shows the shape */
  float amb = 0.32;
  float moon = max(dot(n, uMoon), 0.0) * uMoonLight * 1.3;
  vec3 nightCol = base * (amb + moon) * uGain;
  /* true colour: what minutes of exposure actually record, the ground's own colour at full
     saturation, lifted by the gain, rather than what a dark-adapted eye sees */
  nightCol = mix(nightCol, col * (0.5 + moon) * uGain * 1.15, uTrue);
  /* twilight sits between, warmer and dimmer than day */
  vec3 twi = col * vec3(0.55, 0.5, 0.55) * (0.2 + 0.3 * max(dot(n, uSun), 0.0));
  twi = mix(twi, col * (0.45 + 0.4 * max(dot(n, uSun), 0.0)) * max(uGain, 0.8), uTrue);
  float tw = smoothstep(-12.0, -2.0, uSunAlt) * (1.0 - day);
  vec3 c = mix(nightCol, twi, tw);
  c = mix(c, dayCol, day);
  /* distance haze towards the colour of the sky at the horizon */
  vec3 hazeNight = vec3(0.045, 0.05, 0.075) * (0.6 + 0.4 * uGain);
  vec3 hazeDay = vec3(0.62, 0.7, 0.84);
  vec3 hazeCol = mix(mix(hazeNight, vec3(0.25, 0.2, 0.3), tw), hazeDay, day);
  float f = (1.0 - exp(-vDist / uHazeM)) * uHaze * mix(1.0, 0.6, uTrue);
  c = mix(c, hazeCol, f);
  if (uNv > 0.5) { float l = dot(c, vec3(0.3, 0.59, 0.11)); c = vec3(l * 1.6, l * 0.22, l * 0.08); }
  gl_FragColor = vec4(c, 1.0);
}`;

/* Is WebGL being drawn on the processor? Asked once. A browser with graphics acceleration off still
   offers WebGL, and smoothing the edges of the ground there costs most of the frame. */
let swProbe = null;
function software(){
  if (swProbe != null) return swProbe;
  swProbe = false;
  try {
    const c = document.createElement('canvas'), g = c.getContext('webgl');
    if (g) {
      const x = g.getExtension('WEBGL_debug_renderer_info');
      swProbe = /swiftshader|llvmpipe|softpipe|software|basic render/i.test(String(g.getParameter(x ? x.UNMASKED_RENDERER_WEBGL : g.RENDERER) || ''));
      const l = g.getExtension('WEBGL_lose_context'); if (l) l.loseContext();
    }
    c.width = c.height = 0;
  } catch (e) {}
  return swProbe;
}
function makeGL(canvas){
  const gl = canvas.getContext('webgl', { alpha: true, antialias: !software(), premultipliedAlpha: false, preserveDrawingBuffer: true });
  if (!gl) return null;
  if (!gl.getExtension('OES_element_index_uint')) return null;
  const sh = (t, src) => { const s = gl.createShader(t); gl.shaderSource(s, src); gl.compileShader(s);
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s)); return s; };
  const prog = gl.createProgram();
  gl.attachShader(prog, sh(gl.VERTEX_SHADER, VS)); gl.attachShader(prog, sh(gl.FRAGMENT_SHADER, FS));
  gl.linkProgram(prog);
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(prog));
  const a = { pos: gl.getAttribLocation(prog, 'aPos'), uv: gl.getAttribLocation(prog, 'aUv'), nrm: gl.getAttribLocation(prog, 'aNrm') };
  const u = {};
  ['uMVP', 'uTex', 'uSun', 'uMoon', 'uSunAlt', 'uMoonLight', 'uGain', 'uHazeM', 'uHaze', 'uNv', 'uTrue'].forEach(k => u[k] = gl.getUniformLocation(prog, k));
  return { gl, prog, a, u, rings: [] };
}
function upload(G, mesh, atlas){
  const gl = G.gl;
  const buf = (data, target) => { const b = gl.createBuffer(); gl.bindBuffer(target || gl.ARRAY_BUFFER, b); gl.bufferData(target || gl.ARRAY_BUFFER, data, gl.STATIC_DRAW); return b; };
  const tex = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGB, gl.RGB, gl.UNSIGNED_BYTE, atlas);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  return { pos: buf(mesh.pos), uv: buf(mesh.uv), nrm: buf(mesh.nrm), idx: buf(mesh.idx, gl.ELEMENT_ARRAY_BUFFER), count: mesh.count, tex };
}

/* column-major 4x4 helpers, just enough for one camera */
function perspective(hfovDeg, vfovDeg, near, far){
  const fx = 1 / Math.tan(hfovDeg / 2 * D2R), fy = 1 / Math.tan(vfovDeg / 2 * D2R);
  const nf = 1 / (near - far);
  return new Float32Array([fx, 0, 0, 0, 0, fy, 0, 0, 0, 0, (far + near) * nf, -1, 0, 0, 2 * far * near * nf, 0]);
}
function lookAt(eye, az, alt){
  const f = [Math.sin(az * D2R) * Math.cos(alt * D2R), Math.cos(az * D2R) * Math.cos(alt * D2R), Math.sin(alt * D2R)];
  const up0 = [0, 0, 1];
  let s = cross(f, up0); const sl = Math.hypot(s[0], s[1], s[2]) || 1; s = s.map(v => v / sl);
  const u = cross(s, f);
  return new Float32Array([
    s[0], u[0], -f[0], 0,
    s[1], u[1], -f[1], 0,
    s[2], u[2], -f[2], 0,
    -dot(s, eye), -dot(u, eye), dot(f, eye), 1,
  ]);
}
function cross(a, b){ return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]; }
function dot(a, b){ return a[0] * b[0] + a[1] * b[1] + a[2] * b[2]; }
function mul(a, b){
  const o = new Float32Array(16);
  for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) {
    let s = 0; for (let k = 0; k < 4; k++) s += a[k * 4 + r] * b[c * 4 + k];
    o[c * 4 + r] = s;
  }
  return o;
}
function dirOf(az, alt){ return [Math.sin(az * D2R) * Math.cos(alt * D2R), Math.cos(az * D2R) * Math.cos(alt * D2R), Math.sin(alt * D2R)]; }

/* ---------------- the scene ---------------- */
class Scene {
  constructor(canvas){
    this.canvas = canvas;
    this.G = makeGL(canvas);
    this.rings = [];       // { r, data, gpu, box }
    this.ground = 0;
    this.lat = null; this.lon = null;
    this.loading = null;
  }
  get ok(){ return !!this.G; }
  clear(){
    const gl = this.G && this.G.gl;
    if (gl) this.rings.forEach(x => { if (x.gpu) { gl.deleteTexture(x.gpu.tex); [x.gpu.pos, x.gpu.uv, x.gpu.nrm, x.gpu.idx].forEach(b => gl.deleteBuffer(b)); } });
    this.rings = [];
  }
  /* Load a place. Rings arrive in the order they finish, and each one renders as soon as it lands:
     the near ground first, usually, then the far. onProgress(done, total); onRing() after each. */
  async load(lat, lon, onProgress, onRing){
    this.clear();
    this.lat = lat; this.lon = lon;
    const p = plan(lat, lon);
    const token = this.loading = {};
    let done = 0;
    const total = p.tiles;
    const inner = p.rings[0];
    const boxes = p.rings.map(boxOf);
    await Promise.all(p.rings.map(async (r, i) => {
      const data = await loadRing(r, lat, lon, () => { done++; if (onProgress) onProgress(done, total); });
      if (this.loading !== token) return;
      if (i === 0) {
        const W = data.W;
        const fx = (lonToX(lon, r.z) - r.x0) * TILE, fy = (latToY(lat, r.z) - r.y0) * TILE;
        /* The eye stands on the surface the mesh actually draws, not on one height sample: on a
           steep slope the nearest post can sit metres below the triangles around it, which put
           the camera inside the hill and the ground all over the screen. The highest of the posts
           around the pin keeps it above every triangle it could be standing on. */
        const gi = Math.max(0, Math.min(W - 2, Math.floor(fx))), gj = Math.max(0, Math.min(W - 2, Math.floor(fy)));
        const h = (x, y) => data.heights[y * W + x] || 0;
        this.ground = Math.max(h(gi, gj), h(gi + 1, gj), h(gi, gj + 1), h(gi + 1, gj + 1));
      }
      const mesh = buildMesh(r, data, lat, lon, i > 0 ? boxes[i - 1] : null);
      const gpu = this.G ? upload(this.G, mesh, data.atlas) : null;
      this.rings[i] = { r, data, gpu, box: boxes[i] };
      if (onRing) onRing(i);
    }));
    return { ground: this.ground, tiles: total };
  }
  /* height of the model at a lat/lon, from the finest ring that holds it */
  heightAt(lat, lon){
    for (const x of this.rings) {
      if (!x) continue;
      const r = x.r, W = x.data.W;
      const fx = (lonToX(lon, r.z) - r.x0) * TILE, fy = (latToY(lat, r.z) - r.y0) * TILE;
      if (fx < 0 || fy < 0 || fx >= W || fy >= W) continue;
      return x.data.heights[Math.floor(fy) * W + Math.floor(fx)];
    }
    return null;
  }
  /* the skyline altitude along one bearing, cast through the loaded heights: what the ridge in
     the middle of the frame actually is, and how far off */
  skylineAt(az, eyeM){
    if (this.lat == null || !this.rings.some(Boolean)) return null;
    const h0 = this.ground + eyeM;
    let best = -90, bestD = 0;
    const dest = (d) => {
      const dr = d / R_EARTH, br = az * D2R, la = this.lat * D2R, lo = this.lon * D2R;
      const la2 = Math.asin(Math.sin(la) * Math.cos(dr) + Math.cos(la) * Math.sin(dr) * Math.cos(br));
      const lo2 = lo + Math.atan2(Math.sin(br) * Math.sin(dr) * Math.cos(la), Math.cos(dr) - Math.sin(la) * Math.sin(la2));
      return [la2 * R2D, lo2 * R2D];
    };
    for (let d = 40; d < 240000; d += d < 5000 ? 15 : d < 30000 ? 60 : 300) {
      const p = dest(d);
      const h = this.heightAt(p[0], p[1]);
      if (h == null) continue;
      const a = Math.atan2(h - h0 - d * d / (2 * R_EFF), d) * R2D;
      if (a > best) { best = a; bestD = d; }
    }
    return { alt: best, distM: bestD };
  }
  /* Draw. view: { az, alt, hfov, vfov, eyeM }; light: { sunAz, sunAlt, moonAz, moonAlt, moonFrac, gain, hazeKm, haze, nv, trueCol } */
  render(view, light){
    const G = this.G; if (!G) return;
    const gl = G.gl, cv = this.canvas;
    gl.viewport(0, 0, cv.width, cv.height);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    if (!this.rings.some(Boolean)) return;
    gl.enable(gl.DEPTH_TEST);
    gl.enable(gl.CULL_FACE); gl.cullFace(gl.BACK);
    gl.useProgram(G.prog);
    const eye = [0, 0, this.ground + view.eyeM];
    const mvp = mul(perspective(view.hfov, view.vfov, 2, 700000), lookAt(eye, view.az, view.alt));
    gl.uniformMatrix4fv(G.u.uMVP, false, mvp);
    gl.uniform3fv(G.u.uSun, dirOf(light.sunAz, Math.max(light.sunAlt, 2)));
    gl.uniform3fv(G.u.uMoon, dirOf(light.moonAz, Math.max(light.moonAlt, 0)));
    gl.uniform1f(G.u.uSunAlt, light.sunAlt);
    const moonUp = light.moonAlt > 0 ? Math.min(1, light.moonAlt / 10) : 0;
    gl.uniform1f(G.u.uMoonLight, moonUp * Math.pow(light.moonFrac, 1.6) * 0.9);
    gl.uniform1f(G.u.uGain, light.gain);
    gl.uniform1f(G.u.uHazeM, (light.hazeKm || 60) * 1000);
    gl.uniform1f(G.u.uHaze, light.haze == null ? 0.85 : light.haze);
    gl.uniform1f(G.u.uNv, light.nv ? 1 : 0);
    gl.uniform1f(G.u.uTrue, light.trueCol ? 1 : 0);
    gl.uniform1i(G.u.uTex, 0);
    gl.activeTexture(gl.TEXTURE0);
    /* inner ring wins the seam: outer rings are pushed back a touch in depth */
    gl.enable(gl.POLYGON_OFFSET_FILL);
    for (let i = 0; i < this.rings.length; i++) {
      const x = this.rings[i]; if (!x || !x.gpu) continue;
      gl.polygonOffset(i * 2, i * 2);
      const g = x.gpu;
      gl.bindTexture(gl.TEXTURE_2D, g.tex);
      gl.bindBuffer(gl.ARRAY_BUFFER, g.pos); gl.enableVertexAttribArray(G.a.pos); gl.vertexAttribPointer(G.a.pos, 3, gl.FLOAT, false, 0, 0);
      gl.bindBuffer(gl.ARRAY_BUFFER, g.uv); gl.enableVertexAttribArray(G.a.uv); gl.vertexAttribPointer(G.a.uv, 2, gl.FLOAT, false, 0, 0);
      gl.bindBuffer(gl.ARRAY_BUFFER, g.nrm); gl.enableVertexAttribArray(G.a.nrm); gl.vertexAttribPointer(G.a.nrm, 3, gl.FLOAT, false, 0, 0);
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, g.idx);
      gl.drawElements(gl.TRIANGLES, g.count, gl.UNSIGNED_INT, 0);
    }
    gl.disable(gl.POLYGON_OFFSET_FILL);
  }
}

/* ---------------- the sky, on a 2D canvas ----------------
   Gnomonic about the aim, the same projection the framing view uses, so the WebGL ground and the
   canvas sky agree to the pixel. Stars and the galactic band from NoctoPlan; sun and moon from
   NoctoEngine. The Milky Way is the app's own panorama in galactic coordinates, warped through
   the projection cell by cell. */
const NGP_RA = 192.86, NGP_DEC = 27.13, L_NCP = 122.93;
function galToEq(l, b){
  const P = window.NoctoPlan;
  if (P && P.galToEq) return P.galToEq(l, b);
  const lr = (l - L_NCP) * D2R, br = b * D2R, dn = NGP_DEC * D2R;
  const dec = Math.asin(Math.sin(br) * Math.sin(dn) + Math.cos(br) * Math.cos(dn) * Math.cos(lr));
  const y = Math.cos(br) * Math.sin(lr), x = Math.sin(br) * Math.cos(dn) - Math.cos(br) * Math.sin(dn) * Math.cos(lr);
  return { ra: ((NGP_RA + Math.atan2(y, x) * R2D) % 360 + 360) % 360, dec: dec * R2D };
}
let bandLifted = null, bandLoading = false;
function loadBand(src, onReady){
  if (bandLifted) return bandLifted;
  if (bandLoading) return null;
  bandLoading = true;
  const img = new Image();
  img.onload = () => {
    try {
      /* 2048 across is five pixels a degree, all the panorama strip draws at, and a quarter of the
         memory of 4096: on a phone that matters more than detail nobody can see */
      const coarse = window.matchMedia && window.matchMedia('(pointer: coarse)').matches;
      const w = Math.min(coarse ? 2048 : 4096, img.naturalWidth), h = Math.round(w / 2);
      const cv = document.createElement('canvas'); cv.width = w; cv.height = h;
      const cx = cv.getContext('2d', { willReadFrequently: true });
      cx.drawImage(img, 0, 0, w, h);
      /* Black point first, then the lift. The panorama's sky is not one level of dark: JPEG blocks
         and the mosaic's seams sit a few counts above zero, and a bare gamma lift multiplies that
         into mottling. Everything under the cut becomes one black, the arms still come up. */
      const B0 = 7;   // soft toe: quadratic below 2 x B0, so the noise floor goes and the arms stay
      const lut = new Uint8ClampedArray(256);
      for (let i = 0; i < 256; i++) {
        const x = i < 2 * B0 ? i * i / (4 * B0) : i - B0;
        lut[i] = Math.min(1, Math.pow(x / (255 - B0), 0.52) * 1.06) * 255;
      }
      /* NASA's 2020 map (Gaia DR2), reprojected to this galactic layout with its tone already set,
         needs no lift: it is drawn as it comes */
      const strip = Math.max(1, Math.floor(2097152 / w));
      for (let y = /mw_nasa/.test(src) ? h : 0; y < h; y += strip) {
        const d = cx.getImageData(0, y, w, Math.min(strip, h - y)), p = d.data;
        for (let i = 0; i < p.length; i += 4) { p[i] = lut[p[i]]; p[i + 1] = lut[p[i + 1]]; p[i + 2] = lut[p[i + 2]]; }
        cx.putImageData(d, 0, y);
      }
      bandLifted = cv;
      img.src = '';   // the 8k decode is 134 MB; the lifted copy is all anything uses
    } catch (e) { bandLifted = img; }
    if (onReady) onReady();
  };
  img.src = src;
  return null;
}

function projector(aimAlt, aimAz, across, down, W, H){
  const sa = Math.sin(aimAlt * D2R), ca = Math.cos(aimAlt * D2R);
  const kx = (W / 2) / Math.tan(across / 2 * D2R), ky = (H / 2) / Math.tan(down / 2 * D2R);
  const fn = (alt, az) => {
    const s = Math.sin(alt * D2R), c = Math.cos(alt * D2R), dz = (az - aimAz) * D2R;
    const cosc = sa * s + ca * c * Math.cos(dz);
    if (cosc <= 0.05) return null;
    return { x: W / 2 + (c * Math.sin(dz)) / cosc * kx, y: H / 2 - (ca * s - sa * c * Math.cos(dz)) / cosc * ky };
  };
  fn.kx = kx; fn.ky = ky;
  /* which direction sits under a pixel, for the drag and the readout */
  fn.unproject = (x, y) => {
    const X = (x - W / 2) / kx, Y = -(y - H / 2) / ky;
    const rho = Math.hypot(X, Y), c = Math.atan(rho);
    if (rho < 1e-9) return { alt: aimAlt, az: aimAz };
    const alt = Math.asin(Math.cos(c) * sa + (Y * Math.sin(c) * ca) / rho) * R2D;
    const az = aimAz + Math.atan2(X * Math.sin(c), rho * ca * Math.cos(c) - Y * sa * Math.sin(c)) * R2D;
    return { alt, az: ((az % 360) + 360) % 360 };
  };
  return fn;
}

/* the band in night-vision red, made once per band at no more than 2048px across */
function nvBand(src){
  if (src._nvTint) return src._nvTint;
  const w = Math.min(2048, src.width), h = Math.max(1, Math.round(src.height * w / src.width));
  const c = document.createElement('canvas'); c.width = w; c.height = h;
  const x = c.getContext('2d');
  x.filter = 'grayscale(1) sepia(1) saturate(6) hue-rotate(-32deg) brightness(0.9)';
  x.drawImage(src, 0, 0, w, h);
  src._nvTint = c;
  return c;
}
/* affine texture-mapped triangle */
function drawTri(ctx, img, s0, s1, s2, d0, d1, d2){
  const den = (s1[0] - s0[0]) * (s2[1] - s0[1]) - (s2[0] - s0[0]) * (s1[1] - s0[1]);
  if (Math.abs(den) < 1e-9) return;
  const a = ((d1[0] - d0[0]) * (s2[1] - s0[1]) - (d2[0] - d0[0]) * (s1[1] - s0[1])) / den;
  const b = ((d1[1] - d0[1]) * (s2[1] - s0[1]) - (d2[1] - d0[1]) * (s1[1] - s0[1])) / den;
  const c = ((d2[0] - d0[0]) * (s1[0] - s0[0]) - (d1[0] - d0[0]) * (s2[0] - s0[0])) / den;
  const d = ((d2[1] - d0[1]) * (s1[0] - s0[0]) - (d1[1] - d0[1]) * (s2[0] - s0[0])) / den;
  const e = d0[0] - a * s0[0] - c * s0[1], f = d0[1] - b * s0[0] - d * s0[1];
  ctx.save();
  ctx.beginPath(); ctx.moveTo(d0[0], d0[1]); ctx.lineTo(d1[0], d1[1]); ctx.lineTo(d2[0], d2[1]); ctx.closePath();
  ctx.clip();
  ctx.transform(a, b, c, d, e, f);
  ctx.drawImage(img, 0, 0);
  ctx.restore();
}

/* Sky colour for one direction. alt and the bearing offset from the sun both matter: twilight is
   a glow at the sun's azimuth, golden at the horizon and blue above, with the pink belt of Venus
   opposite in civil twilight. Night is a near-uniform dark with a little skyglow at the horizon. */
function skyColour(alt, dAz, sunAlt, gain){
  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
  const t = clamp((alt + 5) / 70, 0, 1);
  const cosD = Math.cos(dAz * D2R);
  const toward = 0.5 + 0.5 * cosD, away = 1 - toward;
  const day = clamp((sunAlt + 3) / 9, 0, 1);
  const tw = clamp((sunAlt + 18) / 18, 0, 1) * (1 - day);   // 0 at astronomical dark, 1 at sunset
  const civ = clamp((sunAlt + 7) / 7, 0, 1) * (1 - day);     // civil twilight only
  /* night */
  let r = 8 + 12 * (1 - t) * gain, g = 9 + 13 * (1 - t) * gain, b = 14 + 20 * (1 - t) * gain;
  /* twilight: a horizon glow whose reach grows as the sun climbs towards the horizon */
  const reach = 6 + 26 * tw;
  const h = Math.exp(-Math.max(alt, 0) / reach);
  const gold = Math.pow(toward, 2.2) * h * tw * tw * civ;
  const blue = h * tw * (0.35 + 0.65 * toward);
  const violet = Math.exp(-Math.max(alt, 0) / (reach * 1.8)) * tw * (0.2 + 0.4 * toward);
  const belt = Math.exp(-Math.abs(alt - 4) / 5) * Math.pow(away, 3) * civ * (1 - Math.pow(civ, 4));
  r += 250 * gold + 40 * blue + 60 * violet + 150 * belt;
  g += 140 * gold + 70 * blue + 40 * violet + 70 * belt;
  b += 40 * gold + 170 * blue + 120 * violet + 110 * belt;
  /* day: blue overhead, pale at the horizon, brighter towards the sun */
  if (day > 0) {
    const dr = 120 + 100 * (1 - t) + 30 * toward * h, dg = 160 + 60 * (1 - t) + 20 * toward * h, db = 225 + 25 * (1 - t);
    r = r * (1 - day) + dr * day; g = g * (1 - day) + dg * day; b = b * (1 - day) + db * day;
  }
  return [clamp(r, 0, 255), clamp(g, 0, 255), clamp(b, 0, 255)];
}

/* ---------------- the star map: catalogue stars, constellation lines, boundaries, names ----------------
   Open data (d3-celestial's files, derived from HYG and the IAU), fetched once from a CDN. Longitude
   in those files is right ascension in degrees wrapped to -180..180. */
const SKY_BASE = 'https://cdn.jsdelivr.net/gh/ofrohn/d3-celestial@master/data/';
const SKY = { stars: null, lines: null, bounds: null, names: null, loading: false, failed: false, deep: null, deepLoading: false };
/* The fainter stars, magnitude 6.2 to 8 (35,000 of them, 5 MB): fetched the first time a view is
   zoomed in far enough to show them, kept as unit vectors so a view only walks the ones near it. */
/* The catalogues are at their J2000 places, while the Moon, the Sun and the sidereal time are of date:
   26 years on, about a third of a degree between them. So each catalogue is moved to the date as it
   loads (a year's drift after that is under a hundredth of a degree), and the planets and the maps of
   the sky as they are drawn. */
const PJD = 2440587.5 + Date.now() / 86400000;
const toDate = (r, d, jd) => { const E = window.NoctoEngine; return E && E.precess ? E.precess(r, d, jd || PJD) : { ra: r, dec: d }; };
const fromDate = (r, d, jd) => { const E = window.NoctoEngine; return E && E.precess ? E.precess(r, d, jd || PJD, true) : { ra: r, dec: d }; };
function loadDeepStars(){
  if (SKY.deep || SKY.deepLoading) return; SKY.deepLoading = true;
  fetch(SKY_BASE + 'stars.8.json').then(r => r.json()).then(j => {
    const out = [];
    (j.features || []).forEach(f => { const m = Number(f.properties.mag); if (!(m > 6.2) || m > 8.05) return;
      const t0 = toDate(ra(f.geometry.coordinates[0]), f.geometry.coordinates[1]), r = t0.ra * D2R, d = t0.dec * D2R, bv = f.properties.bv === '' || f.properties.bv == null ? null : Number(f.properties.bv);
      out.push({ ra: r * R2D, dec: d * R2D, mag: m, bv, x: Math.cos(d) * Math.cos(r), y: Math.cos(d) * Math.sin(r), z: Math.sin(d) }); });
    SKY.deep = out; SKY.deepLoading = false;
    try { window.dispatchEvent(new Event('nocto-deepstars')); } catch (e) {}
  }).catch(() => { SKY.deepLoading = false; });
}
function ra(lon){ return lon < 0 ? lon + 360 : lon; }
function lineSets(fc){
  const out = [];
  (fc.features || []).forEach(f => {
    const g = f.geometry; if (!g) return;
    const push = ring => out.push(ring.map(c => [ra(c[0]), c[1]]));
    if (g.type === 'LineString') push(g.coordinates);
    else if (g.type === 'MultiLineString' || g.type === 'Polygon') g.coordinates.forEach(push);
    else if (g.type === 'MultiPolygon') g.coordinates.forEach(p => p.forEach(push));
  });
  return out;
}
async function loadSkyData(onReady){
  if (SKY.loading || SKY.stars) return;
  SKY.loading = true;
  const get = async n => { const r = await fetch(SKY_BASE + n); if (!r.ok) throw new Error(n); return r.json(); };
  try {
    const [st, li, bo, na] = await Promise.all([get('stars.6.json'), get('constellations.lines.json'), get('constellations.bounds.json'), get('constellations.json')]);
    SKY.stars = (st.features || []).map(f => ({ ra: ra(f.geometry.coordinates[0]), dec: f.geometry.coordinates[1], mag: Number(f.properties.mag), bv: f.properties.bv === '' || f.properties.bv == null ? null : Number(f.properties.bv) })).filter(s => isFinite(s.mag));
    SKY.lines = lineSets(li);
    SKY.bounds = lineSets(bo);
    SKY.names = (na.features || []).map(f => ({ ra: ra(f.geometry.coordinates[0]), dec: f.geometry.coordinates[1], name: f.properties.name || f.properties.desig || f.id }));
    const pz = q => { const t = toDate(q.ra, q.dec); q.ra = t.ra; q.dec = t.dec; };
    SKY.stars.forEach(pz); SKY.names.forEach(pz);
    [SKY.lines, SKY.bounds].forEach(L => L.forEach(ring => ring.forEach(c => { const t = toDate(c[0], c[1]); c[0] = t.ra; c[1] = t.dec; })));
  } catch (e) { SKY.failed = true; }
  SKY.loading = false;
  if (onReady) onReady();
}
/* Star colour from B-V, subtle: Ballesteros temperature, a black body in sRGB, then two thirds of the
   way back to white. Cached by B-V to a hundredth. */
const INK = new Map();
function starInk(bv){
  if (bv == null || !isFinite(bv)) return '#EDEAE2';
  const k = Math.round(bv * 100); let c = INK.get(k); if (c) return c;
  const T = 4600 * (1 / (0.92 * bv + 1.7) + 1 / (0.92 * bv + 0.62)), t = T / 100;
  let r, g, b;
  if (t <= 66) { r = 255; g = 99.47 * Math.log(t) - 161.12; b = t <= 19 ? 0 : 138.52 * Math.log(t - 10) - 305.04; }
  else { r = 329.7 * Math.pow(t - 60, -0.1332); g = 288.12 * Math.pow(t - 60, -0.0755); b = 255; }
  const v = [r, g, b].map(x => Math.max(0, Math.min(255, x)) / 255), m = Math.max(...v), sat = 0.35;
  c = 'rgb(' + v.map((x, i) => Math.round((1 - sat + sat * x / m) * [237, 234, 226][i])).join(',') + ')';
  INK.set(k, c); return c;
}
/* the bright stars come from the planner without a colour: matched once to the catalogue by position */
/* the soft halo a lens and the eye give a bright star: a radial fade three times the core's size */
function glowAt(ctx, x, y, r, col, k){
  const m = /^#(..)(..)(..)$/.exec(col), rgb = m ? [parseInt(m[1], 16), parseInt(m[2], 16), parseInt(m[3], 16)].join(',') : (col.match(/\d+/g) || [237, 234, 226]).slice(0, 3).join(',');
  const R = r * 3.4, g = ctx.createRadialGradient(x, y, 0, x, y, R);
  g.addColorStop(0, 'rgba(' + rgb + ',' + (0.5 * k).toFixed(3) + ')'); g.addColorStop(0.3, 'rgba(' + rgb + ',' + (0.16 * k).toFixed(3) + ')'); g.addColorStop(1, 'rgba(' + rgb + ',0)');
  ctx.fillStyle = g; ctx.beginPath(); ctx.arc(x, y, R, 0, 6.2832); ctx.fill();
}
const BRIGHT_INK = new Map();
function brightInk(s){
  if (!SKY.stars || s.ra == null || s.dec == null) return '#EDEAE2';
  const key = s.ra.toFixed(1) + ',' + s.dec.toFixed(1); let c = BRIGHT_INK.get(key); if (c) return c;
  let best = null, bd = 0.35;
  for (const q of SKY.stars) { if (q.mag > 3) continue; const d = Math.hypot((q.ra - s.ra) * Math.cos(s.dec * D2R), q.dec - s.dec); if (d < bd) { bd = d; best = q; } }
  c = starInk(best ? best.bv : null); BRIGHT_INK.set(key, c); return c;
}
function drawStarMap(ctx, pr, lat, lst, W, H, o){
  const E = window.NoctoEngine; if (!E || (!SKY.stars && !o.grid)) return;
  const dpr = o.dpr || 1, dark = o.dark == null ? 1 : o.dark, nv = !!o.nv;
  const proj = (r, d) => { const c = E.eq2horiz(r, d, lat, lst); if (c.alt < (o.below ? -91 : -8)) return null; const p = pr(c.alt, c.az); return (p && p.f != null && p.f <= 0.05) ? null : p; };
  const kx = pr.kx != null ? pr.kx : (W / 2) / Math.tan((pr.hfovDeg || 60) / 2 * D2R);
  const big = Math.max(W, H);
  const strokeSets = (sets, style, width, dash) => {
    ctx.save(); ctx.strokeStyle = style; ctx.lineWidth = width; if (dash) ctx.setLineDash(dash);
    ctx.beginPath();
    sets.forEach(ring => {
      let prev = null;
      for (let i = 0; i < ring.length; i++) {
        const p = proj(ring[i][0], ring[i][1]);
        if (p && prev && Math.hypot(p.x - prev.x, p.y - prev.y) < big) ctx.lineTo(p.x, p.y);
        else if (p) ctx.moveTo(p.x, p.y);
        prev = p;
      }
    });
    ctx.stroke(); ctx.restore();
  };
  /* The celestial grid: hour circles of right ascension every hour (every two on a wide view), parallels of
     declination every 10° (every 20°), the equator drawn stronger and both poles marked, all of date like the
     stars. Labels: the hours along the equator, the declinations up the hour circle nearest the middle of the
     view (the meridian without an unproject), unless a caller drawing slices turns them off */
  if (o.grid) {
    const hfG = 2 * Math.atan((W / 2) / kx) * R2D, rs = hfG > 80 ? 30 : 15, dsG = hfG > 80 ? 20 : 10, gs = [], eq = [];
    for (let d = -80; d <= 80; d += dsG) { if (!d) continue; const ring = []; for (let r = 0; r <= 360; r += 2) ring.push([r, d]); gs.push(ring); }
    for (let r = 0; r < 360; r += rs) { const ring = []; for (let d = -88; d <= 88; d += 2) ring.push([r, d]); gs.push(ring); }
    for (let r = 0; r <= 360; r += 1) eq.push([r, 0]);
    const gI = a => nv ? 'rgba(255,59,24,' + a + ')' : 'rgba(156,186,232,' + a + ')';
    strokeSets(gs, gI(0.22), dpr);
    strokeSets([eq], gI(0.62), 1.6 * dpr);
    if (o.gridLabels !== false) {
      const inside = p => p && p.x > 18 * dpr && p.x < W - 18 * dpr && p.y > 14 * dpr && p.y < H - 26 * dpr, hair = String.fromCharCode(8202);
      ctx.save(); ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      ctx.font = '500 ' + (10 * dpr) + 'px "JetBrains Mono", ui-monospace, monospace'; ctx.fillStyle = gI(0.8);
      for (let r = 0; r < 360; r += rs) { const p = proj(r, 0); if (inside(p)) ctx.fillText(Math.round(r / 15) + 'h', p.x, p.y - 9 * dpr); }
      let raC = ((lst % 360) + 360) % 360;
      if (pr.unproject) { const c = pr.unproject(W / 2, H / 2); if (c) { const a = c.alt * D2R, zz = c.az * D2R, la = lat * D2R;
        const hh = Math.atan2(-Math.sin(zz) * Math.cos(a), Math.cos(la) * Math.sin(a) - Math.sin(la) * Math.cos(a) * Math.cos(zz)); raC = (((lst * D2R - hh) * R2D) % 360 + 360) % 360; } }
      raC = (Math.round(raC / rs) * rs) % 360;
      for (let d = -80; d <= 80; d += dsG) { if (!d) continue; const p = proj(raC, d); if (inside(p)) ctx.fillText((d > 0 ? '+' : '\u2212') + Math.abs(d) + '\u00b0', p.x + 18 * dpr, p.y); }
      ctx.font = '500 ' + (10.5 * dpr) + 'px Barlow, sans-serif';
      const say = (t, x, y) => ctx.fillText(t.toUpperCase().split('').join(hair), x, y);
      /* the equator's name halfway between two hour labels, nearest the middle of the view */
      let best = null, bd = 1e9; for (let r = rs / 2; r < 360; r += rs) { const p = proj(r, 0); if (!inside(p)) continue; const dd = Math.hypot(p.x - W / 2, p.y - H / 2); if (dd < bd) { bd = dd; best = p; } }
      if (best) say('Celestial equator', best.x, best.y + 11 * dpr);
      [[89.9999, 'North celestial pole'], [-89.9999, 'South celestial pole']].forEach(([d, name]) => { const p = proj(0, d); if (!inside(p)) return;
        ctx.strokeStyle = gI(0.85); ctx.lineWidth = 1.4 * dpr; ctx.beginPath(); ctx.arc(p.x, p.y, 6 * dpr, 0, 6.2832); ctx.stroke();
        ctx.beginPath(); ctx.moveTo(p.x - 10 * dpr, p.y); ctx.lineTo(p.x + 10 * dpr, p.y); ctx.moveTo(p.x, p.y - 10 * dpr); ctx.lineTo(p.x, p.y + 10 * dpr); ctx.stroke();
        say(name, p.x, p.y + 20 * dpr); });
      ctx.restore();
    }
  }
  if (!SKY.stars) return;
  if (o.bounds) strokeSets(SKY.bounds, nv ? 'rgba(255,59,24,.22)' : 'rgba(240,236,228,.16)', dpr, [4 * dpr, 5 * dpr]);
  if (o.lines) strokeSets(SKY.lines, nv ? 'rgba(255,59,24,.5)' : 'rgba(214,179,104,.42)', dpr);
  if (o.stars && dark > 0) {
    ctx.save(); ctx.fillStyle = nv ? '#FF3B18' : '#EDEAE2';
    /* a caller drawing slices of a wider picture says how big stars should be, since a slice's own
       narrow view would make them a telephoto's size */
    const scale = o.scaleAbs != null ? o.scaleAbs : Math.min(2.2, Math.max(0.6, kx / (W / 2) / 1.2));
    /* how deep the view reaches: magnitude 6.2 at a wide field, a magnitude more for every halving
       of it, to 8 by about 30 degrees across. The exposure works on the stars as it does on the sky and
       the band: at gain g a star shows as one 2.5 log g magnitudes brighter would at 45 per cent on the
       slider (gain 0.925), and a long exposure reaches fainter ones, a short one loses them. Before,
       a long exposure lifted the sky round the stars and left them as they were */
    const hf = 2 * Math.atan((W / 2) / kx) * R2D, dm = 2.5 * Math.log10(Math.max(0.25, o.gain == null ? 0.925 : o.gain) / 0.925);
    const lim = Math.min(o.maxMag || 8, 6.2 + Math.max(0, 4 * Math.log10(84 / Math.max(10, hf))) + dm);
    /* a longer lens shows a star as a brighter point against the same sky, so zoomed in the faint
       stars come up rather than staying as ghosts on the Milky Way */
    const zb = Math.max(0, Math.min(1, Math.log2(84 / Math.max(10, hf)) / 2.5)) * 0.6;
    for (let i = 0; i < SKY.stars.length; i++) {
      const s = SKY.stars[i]; if (s.mag > lim || s.mag < 1.6) continue;   // the bright ones are already drawn
      const p = proj(s.ra, s.dec); if (!p || p.x < 0 || p.x > W || p.y < 0 || p.y > H) continue;
      /* the faint end held a little stronger, so a wide field on a big screen shows its fifth and sixth
         magnitude stars as stars rather than as specks that vanish */
      const m = s.mag - dm, r = Math.max(0.65 * dpr, (6.5 - m) * 0.37 * scale * dpr);
      const col = nv ? '#FF3B18' : starInk(s.bv);
      if (m < 3.6 && !o.noGlow) { ctx.globalAlpha = dark; glowAt(ctx, p.x, p.y, r, col, Math.min(1, (3.6 - m) / 2)); }
      ctx.globalAlpha = dark * Math.min(0.95, Math.max(0.26, Math.min(0.9, (7 - m) / 4.6)) + zb * Math.max(0, (lim + 0.5 - s.mag) / 3));
      ctx.fillStyle = col;
      ctx.beginPath(); ctx.arc(p.x, p.y, r, 0, 6.2832); ctx.fill();
    }
    if (lim > 6.25 && !o.noDeep) {
      if (!SKY.deep) loadDeepStars();
      else if (pr.unproject) {
        const c = pr.unproject(W / 2, H / 2);
        if (c) {
          const a = c.alt * D2R, zz = c.az * D2R, la = lat * D2R;
          const dec = Math.asin(Math.sin(a) * Math.sin(la) + Math.cos(a) * Math.cos(la) * Math.cos(zz));
          const hh = Math.atan2(-Math.sin(zz) * Math.cos(a), Math.cos(la) * Math.sin(a) - Math.sin(la) * Math.cos(a) * Math.cos(zz));
          const r0 = lst * D2R - hh, cx = Math.cos(dec) * Math.cos(r0), cy = Math.cos(dec) * Math.sin(r0), cz = Math.sin(dec);
          const cosR = Math.cos(Math.min(Math.PI / 2, Math.atan(Math.hypot(W, H) / 2 / kx) + 1.5 * D2R));
          for (const s of SKY.deep) {
            if (s.mag > lim || s.x * cx + s.y * cy + s.z * cz < cosR) continue;
            const p = proj(s.ra, s.dec); if (!p || p.x < 0 || p.x > W || p.y < 0 || p.y > H) continue;
            ctx.globalAlpha = dark * Math.min(0.85, 0.24 + zb * 1.1 * Math.max(0, (lim + 0.3 - s.mag) / 2)) * Math.min(1, (lim - s.mag) / 0.6 + 0.25);
            ctx.fillStyle = nv ? '#FF3B18' : starInk(s.bv);
            ctx.beginPath(); ctx.arc(p.x, p.y, Math.max(0.6 * dpr, (8.6 - s.mag + dm) * 0.3 * scale * dpr), 0, 6.2832); ctx.fill();
          }
        }
      }
    }
    ctx.restore();
  }
  if (o.names) {
    ctx.save();
    ctx.font = '500 ' + (11 * dpr) + 'px Barlow, sans-serif'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    ctx.fillStyle = nv ? 'rgba(255,59,24,.6)' : 'rgba(173,167,155,.75)';
    SKY.names.forEach(n => {
      const p = proj(n.ra, n.dec); if (!p || p.x < 20 || p.x > W - 20 || p.y < 10 || p.y > H - 30) return;
      ctx.fillText(n.name.toUpperCase().split('').join(String.fromCharCode(8202)), p.x, p.y);
    });
    ctx.restore();
  }
}

/* The Moon and Sun drawn a little larger than life on a wide view, where at their true half a degree
   they would be a few pixels, easing back to true size by a 135mm-equivalent field. The equivalent
   focal length is taken on the screen's diagonal, as a lens's is on the sensor's. */
function focalT(pr, W, H){
  const kx = pr && pr.kx; if (!kx) return 0;
  const f = 21.63 * kx / (Math.hypot(W, H) / 2);
  return Math.max(0, Math.min(1, Math.log(135 / f) / Math.log(135 / 14)));
}
function discScale(pr, W, H){ return 1 + 1.2 * Math.pow(focalT(pr, W, H), 1.3); }

/* ---------------- names: planets, the bright stars, key objects, constellations ----------------
   Worked out in alt-az for one moment, then drawn through whatever projection the caller has, so the
   lens view and the wide strip label the same way. */
const KEY_OBJECTS = [
  [10.68, 41.27, 'Andromeda Galaxy'], [23.46, 30.66, 'Triangulum Galaxy'], [56.75, 24.12, 'Pleiades'], [66.75, 15.87, 'Hyades'],
  [83.82, -5.39, 'Orion Nebula'], [34.75, 57.13, 'Double Cluster'], [38.2, 61.45, 'Heart Nebula'], [60.2, 36.4, 'California Nebula'],
  [98.0, 4.95, 'Rosette Nebula'], [130.1, 19.67, 'Beehive Cluster'], [161.27, -59.87, 'Carina Nebula'], [192.5, -62.5, 'Coalsack'],
  [201.7, -47.48, 'Omega Centauri'], [246.8, -24.5, 'Rho Ophiuchi'], [250.42, 36.46, 'Hercules Cluster'], [266.4, -28.94, 'Galactic Centre'],
  [270.9, -24.38, 'Lagoon Nebula'], [274.7, -13.8, 'Eagle Nebula'], [312.75, 30.7, 'Veil Nebula'], [314.7, 44.5, 'North America Nebula'],
  [324.7, 57.5, 'IC 1396'], [80.9, -69.75, 'Large Magellanic Cloud'], [13.2, -72.8, 'Small Magellanic Cloud'], [6.02, -72.08, '47 Tucanae']
];
function skyLabels(when, lat, lon, o, sky){
  const E = window.NoctoEngine, P = window.NoctoPlan; if (!E || !P) return [];
  const jd = E.jdFrom(when), lst = E.lstOf(jd, lon), out = [], hz = (r, d) => E.eq2horiz(r, d, lat, lst), hzJ = (r, d) => { const q = toDate(r, d, jd); return E.eq2horiz(q.ra, q.dec, lat, lst); };
  if (o.names) {
    let b = null; try { b = E.skyBodies ? E.skyBodies(jd) : null; } catch (e) {}
    (b || []).forEach(q => { if (q.isMoon || !q.name || q.mag == null) return; const h = hzJ(q.ra, q.dec); out.push({ kind: 'planet', name: q.name, alt: h.alt, az: h.az, mag: q.mag, pri: 0 }); });
    ((sky || P.skyAt(when, lat, lon, { precess: true })).stars || []).forEach(q => { if (q.name) out.push({ kind: 'star', name: q.name, alt: q.alt, az: q.az, mag: q.mag, pri: 2 + q.mag }); });
  }
  if (o.objects) KEY_OBJECTS.forEach(q => { const h = hzJ(q[0], q[1]); out.push({ kind: 'object', name: q[2], alt: h.alt, az: h.az, pri: 1 }); });
  if (o.cons && SKY.names) SKY.names.forEach(q => { const h = hz(q.ra, q.dec); out.push({ kind: 'con', name: q.name, alt: h.alt, az: h.az, pri: 6 }); });
  return out;
}
function drawLabels(ctx, list, proj, W, H, o){
  o = o || {};
  const dpr = o.dpr || 1, nv = !!o.nv, lim = o.starLim == null ? 1.6 : o.starLim, placed = [], hair = String.fromCharCode(8202);
  const ink = nv ? { planet: 'rgba(255,59,24,.95)', star: 'rgba(255,59,24,.7)', object: 'rgba(255,59,24,.8)', con: 'rgba(255,59,24,.55)' }
    : { planet: '#E8C98A', star: 'rgba(237,234,226,.78)', object: 'rgba(214,179,104,.9)', con: 'rgba(173,167,155,.8)' };
  const font = { planet: '600 ' + (12.5 * dpr) + 'px Barlow, sans-serif', star: '500 ' + (12 * dpr) + 'px Barlow, sans-serif',
    object: '600 ' + (10.5 * dpr) + 'px Barlow, sans-serif', con: '500 ' + (11 * dpr) + 'px Barlow, sans-serif' };
  const items = [];
  list.forEach(l => { if (l.alt < (o.minAlt != null ? o.minAlt : 0.5) || (l.kind === 'star' && l.mag > lim)) return; const p = proj(l.alt, l.az); if (p && p.x > -60 && p.x < W + 60 && p.y > -20 && p.y < H + 20) items.push({ l, p }); });
  items.sort((a, b) => a.l.pri - b.l.pri);
  ctx.save(); ctx.textBaseline = 'middle'; ctx.textAlign = 'left';
  items.forEach(({ l, p }) => {
    const caps = l.kind === 'object' || l.kind === 'con', text = caps ? l.name.toUpperCase().split('').join(hair) : l.name;
    ctx.font = font[l.kind];
    const w = ctx.measureText(text).width, h = 14 * dpr, x = l.kind === 'con' ? p.x - w / 2 : p.x + 8 * dpr, y = p.y;
    const box = [x - 3 * dpr, y - h / 2, x + w + 3 * dpr, y + h / 2];
    if (box[0] < 4 * dpr || box[2] > W - 4 * dpr || box[1] < 2 || box[3] > H - 2) return;
    if (placed.some(b => b[0] < box[2] && box[0] < b[2] && b[1] < box[3] && box[1] < b[3])) return;
    placed.push(box);
    ctx.shadowColor = 'rgba(0,0,0,.85)'; ctx.shadowBlur = 3 * dpr;
    if (l.kind === 'object') { ctx.strokeStyle = ink.object; ctx.lineWidth = 1.2 * dpr; ctx.beginPath(); ctx.arc(p.x, p.y, 3.5 * dpr, 0, 6.2832); ctx.stroke(); }
    ctx.fillStyle = ink[l.kind]; ctx.fillText(text, x, y);
  });
  ctx.restore();
}

/* Sky only: no ground drawn, so the sky carries on below the horizon (drawSky with below: true) and
   this lays a see-through wash over that part, with the horizon as a line, so what is about to rise
   is there to read but plainly not up yet. The views it serves have no roll, so the horizon is a
   level line across the frame. o.line false leaves the line out (the panorama slices). */
function belowWash(ctx, W, H, pr, view, o){
  o = o || {};
  const nv = !!o.nv, dpr = o.dpr || 1, p = pr(0, view.az);
  const y = p ? Math.max(0, Math.min(H, p.y)) : (view.alt > 0 ? H : 0);
  if (y < H) { ctx.save(); ctx.fillStyle = nv ? 'rgba(9,2,1,.42)' : 'rgba(5,6,10,.45)'; ctx.fillRect(0, y, W, H - y); ctx.restore(); }
  if (o.line !== false && p && p.y >= 0 && p.y <= H) {
    ctx.save(); ctx.strokeStyle = nv ? 'rgba(255,59,24,.6)' : 'rgba(240,236,228,.5)'; ctx.lineWidth = 1.5 * dpr;
    ctx.beginPath(); ctx.moveTo(0, p.y); ctx.lineTo(W, p.y); ctx.stroke(); ctx.restore();
  }
}
function drawSky(ctx, W, H, view, when, lat, lon, opts){
  const E = window.NoctoEngine, P = window.NoctoPlan;
  const o = opts || {};
  const pr = projector(view.alt, view.az, view.hfov, view.vfov, W, H);
  const jd = E.jdFrom(when), lst = E.lstOf(jd, lon);
  const sky = P.skyAt(when, lat, lon, { precess: true });
  /* the Moon where it really stands from here: topocentric and refracted (NoctoMoon), up to a degree
     from the geocentric place, which matters most exactly when it matters, at moonrise */
  const NM = window.NoctoMoon; let ap = null;
  if (NM) { try { ap = NM.apparent(when, lat, lon, o.elevM || 0); } catch (e) { ap = null; } if (ap) { sky.moon.alt = ap.alt; sky.moon.az = ap.az; } }
  const gain = o.gain == null ? 1 : o.gain;
  const nv = !!o.nv;
  /* An eclipse under way is drawn wherever the sky is: the Moon across the Sun, or the Earth's
     shadow across the Moon. A deep solar eclipse darkens the sky as if the Sun had set, and at
     totality there is sunset all the way round the horizon. */
  const X = o.eclipse === false ? null : window.NoctoEclipse && window.NoctoEclipse.data() ? window.NoctoEclipse : null;
  const ecl = X ? X.find(when.getTime()) : null;
  let es = null, el = null;
  if (ecl && ecl.kind === 'solar') { es = X.solarAt(ecl, lat, lon, when.getTime()); if (!(es.obsc > 0)) es = null; }
  if (ecl && ecl.kind === 'lunar') { el = X.lunarAt(ecl, when.getTime()); if (!(el.pmag > 0)) el = null; }
  const sunAlt = es && sky.sun.alt > -1 ? sky.sun.alt - (sky.sun.alt + 9) * Math.pow(es.dark, 1.2) : sky.sun.alt;
  /* o.lite (from 3.4): the sky for over a phone's camera in Live. Nothing is painted that the camera
     already shows: no sky colour, no Milky Way photograph, no glows, no Moon maps. Stars to about
     magnitude 4.6, the planets, the Sun and Moon, lines and names, on a clear canvas. A few hundred
     canvas calls a frame where the full sky makes thousands, so it can be drawn on every screen frame. */
  const lite = !!o.lite, lk = lite ? (o.dpr || 1) : 1;
  if (lite) {
    ctx.clearRect(0, 0, W, H);
    /* the light VR has no camera behind it, so the sky's colour goes on a small canvas of its own (o.bg), which
       the page stretches under the Milky Way and the stars: 32 points across is enough for a smooth gradient */
    if (o.bg) { const bw = 32, bh = Math.max(8, Math.round(bw * H / W)); if (o.bg.width !== bw || o.bg.height !== bh) { o.bg.width = bw; o.bg.height = bh; }
      skyBackground(o.bg.getContext('2d'), bw, bh, view.alt, view.az, view.hfov, view.vfov, sky.sun.az, sunAlt, gain, { nv, gw: bw }); }
  }
  else skyBackground(ctx, W, H, view.alt, view.az, view.hfov, view.vfov, sky.sun.az, sunAlt, gain, { nv });
  if (es && es.dark > 0.8 && sky.sun.alt > -1) {
    const a = (es.dark - 0.8) / 0.2 * 0.55, p0 = pr(0, view.az), p1 = pr(14, view.az);
    if (p0 && p1) { const g = ctx.createLinearGradient(0, p0.y, 0, p1.y);
      g.addColorStop(0, nv ? 'rgba(255,59,24,' + a + ')' : 'rgba(232,140,72,' + a + ')'); g.addColorStop(1, 'rgba(232,140,72,0)');
      ctx.fillStyle = g; ctx.fillRect(0, Math.min(p0.y, p1.y), W, Math.abs(p0.y - p1.y) + 2); }
  }
  const dark = Math.max(0, Math.min(1, (-sunAlt - 6) / 8));   // stars from -6, all in by -14
  if (dark > 0) {
    /* the band */
    const band = bandLifted;
    const bandGain = Math.max(0, Math.min(1, gain * 0.95)) * dark;
    if (band && bandGain > 0.02 && !lite) {
      const nx = o.coarse ? 36 : 72, ny = o.coarse ? 18 : 36;
      const SW = band.width, SH = band.height;
      const grid = new Array((nx + 1) * (ny + 1));
      for (let j = 0; j <= ny; j++) {
        const b = (j / ny) * 180 - 90;
        for (let i = 0; i <= nx; i++) {
          let l = (0.5 - i / nx) * 360; l = ((l % 360) + 360) % 360;
          const g0 = galToEq(l, b), g = toDate(g0.ra, g0.dec, jd), c = E.eq2horiz(g.ra, g.dec, lat, lst);
          const p = c.alt < (o.below ? -91 : -10) ? null : pr(c.alt, c.az);
          grid[j * (nx + 1) + i] = p ? [p.x, p.y] : null;
        }
      }
      ctx.save();
      ctx.globalCompositeOperation = 'lighter';
      ctx.globalAlpha = bandGain;
      if (nv) ctx.filter = 'none';
      /* Night vision tints the band once into a smaller copy, rather than running the colour filter
         on every one of the thousands of small draws below. */
      const img = nv ? nvBand(band) : band, k = img.width / SW;
      const cw = SW * k / nx, ch = SH * k / ny, m = 60;
      const onScreen = p => p[0] > -m && p[0] < W + m && p[1] > -m && p[1] < H + m;
      for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
        const p00 = grid[j * (nx + 1) + i], p10 = grid[j * (nx + 1) + i + 1];
        const p01 = grid[(j + 1) * (nx + 1) + i], p11 = grid[(j + 1) * (nx + 1) + i + 1];
        if (!p00 || !p10 || !p01 || !p11) continue;
        if (!(onScreen(p00) || onScreen(p10) || onScreen(p01) || onScreen(p11))) continue;
        const span = Math.max(Math.hypot(p10[0] - p00[0], p10[1] - p00[1]), Math.hypot(p01[0] - p00[0], p01[1] - p00[1]));
        if (span > Math.max(W, H) * 1.5) continue;   // a cell wrapped through the pole
        const s00 = [i * cw, j * ch], s10 = [(i + 1) * cw, j * ch], s01 = [i * cw, (j + 1) * ch], s11 = [(i + 1) * cw, (j + 1) * ch];
        drawTri(ctx, img, s00, s10, s01, p00, p10, p01);
        drawTri(ctx, img, s10, s11, s01, p10, p11, p01);
      }
      ctx.restore();
    }
    /* stars */
    const ink = nv ? '#FF3B18' : '#EDEAE2';
    sky.stars.forEach(s => {
      if (s.alt < (o.below ? -91 : -1)) return;
      const p = pr(s.alt, s.az); if (!p || p.x < -8 || p.x > W + 8 || p.y < -8 || p.y > H + 8) return;
      const scale = o.starScale != null ? o.starScale : Math.min(2.2, Math.max(0.6, pr.kx / (W / 2) / 1.2));   // tighter lens, bigger stars
      const r = Math.max(1, (3.4 - s.mag) * 1.05 * scale * Math.max(0.6, gain)) * lk;
      ctx.globalAlpha = dark * Math.max(0.3, Math.min(1, 1.1 - s.mag / 3));
      const col = nv ? ink : brightInk(s), ga = ctx.globalAlpha;
      if (!lite) { ctx.globalAlpha = dark; glowAt(ctx, p.x, p.y, r, col, 1); ctx.globalAlpha = ga; }
      ctx.fillStyle = col; ctx.beginPath(); ctx.arc(p.x, p.y, r, 0, 6.2832); ctx.fill();
    });
    ctx.globalAlpha = 1;
  }
  /* the catalogue layers sit over the band and under the sun and moon */
  if (o.map && (o.map.stars || o.map.lines || o.map.bounds || o.map.names || o.map.grid))
    drawStarMap(ctx, pr, lat, lst, W, H, Object.assign({ dark, gain, nv, dpr: o.dpr, below: !!o.below }, lite ? { noDeep: true, noGlow: true, maxMag: 4.6 } : null, o.map));
  /* the planets, as the bright points they are; Venus and Jupiter show from late twilight */
  if (E.skyBodies && sunAlt < -3) {
    let bodies = null; try { bodies = E.skyBodies(jd); } catch (e) {}
    const scale = o.starScale != null ? o.starScale : Math.min(2.2, Math.max(0.6, pr.kx / (W / 2) / 1.2));
    (bodies || []).forEach(b => {
      if (b.isMoon || b.mag == null) return;
      const a = Math.max(dark, b.mag < 0 ? Math.min(1, (-sunAlt - 3) / 4) : 0); if (a <= 0.02) return;
      const bq = toDate(b.ra, b.dec, jd), h = E.eq2horiz(bq.ra, bq.dec, lat, lst); if (h.alt < (o.below ? -91 : -1)) return;
      const p = pr(h.alt, h.az); if (!p || p.x < -10 || p.x > W + 10 || p.y < -10 || p.y > H + 10) return;
      const r = Math.max(1.2, (3.4 - Math.max(-2.4, b.mag)) * 0.9 * scale * Math.max(0.6, gain)) * lk;
      ctx.globalAlpha = a; ctx.fillStyle = nv ? '#FF3B18' : b.name === 'Mars' ? '#F2C4A0' : b.name === 'Saturn' ? '#EFE2C2' : '#F6F1E6';
      ctx.beginPath(); ctx.arc(p.x, p.y, r, 0, 6.2832); ctx.fill();
    });
    ctx.globalAlpha = 1;
  }
  const big = o.discScale != null ? o.discScale : discScale(pr, W, H);
  /* the moon: the real face (NoctoMoon: lit at the true phase, turned by libration, its true size, squashed
     by refraction low down) once its maps are in; until then the photograph with a drawn terminator */
  if (sky.moon.alt > (o.below ? -91 : -1)) {
    const p = pr(sky.moon.alt, sky.moon.az);
    if (p) {
      const r = Math.max(2.5, pr.kx * Math.tan((ap ? ap.sd : 0.26) * D2R) * big);
      const frac = sky.moon.frac;
      const mc = skyColour(sky.moon.alt, sky.moon.az - sky.sun.az, sunAlt, gain);
      /* the face's maps are fetched the first time the Moon is big enough to show one */
      const face = !!ap && r >= 5 && !lite;
      if (face && !NM.ready()) NM.load();
      const F = face && NM.ready() ? NM.frame(ap, (a, z) => pr(a, z), big) : null;
      /* the air's colour on the Moon low down, for its glow and the stand-in disc as well as the face */
      const tn = NM && NM.tint ? NM.tint(sky.moon.alt) : [1, 1, 1];
      const enc = (v, c) => Math.round(255 * Math.pow(Math.pow(c / 255, 2.2) * v, 1 / 2.2));
      const glow = nv ? '255,59,24' : [enc(tn[0], 221), enc(tn[1], 224), enc(tn[2], 232)].join(','), glowA = nv ? ',.5)' : ',.55)';
      const blur = r * 1.5 * Math.max(0.5, gain) * (el ? X.moonLit(el) : 1) * Math.max(0.15, frac);
      let real = false;
      if (F) {
        /* the glow, from an ellipse a little inside the Moon's refracted outline so no rim shows past a dark limb */
        ctx.save(); ctx.fillStyle = 'rgb(' + glow + ')';
        ctx.shadowColor = 'rgba(' + glow + glowA; ctx.shadowBlur = blur;
        ctx.beginPath(); ctx.ellipse(F.gx, F.gy, 0.88 * F.ga, 0.88 * F.gb, F.grot, 0, 6.2832); ctx.fill(); ctx.restore();
        real = NM.draw(ctx, ap, F, { nv, sky: mc });
      }
      if (!real) {
      ctx.save();
      ctx.fillStyle = 'rgb(' + glow + ')';
      ctx.shadowColor = 'rgba(' + glow + glowA; ctx.shadowBlur = blur;
      ctx.beginPath(); ctx.arc(p.x, p.y, r, 0, 6.2832); ctx.fill();
      ctx.shadowBlur = 0;
      const XF = window.NoctoEclipse;
      if (XF && XF.drawFace) XF.drawFace(ctx, 'moon', p.x, p.y, r * 1.005, XF.parallactic(sky.moon.alt, sky.moon.az, lat), nv ? '#FF3B18' : null);
      ctx.beginPath(); ctx.arc(p.x, p.y, r * 1.01, 0, 6.2832); ctx.clip();
      /* the dark side takes the sky's own colour there, so a crescent in a blue sky is a crescent and
         not a black disc, with the photograph just showing through as earthshine does */
      const shade = nv ? 'rgba(' + Math.round(mc[0] * 0.9) + ',0,0,.95)' : 'rgba(' + Math.round(mc[0]) + ',' + Math.round(mc[1]) + ',' + Math.round(mc[2]) + ',.95)';
      /* the terminator is an ellipse of semi-axis |k|r; the lit limb faces the sun */
      const dx = Math.sign(((sky.sun.az - sky.moon.az + 540) % 360) - 180) || 1;
      const k = Math.abs(2 * frac - 1) * r + 0.001;
      const rx = dx > 0 ? p.x - r : p.x;   // the half of the disc away from the sun
      ctx.globalCompositeOperation = 'source-atop';
      ctx.fillStyle = shade;
      ctx.beginPath(); ctx.rect(rx, p.y - r - 1, r + 1, 2 * r + 2); ctx.clip();
      ctx.beginPath(); ctx.rect(rx, p.y - r - 1, r + 1, 2 * r + 2);
      ctx.ellipse(p.x, p.y, k, r, 0, 0, 6.2832);
      ctx.fill(frac < 0.5 ? 'nonzero' : 'evenodd');
      if (frac < 0.5) {
        /* a crescent: the dark side is the whole anti-sun half plus the ellipse on the sun side */
        ctx.restore(); ctx.save(); ctx.beginPath(); ctx.arc(p.x, p.y, r * 1.01, 0, 6.2832); ctx.clip(); ctx.globalCompositeOperation = 'source-atop';
        ctx.fillStyle = shade;
        ctx.beginPath(); ctx.ellipse(p.x, p.y, k, r, 0, 0, 6.2832); ctx.fill();
      }
      ctx.restore();
      if (!nv && tn[2] < 0.97) {
        ctx.save(); ctx.beginPath(); ctx.arc(p.x, p.y, r * 1.01, 0, 6.2832); ctx.clip();
        ctx.globalCompositeOperation = 'multiply'; ctx.fillStyle = 'rgb(' + tn.map(v => Math.round(255 * Math.pow(v, 1 / 2.2))).join(',') + ')'; ctx.fill(); ctx.restore();
      }
      }
      if (el) X.drawMoonShadow(ctx, p.x, p.y, r, el, X.parallactic(sky.moon.alt, sky.moon.az, lat), o.danjon != null ? o.danjon : X.settings().danjon);
    }
  }
  /* the sun */
  if (sky.sun.alt > (o.below ? -91 : -1)) {
    const p = pr(sky.sun.alt, sky.sun.az);
    if (p) {
      const r = Math.max(3, pr.kx * Math.tan(0.27 * D2R) * big);
      if (es) X.drawSun(ctx, p.x, p.y, r, es, X.parallactic(sky.sun.alt, sky.sun.az, lat));
      else { ctx.save(); ctx.fillStyle = '#FFF4DC'; ctx.shadowColor = 'rgba(255,240,200,.9)'; ctx.shadowBlur = r * 6;
        ctx.beginPath(); ctx.arc(p.x, p.y, r, 0, 6.2832); ctx.fill(); ctx.restore();
        const XF = window.NoctoEclipse; if (XF && XF.drawFace) XF.drawFace(ctx, 'sun', p.x, p.y, r * 1.005, XF.parallactic(sky.sun.alt, sky.sun.az, lat)); }
    }
  }
  if (o.labels && (o.labels.names || o.labels.objects || o.labels.cons))
    drawLabels(ctx, skyLabels(when, lat, lon, o.labels, sky), pr, W, H, { dpr: o.dpr, nv, starLim: 1.2 + 1.3 * (1 - focalT(pr, W, H)), minAlt: o.below ? -91 : 0.5 });
  if (el) sky.moon.frac *= X.moonLit(el);
  if (es) sky.sun.eclipse = es;
  return { pr, sky, dark, eclipse: ecl, es, el, sunEff: sunAlt };
}

/* ---------------- the sky's own colour, as a background ----------------
   For a gnomonic view about (aimAlt, aimAz) with fields across and down: a small grid of directions
   coloured for the sun where it is, scaled up smooth. Drawn with alpha so it can sit over a camera. */
function skyBackground(ctx, W, H, aimAlt, aimAz, across, down, sunAz, sunAlt, gain, opts){
  const o = opts || {};
  const pr = projector(aimAlt, aimAz, across, down, W, H);
  const gw = o.gw || 64, gh = Math.max(8, Math.round(gw * H / W));
  if (!skyBackground._bg) skyBackground._bg = document.createElement('canvas');
  const bg = skyBackground._bg; if (bg.width !== gw || bg.height !== gh) { bg.width = gw; bg.height = gh; }
  const bctx = bg.getContext('2d');
  const id = bctx.createImageData(gw, gh);
  for (let j = 0; j < gh; j++) for (let i = 0; i < gw; i++) {
    const d = pr.unproject((i + 0.5) / gw * W, (j + 0.5) / gh * H);
    const c = skyColour(d.alt, d.az - sunAz, sunAlt, gain);
    const k = (j * gw + i) * 4;
    if (o.nv) { id.data[k] = Math.round(c[0] * 0.9); id.data[k + 1] = 0; id.data[k + 2] = 0; }
    else { id.data[k] = c[0]; id.data[k + 1] = c[1]; id.data[k + 2] = c[2]; }
    id.data[k + 3] = 255;
  }
  bctx.putImageData(id, 0, 0);
  ctx.save(); ctx.imageSmoothingEnabled = true; ctx.imageSmoothingQuality = 'high';
  if (o.alpha != null) ctx.globalAlpha = o.alpha;
  ctx.drawImage(bg, 0, 0, W, H); ctx.restore();
}

/* ---------------- the night as a strip ----------------
   Noon to noon in minutes. The moments worth planning around: sunset and sunrise, full dark and
   the first light, moonrise and moonset, and the core clearing or dropping behind the skyline. */
function nightEvents(baseMs, lat, lon, hzFn){
  const P = window.NoctoPlan; if (!P) return [];
  const out = []; let prev = null;
  const hz = az => hzFn ? (hzFn(az) || 0) : 0;
  for (let m = 0; m <= 1440; m += 4) {
    const s = P.skyAt(new Date(baseMs + m * 60000), lat, lon);
    const core = s.elements.find(e => e.id === 'core');
    const cur = { m, sun: s.sun.alt, moon: s.moon.alt, core: core ? core.alt - hz(core.az) : -99, moonFrac: s.moon.frac };
    if (prev) {
      const x = (a, b, lvl) => (a - lvl) * (b - lvl) < 0 ? prev.m + (m - prev.m) * (lvl - a) / (b - a) : null;
      let c;
      if ((c = x(prev.sun, cur.sun, -0.833)) != null) out.push({ m: c, label: cur.sun < prev.sun ? 'Sunset' : 'Sunrise', kind: 'sun' });
      if ((c = x(prev.sun, cur.sun, -18)) != null) out.push({ m: c, label: cur.sun < prev.sun ? 'Fully dark' : 'Dawn begins', kind: 'dark' });
      if ((c = x(prev.moon, cur.moon, 0.125)) != null && cur.moonFrac > 0.03) out.push({ m: c, label: cur.moon > prev.moon ? 'Moonrise' : 'Moonset', kind: 'moon' });
      if ((c = x(prev.core, cur.core, 0)) != null && cur.sun < -6) out.push({ m: c, label: cur.core > prev.core ? 'Core clears ground' : 'Core sets', kind: 'core' });
    }
    prev = cur;
  }
  return out.sort((a, b) => a.m - b.m);
}
const STRIP_PPM = 1.1;   // css pixels per minute
/* The strip's background is the sky's brightness through the day, which costs a sky sample per
   few minutes. Built once per day and place into an off-screen canvas and blitted from there, so
   the per-frame cost is a copy, and the AR loop can afford to repaint it while the clock runs. */
/* a few days at once, for the endless strip in Sky AR: the one either side of the day in view */
const stripCache = new Map();
function stripBackground(baseMs, lat, lon, dpr){
  const P = window.NoctoPlan; if (!P) return null;
  const key = [baseMs, lat.toFixed(3), lon.toFixed(3), dpr.toFixed(2)].join('|');
  if (stripCache.has(key)) return stripCache.get(key);
  const ppm = STRIP_PPM * dpr, step = 12;
  const cv = document.createElement('canvas');
  cv.width = Math.ceil(1440 * ppm) + 2; cv.height = 8;
  const cx = cv.getContext('2d');
  for (let m = 0; m <= 1440; m += step) {
    const s = P.skyAt(new Date(baseMs + m * 60000), lat, lon);
    const c = skyColour(20, 180, s.sun.alt, 1);
    cx.fillStyle = 'rgb(' + c.map(v => Math.round(v * 0.45)).join(',') + ')';
    cx.fillRect(m * ppm, 0, step * ppm + 1, 8);
  }
  stripCache.set(key, cv);
  if (stripCache.size > 6) stripCache.delete(stripCache.keys().next().value);
  return cv;
}
/* Paint the strip. o: { minutes, baseMs, lat, lon, events, nv, accent, ink, liveMinutes,
   infinite, eventsFor(k) }. With infinite set, minutes may run past either end of the day and
   the neighbouring days are drawn in, each with its own sky colour and its own marks. */
function paintStrip(cv, o){
  if (!cv) return;
  const host = cv.parentElement || cv;
  const box = host.getBoundingClientRect(); if (!box.width) return;
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  const W = Math.round(box.width * dpr), H = Math.round(box.height * dpr);
  if (cv.width !== W || cv.height !== H) { cv.width = W; cv.height = H; }
  const ctx = cv.getContext('2d');
  const ppm = STRIP_PPM * dpr;
  const nv = !!o.nv;
  const accent = nv ? '#FF3B18' : (o.accent || '#D6B368');
  const inkA = a => nv ? 'rgba(255,59,24,' + a + ')' : 'rgba(240,236,228,' + a + ')';
  const xOf = m => W / 2 + (m - o.minutes) * ppm;
  ctx.clearRect(0, 0, W, H);
  ctx.fillStyle = nv ? '#0B0301' : 'rgb(6,6,7)'; ctx.fillRect(0, 0, W, H);
  const mLo = o.minutes - W / 2 / ppm, mHi = o.minutes + W / 2 / ppm;
  const k0 = o.infinite ? Math.floor(mLo / 1440) : 0, k1 = o.infinite ? Math.floor(mHi / 1440) : 0;
  for (let k = k0; k <= k1; k++) {
    const bg = stripBackground(o.baseMs + k * 86400000, o.lat, o.lon, dpr);
    if (!bg) continue;
    if (nv) { ctx.save(); ctx.filter = 'grayscale(1) sepia(1) saturate(6) hue-rotate(-32deg) brightness(.7)'; }
    ctx.drawImage(bg, 0, 0, bg.width, 8, xOf(k * 1440), 0, bg.width, H);
    if (nv) ctx.restore();
  }
  /* now: under the labels */
  ctx.fillStyle = accent; ctx.fillRect(W / 2 - dpr, 0, 2 * dpr, H);
  /* the real clock, when the strip is showing some other moment */
  if (o.liveMinutes != null && Math.abs(o.liveMinutes - o.minutes) > 1) {
    const lx = xOf(o.liveMinutes);
    if (lx > 0 && lx < W) { ctx.fillStyle = inkA(0.5); ctx.fillRect(lx - 0.5 * dpr, 0, dpr, H); }
  }
  ctx.font = (11 * dpr) + 'px "JetBrains Mono", ui-monospace, monospace'; ctx.textAlign = 'center'; ctx.textBaseline = 'top';
  const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  const mA = o.infinite ? Math.floor(mLo / 30) * 30 - 30 : 0, mB = o.infinite ? mHi + 30 : 1440;
  for (let m = mA; m <= mB; m += 30) {
    const x = xOf(m); if (x < -20 || x > W + 20) continue;
    const hour = ((m % 60) + 60) % 60 === 0;
    const hh = (((12 + m / 60) % 24) + 24) % 24;
    ctx.fillStyle = inkA(hour ? 0.55 : 0.22);
    ctx.fillRect(x - 0.5 * dpr, 0, dpr, (hour ? 10 : 5) * dpr);
    /* midnight carries the new day's name, so a long scroll always says where it has got to */
    if (o.infinite && hour && hh === 0) { ctx.fillStyle = inkA(0.4); ctx.fillRect(x - 0.5 * dpr, 0, dpr, H); }
    if (hour) {
      const label = o.infinite && hh === 0
        ? (() => { const d = new Date(o.baseMs + m * 60000); return DAYS[d.getDay()] + ' ' + d.getDate(); })()
        : String(hh).padStart(2, '0') + ':00';
      if (Math.abs(x - W / 2) < 20 * dpr) { ctx.fillStyle = nv ? 'rgba(11,3,1,.85)' : 'rgba(6,6,7,.85)'; ctx.fillRect(x - 17 * dpr, 12 * dpr, 34 * dpr, 13 * dpr); ctx.fillStyle = inkA(0.55); }
      ctx.fillText(label, x, 13 * dpr);
    }
  }
  ctx.textBaseline = 'bottom'; ctx.font = '500 ' + (10.5 * dpr) + 'px Barlow, sans-serif';
  const placed = [], evs = [];
  for (let k = k0; k <= k1; k++) {
    const list = o.eventsFor ? o.eventsFor(k) : (k === 0 ? o.events : null);
    (list || []).forEach(ev => evs.push(k ? Object.assign({}, ev, { m: ev.m + k * 1440 }) : ev));
  }
  evs.forEach(ev => {
    const x = xOf(ev.m); if (x < -40 || x > W + 40) return;
    ctx.fillStyle = nv ? '#FF3B18' : ev.kind === 'moon' ? '#C9CBD2' : ev.kind === 'core' ? accent : 'rgba(240,236,228,.7)';
    ctx.beginPath(); ctx.arc(x, H - 9 * dpr, 3 * dpr, 0, 6.2832); ctx.fill();
    const text = ev.label.toUpperCase(), w = ctx.measureText(text).width + 6 * dpr;
    if (placed.some(p => Math.abs(p.x - x) < (w + p.w) / 2)) return;
    placed.push({ x, w });
    ctx.fillText(text, Math.max(w / 2, Math.min(W - w / 2, x)), H - 15 * dpr);
  });
}
/* Pointer handling for a strip, attached imperatively so the frame view and Sky AR share it.
   h: { get() -> minutes, set(minutes, live), commit(minutes), events() -> list }. Drag anywhere,
   flick to coast, tap a mark to jump. Returns a detach function. */
function stripGestures(el, h){
  let s = null, coast = 0;
  const clampM = h.infinite ? (m => m) : (m => Math.max(0, Math.min(1439, m)));
  const down = e => {
    /* a control sitting on the strip (Now) keeps its own taps */
    if (e.target && e.target.closest && e.target.closest('[data-strip-skip]')) return;
    el.setPointerCapture(e.pointerId);
    if (coast) { clearTimeout(coast); coast = 0; }
    s = { x: e.clientX, m: h.get(), moved: false, vx: 0, lastX: e.clientX, lastT: performance.now() };
  };
  const move = e => {
    if (!s) return;
    const dx = e.clientX - s.x;
    if (Math.abs(dx) > 3) s.moved = true;
    const now = performance.now();
    if (now - s.lastT > 8) { s.vx = 0.7 * s.vx + 0.3 * (e.clientX - s.lastX) / Math.max(1, now - s.lastT); s.lastX = e.clientX; s.lastT = now; }
    h.set(clampM(s.m - dx / STRIP_PPM), true);
  };
  const up = e => {
    if (!s) return;
    const st = s; s = null;
    if (!st.moved) {
      const box = el.getBoundingClientRect(), px = e.clientX - box.left, W = box.width, cur = h.get();
      let best = null;
      (h.events ? h.events() : []).forEach(ev => { const x = W / 2 + (ev.m - cur) * STRIP_PPM; const d = Math.abs(x - px); if (d < 16 && (!best || d < best.d)) best = { d, m: ev.m }; });
      h.commit(best ? best.m : cur); return;
    }
    let v = st.vx;
    const tick = () => {
      v *= 0.93;
      const m = clampM(h.get() - v * 16 / STRIP_PPM);
      if (Math.abs(v) < 0.02 || (!h.infinite && (m <= 0 || m >= 1439))) { coast = 0; h.commit(m); return; }
      h.set(m, true);
      coast = setTimeout(tick, 16);
    };
    if (Math.abs(v) > 0.05) coast = setTimeout(tick, 16); else h.commit(h.get());
  };
  el.addEventListener('pointerdown', down); el.addEventListener('pointermove', move);
  el.addEventListener('pointerup', up); el.addEventListener('pointercancel', up);
  return () => { el.removeEventListener('pointerdown', down); el.removeEventListener('pointermove', move); el.removeEventListener('pointerup', up); el.removeEventListener('pointercancel', up); if (coast) clearTimeout(coast); };
}

/* ---------------- the panorama strip ----------------
   The whole horizon as one equirectangular picture: az 0 to 360 across, the zenith down to a little
   below the horizon. Made from the same renderer as everything else, in two tiers of slices twenty
   degrees wide (one level, one tilted up), each output pixel a direction projected back into its
   slice's camera, so the strip is exact rather than a mosaic of flat frames. Forty degrees below
   the horizon, for a mountain top where half the picture is the drop in front of you. */
const PANO_TOP = 90, PANO_BOT = -40;
function panoTick(){ return new Promise(r => { const ch = new MessageChannel(); ch.port1.onmessage = () => r(); ch.port2.postMessage(0); }); }
async function panoStrip(scene, out, o){
  /* sky only needs no ground, so no scene either */
  const skyOnly = !!o.skyOnly && !o.groundOnly;
  if (!skyOnly && (!scene || !scene.ok)) return false;
  /* thirty-degree slices, twelve to a tier: a third fewer renders and read-backs than twenty,
     which is most of the cost on a phone, and still well inside where gnomonic stays sharp */
  /* o.sw: wider slices for a quick draft, fewer renders at the cost of some stretch at their edges */
  const SW = o.sw || 30, N = Math.round(360 / SW), PPD = o.ppd || 5, k = PPD * R2D, half = SW / 2;
  const OW = 360 * PPD, OH = (PANO_TOP - PANO_BOT) * PPD;
  if (out.width !== OW || out.height !== OH) { out.width = OW; out.height = OH; }
  const gcv = skyOnly ? null : scene.canvas;
  const sky = o._sky || (o._sky = document.createElement('canvas'));
  const tmp = o._tmp || (o._tmp = document.createElement('canvas'));
  const sctx = sky.getContext('2d'), tctx = tmp.getContext('2d', { willReadFrequently: true });
  const img = new ImageData(OW, OH), od = img.data;
  const sinA = new Float64Array(OH), cosA = new Float64Array(OH);
  for (let y = 0; y < OH; y++) { const a = (PANO_TOP - (y + 0.5) / PPD) * D2R; sinA[y] = Math.sin(a); cosA[y] = Math.cos(a); }
  const sw = Math.ceil(2 * Math.tan((half + 0.8) * D2R) * k);
  /* the horizon band first, then the sky, then the ground below: the part most compositions are
     built on arrives first, and the drop below a summit last. groundOnly draws no sky at all and
     keeps the ground's own alpha, for the skyline chart. */
  const tiers = o.tiers || [{ e: 0, lo: -12, hi: 40, vh: 42 }, { e: 64, lo: 40, hi: PANO_TOP, vh: 30 }, { e: -38, lo: PANO_BOT, hi: -12, vh: 30 }];
  const octx = out.getContext('2d');
  for (const T of tiers) {
    const sh = Math.ceil(2 * Math.tan(T.vh * D2R) / Math.cos((half + 0.8) * D2R) * k);
    const hfov = 2 * Math.atan(sw / 2 / k) * R2D, vfov = 2 * Math.atan(sh / 2 / k) * R2D;
    const se = Math.sin(T.e * D2R), ce = Math.cos(T.e * D2R);
    const y0 = Math.max(0, Math.floor((PANO_TOP - T.hi) * PPD)), y1 = Math.min(OH, Math.ceil((PANO_TOP - T.lo) * PPD));
    /* start where you are looking and work outwards, so the part you are composing on arrives first */
    const i0 = Math.floor((((o.startAz || 0) % 360) + 360) % 360 / SW);
    for (let j = 0; j < N; j++) {
      const i = (i0 + (j % 2 ? -(j + 1) / 2 : j / 2) + N) % N;
      if (o.cancelled && o.cancelled()) return false;
      /* sized every slice: the scene's canvas is shared with the live view, which may have
         resized it in between */
      [gcv, sky, tmp].forEach(c => { if (c && (c.width !== sw || c.height !== sh)) { c.width = sw; c.height = sh; } });
      const view = { az: i * SW + half, alt: T.e, hfov, vfov, eyeM: o.eyeM || 1.6 };
      if (o.groundOnly) {
        scene.render(view, o.light);
        tctx.clearRect(0, 0, sw, sh); tctx.drawImage(gcv, 0, 0);
      } else {
        const r = drawSky(sctx, sw, sh, view, o.when, o.lat, o.lon, { gain: o.gain, nv: !!o.nv, coarse: !!o.coarse, dpr: 1, map: o.map ? Object.assign({ scaleAbs: (o.starScale != null ? o.starScale : 0.75) * 1.1 }, o.map) : o.map, starScale: o.starScale != null ? o.starScale : 0.75, below: skyOnly });
        if (o.afterSky) o.afterSky(sctx, sw, sh, r.pr, r.sky, view);
        if (skyOnly) {
          /* the caller draws the horizon line once across the whole strip */
          belowWash(sctx, sw, sh, r.pr, view, { nv: !!o.nv, line: false });
          tctx.clearRect(0, 0, sw, sh); tctx.drawImage(sky, 0, 0);
        } else {
        /* o.lightFor lets a caller light every slice exactly as it lights its own view */
        scene.render(view, o.lightFor ? o.lightFor(r.sky, view) : { sunAz: r.sky.sun.az, sunAlt: r.sky.sun.alt, moonAz: r.sky.moon.az, moonAlt: r.sky.moon.alt,
          moonFrac: r.sky.moon.frac, gain: o.gain, hazeKm: 60, haze: 0.85, nv: !!o.nv, trueCol: !!o.trueCol });
        tctx.clearRect(0, 0, sw, sh); tctx.drawImage(sky, 0, 0); tctx.drawImage(gcv, 0, 0);
        }
      }
      const src = tctx.getImageData(0, 0, sw, sh).data, keepA = !!o.groundOnly;
      for (let x = 0; x < SW * PPD; x++) {
        const d = ((x + 0.5) / PPD - half) * D2R, sd = Math.sin(d), cd = Math.cos(d), ox = i * SW * PPD + x;
        for (let y = y0; y < y1; y++) {
          const dx = sd * cosA[y], dy = cd * cosA[y], dz = sinA[y];
          const fz = dy * ce + dz * se; if (fz <= 0.01) continue;
          const sx = Math.min(sw - 1, Math.max(0, Math.round(sw / 2 + dx / fz * k - 0.5)));
          const sy = Math.min(sh - 1, Math.max(0, Math.round(sh / 2 - (dz * ce - dy * se) / fz * k - 0.5)));
          const si = (sy * sw + sx) * 4, oi = (y * OW + ox) * 4;
          od[oi] = src[si]; od[oi + 1] = src[si + 1]; od[oi + 2] = src[si + 2]; od[oi + 3] = keepA ? src[si + 3] : 255;
        }
      }
      /* each slice goes up as soon as it is done: the strip fills in rather than sitting black */
      octx.putImageData(img, 0, 0, i * SW * PPD, y0, SW * PPD, y1 - y0);
      if (o.onTier) o.onTier();
      await panoTick();
    }
  }
  return true;
}
/* The frame grid for a box { az, w, lo, hi } in degrees: rows by tilt, and in each row as many
   frames as the box needs at that tilt, because a frame tilted up covers more azimuth than one
   held level. lens: { across, down } in degrees; ov as a fraction. */
function panoGrid(box, lens, ov){
  const h = box.hi - box.lo, stepV = lens.down * (1 - ov);
  const nr = h <= lens.down ? 1 : Math.ceil((h - lens.down) / stepV - 1e-6) + 1;
  const covV = lens.down + (nr - 1) * stepV, t0 = box.lo + lens.down / 2 - (covV - h) / 2;
  const rows = [];
  for (let r = 0; r < nr; r++) {
    const t = t0 + r * stepV;
    const span = Math.min(360, 2 * Math.atan(Math.tan(lens.across / 2 * D2R) / Math.cos(Math.min(84, Math.abs(t)) * D2R)) * R2D);
    let step = span * (1 - ov), n, a0;
    if (box.w >= 359) { n = Math.max(1, Math.ceil(360 / step - 1e-6)); step = 360 / n; a0 = box.az; }
    else {
      n = box.w <= span ? 1 : Math.ceil((box.w - span) / step - 1e-6) + 1;
      a0 = box.az + span / 2 - (span + (n - 1) * step - box.w) / 2;
    }
    rows.push({ t, span, step, n, az: Array.from({ length: n }, (_, i) => a0 + i * step) });
  }
  return { rows, stepV, total: rows.reduce((s, r) => s + r.n, 0) };
}
/* one frame's outline on the strip, as [az, alt] pairs unwrapped about its own centre */
function panoFootprint(az, t, lens){
  const a = az * D2R, e = t * D2R;
  const f = [Math.sin(a) * Math.cos(e), Math.cos(a) * Math.cos(e), Math.sin(e)];
  const s = [Math.cos(a), -Math.sin(a), 0], u = [-Math.sin(a) * Math.sin(e), -Math.cos(a) * Math.sin(e), Math.cos(e)];
  const tx = Math.tan(lens.across / 2 * D2R), ty = Math.tan(lens.down / 2 * D2R), N = 8, pts = [];
  const push = (x, y) => {
    const d = [f[0] + x * s[0] + y * u[0], f[1] + x * s[1] + y * u[1], f[2] + x * s[2] + y * u[2]];
    const l = Math.hypot(d[0], d[1], d[2]);
    const rel = ((Math.atan2(d[0], d[1]) * R2D - az) % 360 + 540) % 360 - 180;
    pts.push([az + rel, Math.asin(d[2] / l) * R2D]);
  };
  for (let i = 0; i <= N; i++) push(-tx + 2 * tx * i / N, ty);
  for (let i = 1; i <= N; i++) push(tx, ty - 2 * ty * i / N);
  for (let i = 1; i <= N; i++) push(tx - 2 * tx * i / N, -ty);
  for (let i = 1; i < N; i++) push(-tx, -ty + 2 * ty * i / N);
  return pts;
}
/* The plane of the Milky Way at a moment: points along it, the core, the peak, and the box that
   holds the arch. It is a great circle, so above the horizon it always spans 180 degrees of
   azimuth; what changes through the night is where, and how high it stands. */
function panoArch(when, lat, lon){
  const E = window.NoctoEngine; if (!E) return null;
  const jd0 = E.jdFrom(when), lst = E.lstOf(jd0, lon);
  const at = l => { const g0 = galToEq(l, 0), g = toDate(g0.ra, g0.dec, jd0); return E.eq2horiz(g.ra, g.dec, lat, lst); };
  const line = [];
  let peak = { alt: -90, az: 0 }, rise = null;
  for (let l = 0; l < 360; l += 2) {
    const p = at(l), q = at(l + 2);
    line.push(p);
    if (p.alt > peak.alt) peak = p;
    if (p.alt <= 0 && q.alt > 0) rise = q;
  }
  const core = at(0);
  let a0 = rise ? rise.az : peak.az - 90;
  if (((peak.az - a0 + 540) % 360) - 180 < 0) a0 -= 180;
  return { line, core, peak, from: ((a0 % 360) + 360) % 360,
    box: { az: a0 - 6, w: 192, lo: -8, hi: Math.min(PANO_TOP, peak.alt + 6) } };
}


/* ---------------- Hα, for any view that can say which way a pixel points ----------------
   Finkbeiner's all-sky composite, plate carrée in RA and Dec, one byte a pixel. The map is soft
   (about 6 arcmin), so a small canvas scaled up loses nothing; it is redrawn at most ten times a
   second, which keeps a phone's live view smooth. */
const HA = { map: null, loading: false, cv: null, key: '', at: 0 };
function loadHa(src, done){
  if (HA.map || HA.loading) return; HA.loading = true;
  const im = new Image();
  im.onload = () => {
    const c = document.createElement('canvas'); c.width = im.width; c.height = im.height;
    const g = c.getContext('2d', { willReadFrequently: true }); g.drawImage(im, 0, 0);
    const d = g.getImageData(0, 0, c.width, c.height).data, px = new Uint8Array(c.width * c.height);
    for (let i = 0; i < px.length; i++) px[i] = d[i * 4];
    HA.map = { W: c.width, H: c.height, px }; c.width = c.height = 0; HA.loading = false; if (done) done();
  };
  im.onerror = () => { HA.loading = false; };
  im.src = src;
}
/* H-alpha for a drawing made in 2D (22 December 2026). It was worked out a pixel at a time by the processor on every
   movement: up to 1,100 by 740 pixels a frame in Scout's full scene, which made it jerk on a computer too. One small
   WebGL canvas (bandLayer's H-alpha half) now makes the picture and it is laid over the sky. Returns false where there
   is no WebGL, and the processor's version is used as before. */
let haG = null;
function haOver(ctx, W, H, w, h, view, when, lat, lon, map, k, nv){
  if (haG === null) { const c = document.createElement('canvas'), L = bandLayer(c); haG = L ? { c, L } : false; }
  if (!haG) return false;
  const c = haG.c; if (c.width !== w || c.height !== h) { c.width = w; c.height = h; }
  if (!haG.L.draw(view, when, lat, lon, 0, { map, k, nv })) { if (!haG.L.ok()) haG = false; return false; }
  ctx.save(); ctx.globalCompositeOperation = 'lighter'; ctx.imageSmoothingEnabled = true; ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(c, 0, 0, W, H); ctx.restore();
  return true;
}
/* the turn and the scale of a view from its own unproject: the middle, the middle of the right side and of the top */
function viewOf(unproject, W, H){
  const c = unproject(W / 2, H / 2), r = unproject(W, H / 2), t = unproject(W / 2, 0); if (!c || !r || !t) return null;
  const F = dirOf(c.az, c.alt), side = q => { const d = dirOf(q.az, q.alt), f = d[0] * F[0] + d[1] * F[1] + d[2] * F[2]; if (f < 0.05) return null;
    const v = [d[0] / f - F[0], d[1] / f - F[1], d[2] / f - F[2]], n = Math.hypot(v[0], v[1], v[2]); return n > 1e-6 ? { v: v.map(x => x / n), s: 1 / n } : null; };
  const R = side(r), U = side(t); if (!R || !U) return null;
  return { V: [R.v[0], U.v[0], F[0], R.v[1], U.v[1], F[1], R.v[2], U.v[2], F[2]], Sx: R.s, Sy: U.s };
}
function haLayer(ctx, W, H, unproject, lat, lon, when, sky, o){
  const E = window.NoctoEngine, M = HA.map; o = o || {};
  if (!M || !E) return false;
  const dark = Math.max(0, Math.min(1, (-sky.sun.alt - 10) / 8));
  const moon = sky.moon.alt > 0 ? 1 - 0.7 * sky.moon.frac * Math.min(1, sky.moon.alt / 20) : 1;
  const k = (o.strength == null ? 0.45 : o.strength) * dark * moon * Math.min(1.6, o.gain || 1);
  if (k <= 0.01) return false;
  { const v = haG === false ? null : viewOf(unproject, W, H), w2 = Math.min(1100, Math.max(2, Math.round(W / 2)));
    if (v && haOver(ctx, W, H, w2, Math.max(2, Math.round(w2 * H / W)), v, when, lat, lon, M, k, !!o.nv)) return true; }
  const w = o.w || 200, h = Math.max(2, Math.round(w * H / W)), now = performance.now();
  if (!HA.cv) HA.cv = document.createElement('canvas');
  const cv = HA.cv, c0 = unproject(W / 2, H / 2), c1 = unproject(0, 0);
  const key = [w, h, c0 ? c0.az.toFixed(1) + c0.alt.toFixed(1) : '', c1 ? c1.az.toFixed(1) + c1.alt.toFixed(1) : '', Math.round(when.getTime() / 30000), k.toFixed(2), !!o.nv].join('|');
  if (key !== HA.key && now - HA.at > 100) {
    HA.key = key; HA.at = now;
    if (cv.width !== w || cv.height !== h) { cv.width = w; cv.height = h; }
    const g = cv.getContext('2d'), img = g.createImageData(w, h), out = img.data;
    const jdH = E.jdFrom(when), lst = E.lstOf(jdH, lon) * D2R, sl = Math.sin(lat * D2R), cl = Math.cos(lat * D2R);
    for (let j = 0; j < h; j++) for (let i = 0; i < w; i++) {
      const dir = unproject((i + 0.5) * W / w, (j + 0.5) * H / h);
      if (!dir || dir.alt < -1) continue;
      const a = dir.alt * D2R, z = dir.az * D2R, sa = Math.sin(a), ca = Math.cos(a);
      const dec = Math.asin(sa * sl + ca * cl * Math.cos(z)), hh = Math.atan2(-Math.sin(z) * ca, cl * sa - sl * ca * Math.cos(z));
      let ra = (lst - hh) * R2D; ra = ((ra % 360) + 360) % 360;
      const j2 = fromDate(ra, dec * R2D, jdH), x = Math.min(M.W - 1, Math.max(0, Math.floor((360 - j2.ra) / 360 * M.W))), y = Math.min(M.H - 1, Math.max(0, Math.floor((90 - j2.dec) / 180 * M.H)));
      let v = M.px[y * M.W + x] / 255; v = Math.pow(Math.max(0, (v - 0.06) / 0.94), 0.9);
      const q = v * k * Math.max(0, Math.min(1, (dir.alt + 1) / 14)), n = (j * w + i) * 4;
      /* the colour is fixed and the strength is the alpha: added over a see-through layer (the camera,
         or Scout's ground under it), an opaque black pixel would black it out */
      out[n] = 255; out[n + 1] = o.nv ? 26 : 41; out[n + 2] = o.nv ? 13 : 77; out[n + 3] = Math.min(255, Math.round(255 * q * 1.05));
    }
    g.putImageData(img, 0, 0);
  }
  ctx.save(); ctx.globalCompositeOperation = 'lighter'; ctx.imageSmoothingEnabled = true; ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(cv, 0, 0, W, H); ctx.restore();
  return true;
}
/* ---------------- the Milky Way for the light Live (from 3.4) ----------------
   The same photograph as the full sky, drawn by the graphics chip on a canvas of its own that sits
   between the camera picture and the stars: one draw call a frame, where the canvas version cuts the
   photograph into hundreds of clipped triangles. The sphere is a 72 by 36 grid in galactic coordinates;
   a rotation takes it to the horizon (worked out from the engine's own sums at three directions, so it
   cannot drift from them) and a second to the view, with the same projection as projector(). Each
   pixel's brightness is also its opacity, so the dark sky between the arms lets the camera through.
   It fades out at the flat horizon. */
function galToHor(when, lat, lon){
  const E = window.NoctoEngine, jd = E.jdFrom(when), lst = E.lstOf(jd, lon);
  const col = (l, b) => { const g0 = galToEq(l, b), g = toDate(g0.ra, g0.dec, jd), c = E.eq2horiz(g.ra, g.dec, lat, lst); return dirOf(c.az, c.alt); };
  const a = col(0, 0), b = col(90, 0), c = col(0, 90);
  return [a[0], a[1], a[2], b[0], b[1], b[2], c[0], c[1], c[2]];
}
/* the same for Finkbeiner's H-alpha map, which is in RA and Dec of J2000: x towards RA 0 Dec 0, y towards
   RA 90 Dec 0, z to the pole, carried to the date and then to the horizon by the engine's own sums */
function eqToHor(when, lat, lon){
  const E = window.NoctoEngine, jd = E.jdFrom(when), lst = E.lstOf(jd, lon);
  const col = (ra, dec) => { const g = toDate(ra, dec, jd), c = E.eq2horiz(g.ra, g.dec, lat, lst); return dirOf(c.az, c.alt); };
  const a = col(0, 0), b = col(90, 0), c = col(0, 90);
  return [a[0], a[1], a[2], b[0], b[1], b[2], c[0], c[1], c[2]];
}
function horToView(az, alt){
  const sa = Math.sin(alt * D2R), ca = Math.cos(alt * D2R), sz = Math.sin(az * D2R), cz = Math.cos(az * D2R);
  /* rows: right, up, forward; written out by columns for the shader */
  return [cz, -sa * sz, ca * sz, -sz, -sa * cz, ca * cz, 0, ca, sa];
}
function bandLayer(canvas){
  let gl = null;
  try { gl = canvas.getContext('webgl', { alpha: true, premultipliedAlpha: true, antialias: false, depth: false, stencil: false, powerPreference: 'low-power' }); } catch (e) {}
  if (!gl) return null;
  const sh = (type, src) => { const s = gl.createShader(type); gl.shaderSource(s, src); gl.compileShader(s); return s; };
  /* highp in the fragment shaders (22 December 2026): at mediump many phones hold a place on the map to about one part in
     two thousand, two pixels of a 4096 map, so the band and the H-alpha moved in steps as the view turned */
  const prog = gl.createProgram();
  gl.attachShader(prog, sh(gl.VERTEX_SHADER, 'attribute vec3 aDir; attribute vec2 aUv; uniform mat3 uM; uniform mat3 uV; uniform vec2 uS; varying vec2 vUv; varying float vUp;\nvoid main(){ vec3 h = uM * aDir; vUp = h.z; vec3 d = uV * h; vUv = aUv; gl_Position = vec4(d.x * uS.x, d.y * uS.y, 0.0, d.z); }'));
  gl.attachShader(prog, sh(gl.FRAGMENT_SHADER, '#ifdef GL_FRAGMENT_PRECISION_HIGH\nprecision highp float;\n#else\nprecision mediump float;\n#endif\nuniform sampler2D uT; uniform float uG; varying vec2 vUv; varying float vUp;\nvoid main(){ vec3 c = min(texture2D(uT, vUv).rgb * uG * smoothstep(-0.01, 0.09, vUp), vec3(1.0)); gl_FragColor = vec4(c, max(c.r, max(c.g, c.b))); }'));
  /* both programs take aDir at 0 and aUv at 1, so one pair of attribute settings serves either mesh */
  const aDir = 0, aUv = 1;
  gl.bindAttribLocation(prog, aDir, 'aDir'); gl.bindAttribLocation(prog, aUv, 'aUv');
  gl.linkProgram(prog);
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) return null;
  const nx = 72, ny = 36, vs = new Float32Array((nx + 1) * (ny + 1) * 5), ix = new Uint16Array(nx * ny * 6);
  let k = 0;
  for (let j = 0; j <= ny; j++) for (let i = 0; i <= nx; i++) {
    const b = ((j / ny) * 180 - 90) * D2R, l = (0.5 - i / nx) * 360 * D2R;
    vs[k++] = Math.cos(b) * Math.cos(l); vs[k++] = Math.cos(b) * Math.sin(l); vs[k++] = Math.sin(b); vs[k++] = i / nx; vs[k++] = j / ny;
  }
  k = 0;
  for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) { const a = j * (nx + 1) + i, c = a + nx + 1; ix[k++] = a; ix[k++] = a + 1; ix[k++] = c; ix[k++] = a + 1; ix[k++] = c + 1; ix[k++] = c; }
  const U = n => gl.getUniformLocation(prog, n), uM = U('uM'), uV = U('uV'), uS = U('uS'), uG = U('uG');
  gl.useProgram(prog); gl.uniform1i(U('uT'), 0);
  gl.disable(gl.DEPTH_TEST); gl.disable(gl.CULL_FACE); gl.disable(gl.BLEND);
  const mesh = (b, e) => { gl.bindBuffer(gl.ARRAY_BUFFER, b); gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, e);
    gl.enableVertexAttribArray(aDir); gl.vertexAttribPointer(aDir, 3, gl.FLOAT, false, 20, 0);
    gl.enableVertexAttribArray(aUv); gl.vertexAttribPointer(aUv, 2, gl.FLOAT, false, 20, 12); };
  let tex = null, texOf = null, dead = false, mKey = '', M = null;
  canvas.addEventListener('webglcontextlost', e => { e.preventDefault(); dead = true; });
  /* (from 3.4) H-alpha on the same canvas, added over the Milky Way: Finkbeiner's map as a one-byte texture
     on a sphere in RA and Dec, with the full scene's curve and colour (Scout drawHa) worked out per pixel by
     the graphics chip. The sharper survey patches the full scene feathers in are not used here. */
  const hp = gl.createProgram();
  gl.attachShader(hp, sh(gl.VERTEX_SHADER, 'attribute vec3 aDir; attribute vec2 aUv; uniform mat3 uM; uniform mat3 uV; uniform vec2 uS; varying vec2 vUv; varying float vUp;\nvoid main(){ vec3 h = uM * aDir; vUp = h.z; vec3 d = uV * h; vUv = aUv; gl_Position = vec4(d.x * uS.x, d.y * uS.y, 0.0, d.z); }'));
  gl.attachShader(hp, sh(gl.FRAGMENT_SHADER, '#ifdef GL_FRAGMENT_PRECISION_HIGH\nprecision highp float;\n#else\nprecision mediump float;\n#endif\nuniform sampler2D uT; uniform float uK; uniform vec3 uC; varying vec2 vUv; varying float vUp;\nvoid main(){ float v = pow(max(0.0, (texture2D(uT, vUv).r - 0.06) / 0.94), 0.9); float air = clamp((degrees(asin(clamp(vUp, -1.0, 1.0))) + 1.0) / 14.0, 0.0, 1.0); vec3 c = min(uC * v * uK * air, vec3(1.0)); gl_FragColor = vec4(c, max(c.r, max(c.g, c.b))); }'));
  gl.bindAttribLocation(hp, aDir, 'aDir'); gl.bindAttribLocation(hp, aUv, 'aUv');
  gl.linkProgram(hp);
  const haOk = !!gl.getProgramParameter(hp, gl.LINK_STATUS);
  let hvb = null, hib = null, hIx = 0, hTex = null, hTexOf = null, hKey = '', HM = null;
  const HU = n => gl.getUniformLocation(hp, n), hM = HU('uM'), hV = HU('uV'), hS = HU('uS'), hK = HU('uK'), hC = HU('uC');
  if (haOk) {
    const nx = 72, ny = 36, v2 = new Float32Array((nx + 1) * (ny + 1) * 5), i2 = new Uint16Array(nx * ny * 6); let q = 0;
    for (let j = 0; j <= ny; j++) for (let i = 0; i <= nx; i++) {
      const dec = (90 - 180 * j / ny) * D2R, ra = 360 * (1 - i / nx) * D2R;
      v2[q++] = Math.cos(dec) * Math.cos(ra); v2[q++] = Math.cos(dec) * Math.sin(ra); v2[q++] = Math.sin(dec); v2[q++] = i / nx; v2[q++] = j / ny;
    }
    q = 0;
    for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) { const a = j * (nx + 1) + i, c = a + nx + 1; i2[q++] = a; i2[q++] = a + 1; i2[q++] = c; i2[q++] = a + 1; i2[q++] = c + 1; i2[q++] = c; }
    hvb = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, hvb); gl.bufferData(gl.ARRAY_BUFFER, v2, gl.STATIC_DRAW);
    hib = gl.createBuffer(); gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, hib); gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, i2, gl.STATIC_DRAW); hIx = i2.length;
    gl.useProgram(hp); gl.uniform1i(HU('uT'), 1);
  }
  const vb = gl.createBuffer(), ib = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, vb); gl.bufferData(gl.ARRAY_BUFFER, vs, gl.STATIC_DRAW);
  gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ib); gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, ix, gl.STATIC_DRAW);
  return {
    ok: () => !dead,
    /* view: { az, alt, hfov, vfov }; gain 0 to 3 (the photograph is dim as it comes: the full Live lifts it with
       a contrast filter, here it is lifted in the shader). Returns whether anything was drawn. */
    draw(view, when, lat, lon, gain, ha){
      if (dead) return false;
      gl.viewport(0, 0, canvas.width, canvas.height); gl.clearColor(0, 0, 0, 0); gl.clear(gl.COLOR_BUFFER_BIT);
      const band = bandLifted, bandOn = !!band && gain > 0.02, haOn = haOk && !!ha && !!ha.map && ha.k > 0.01;
      if (!bandOn && !haOn) return false;
      try {
        /* view.V, view.Sx and view.Sy: the turn and the scale given outright (haLayer, whose view can also be tilted) */
        const V = view.V || horToView(view.az, view.alt), Sx = view.V ? view.Sx : 1 / Math.tan(view.hfov / 2 * D2R), Sy = view.V ? view.Sy : 1 / Math.tan(view.vfov / 2 * D2R);
        if (bandOn) {
          gl.useProgram(prog); mesh(vb, ib); gl.disable(gl.BLEND);
          gl.activeTexture(gl.TEXTURE0);
          if (texOf !== band) {
            tex = tex || gl.createTexture(); gl.bindTexture(gl.TEXTURE_2D, tex);
            gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, band);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
            texOf = band;
          } else gl.bindTexture(gl.TEXTURE_2D, tex);
          /* the sky turns a quarter of a degree a minute: the first rotation is worked out again every ten seconds */
          const key = Math.round(when.getTime() / 10000) + '|' + lat.toFixed(3) + '|' + lon.toFixed(3);
          if (key !== mKey) { M = galToHor(when, lat, lon); mKey = key; }
          gl.uniformMatrix3fv(uM, false, M); gl.uniformMatrix3fv(uV, false, V);
          gl.uniform2f(uS, Sx, Sy); gl.uniform1f(uG, Math.min(3, gain));
          gl.drawElements(gl.TRIANGLES, ix.length, gl.UNSIGNED_SHORT, 0);
        }
        if (haOn) {
          gl.useProgram(hp); mesh(hvb, hib);
          /* added over the band, as the full scene adds it ('lighter') */
          gl.enable(gl.BLEND); gl.blendFunc(gl.ONE, gl.ONE);
          gl.activeTexture(gl.TEXTURE1);
          if (hTexOf !== ha.map) {
            hTex = hTex || gl.createTexture(); gl.bindTexture(gl.TEXTURE_2D, hTex);
            gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
            gl.texImage2D(gl.TEXTURE_2D, 0, gl.LUMINANCE, ha.map.W, ha.map.H, 0, gl.LUMINANCE, gl.UNSIGNED_BYTE, ha.map.px);
            /* smaller copies of the map for wide views, so it does not shimmer as it moves and is quicker to read */
            const p2 = n => (n & (n - 1)) === 0, mip = p2(ha.map.W) && p2(ha.map.H); if (mip) gl.generateMipmap(gl.TEXTURE_2D);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, mip ? gl.LINEAR_MIPMAP_LINEAR : gl.LINEAR); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
            hTexOf = ha.map;
          } else gl.bindTexture(gl.TEXTURE_2D, hTex);
          const key = Math.round(when.getTime() / 10000) + '|' + lat.toFixed(3) + '|' + lon.toFixed(3);
          if (key !== hKey) { HM = eqToHor(when, lat, lon); hKey = key; }
          gl.uniformMatrix3fv(hM, false, HM); gl.uniformMatrix3fv(hV, false, V);
          gl.uniform2f(hS, Sx, Sy); gl.uniform1f(hK, ha.k);
          gl.uniform3f(hC, 1.05, ha.nv ? 0.1 : 0.16, ha.nv ? 0.05 : 0.3);
          gl.drawElements(gl.TRIANGLES, hIx, gl.UNSIGNED_SHORT, 0);
          gl.disable(gl.BLEND); gl.activeTexture(gl.TEXTURE0);
        }
        return true;
      } catch (e) { dead = true; return false; }
    },
  };
}
window.NoctoScout = {
  bandLayer, galToHor, eqToHor, horToView,
  loadHa, haLayer, haOver,
  belowWash,
  pano: { strip: panoStrip, grid: panoGrid, footprint: panoFootprint, arch: panoArch, TOP: PANO_TOP, BOT: PANO_BOT },
  Scene, plan, sizeLine, ringsFor, projector, drawSky, drawStarMap, discScale, focalT, skyLabels, drawLabels, loadBand, galToEq, skyColour, skyBackground, software,
  nightEvents, paintStrip, stripGestures, STRIP_PPM,
  loadSkyData, loadDeepStars, skyDataReady: () => !!SKY.stars, skyDataFailed: () => SKY.failed, skyStars: () => SKY.stars, skyNames: () => SKY.names || [],
  bandReady: () => !!bandLifted,
  R_EFF,
};
})();
