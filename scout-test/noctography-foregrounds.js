/* noctography-foregrounds.js: foreground models in Scout HD (WebGL2). First added 14 December 2026.

   Scout draws a lighthouse as a tapered block from its own list, and a windmill as whatever lump the laser
   survey left. This file stands a proper model in their place: built here in the browser from a few
   numbers a model (its type, sizes, paint bands and sails: about 400 bytes each in
   noctography-foregrounds.json, not a mesh), stood on Scout's bare ground at a position checked against
   Scout's own surface, and drawn with Scout's own ground shader.

   Three things happen, each through one call from elsewhere:
   1. NoctoSurfaces.farStructures asks structures() for the models in range, as outlines of landmarks
      drawn by hand. Scout then cuts its own copy out, as it already does for the Angel of the North.
   2. Scene.render calls sync() before each frame. It adds the models to the scene as one more ring.
   3. The Scout page's search asks search() for models by name, and opens one with the pin on it.

   Sizes: metres. Positions: degrees. x east, y north, z up, as in the rest of Scout HD. */
(function () {
const D2R = Math.PI / 180, R_EFF = 6371000 * 7 / 6;
/* the paints and materials, as sRGB */
const PAL = {"white":[228,228,224],"red":[162,43,55],"redroof":[181,83,97],"green":[34,114,79],"deck":[83,85,87],"ochre":[172,145,90],"roofblack":[39,39,41],"sandstone":[138,93,76],"brick":[123,85,65],"stone":[154,145,128],"grey":[148,148,145],"blue":[59,90,148],"tar":[48,48,50],"cream":[205,194,168],"ivy":[56,71,48],"black":[41,41,43],"granite":[112,106,95],"weed":[92,83,68],"glass":[52,62,71],"gold":[194,164,81],"yellow":[205,183,81]};
const PK = Object.keys(PAL);

/* ---- a triangle soup: each triangle faces outward, away from 'out' (a point inside, or a direction) ---- */
function Soup(){ this.p = []; this.m = []; }
Soup.prototype.tri = function (a, b, c, mat, inside, dirOut){
  const ux = b[0] - a[0], uy = b[1] - a[1], uz = b[2] - a[2], vx = c[0] - a[0], vy = c[1] - a[1], vz = c[2] - a[2];
  const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
  if (nx * nx + ny * ny + nz * nz < 1e-14) return;
  let ox, oy, oz;
  if (dirOut) { ox = dirOut[0]; oy = dirOut[1]; oz = dirOut[2]; }
  else { ox = (a[0] + b[0] + c[0]) / 3 - inside[0]; oy = (a[1] + b[1] + c[1]) / 3 - inside[1]; oz = (a[2] + b[2] + c[2]) / 3 - inside[2]; }
  if (nx * ox + ny * oy + nz * oz < 0) { const t = b; b = c; c = t; }
  this.p.push(a, b, c); this.m.push(mat);
};
/* a solid of revolution from a closed (r, z) outline */
function lathe(S, loop, mat, seg){
  let A = 0; for (let i = 0, j = loop.length - 1; i < loop.length; j = i++) A += (loop[j][0] - loop[i][0]) * (loop[j][1] + loop[i][1]);
  if (A > 0) loop = loop.slice().reverse();                       /* anticlockwise in (r, z) */
  const n = loop.length;
  for (let i = 0; i < n; i++) {
    const p = loop[i], q = loop[(i + 1) % n], er = q[0] - p[0], ez = q[1] - p[1];
    if (Math.abs(er) + Math.abs(ez) < 1e-9) continue;
    const nr = ez, nz = -er;                                        /* outward in (r, z) for an anticlockwise loop */
    for (let k = 0; k < seg; k++) {
      const a0 = 2 * Math.PI * k / seg, a1 = 2 * Math.PI * (k + 1) / seg, am = (a0 + a1) / 2;
      const P = (pt, a) => [pt[0] * Math.sin(a), pt[0] * Math.cos(a), pt[1]];
      const out = [nr * Math.sin(am), nr * Math.cos(am), nz];
      S.tri(P(p, a0), P(q, a0), P(q, a1), mat, null, out); S.tri(P(p, a0), P(q, a1), P(p, a1), mat, null, out);
    }
  }
}
const turned = (S, rz, mat, seg) => lathe(S, [[0, rz[0][1]]].concat(rz, [[0, rz[rz.length - 1][1]]]), mat, seg || 64);
const hoop = (S, r, z, w, h, mat, seg) => lathe(S, [[r - w / 2, z], [r + w / 2, z], [r + w / 2, z + h], [r - w / 2, z + h]], mat, seg || 64);
function dome(S, re, ze, rt, zt, mat, power, seg){
  const pts = [];
  for (let i = 0; i <= 10; i++) { const t = i / 10; let r, z;
    if (power <= 0) { r = re + (rt - re) * t; z = ze + (zt - ze) * t; }
    else { const a = t * Math.PI / 2; r = rt + (re - rt) * Math.pow(Math.cos(a), power); z = ze + (zt - ze) * Math.sin(a); }
    pts.push([r, z]); }
  turned(S, pts, mat, seg);
}
/* a box given by its centre and three half-axes */
function obox(S, c, X, Y, Z, mat){
  const v = [];
  for (const sx of [-1, 1]) for (const sy of [-1, 1]) for (const sz of [-1, 1]) v.push([c[0] + sx * X[0] + sy * Y[0] + sz * Z[0], c[1] + sx * X[1] + sy * Y[1] + sz * Z[1], c[2] + sx * X[2] + sy * Y[2] + sz * Z[2]]);
  const F = [[0, 1, 3, 2], [4, 6, 7, 5], [0, 4, 5, 1], [2, 3, 7, 6], [0, 2, 6, 4], [1, 5, 7, 3]];
  for (const f of F) { S.tri(v[f[0]], v[f[1]], v[f[2]], mat, c); S.tri(v[f[0]], v[f[2]], v[f[3]], mat, c); }
}
const box = (S, x0, x1, y0, y1, z0, z1, mat) => obox(S, [(x0 + x1) / 2, (y0 + y1) / 2, (z0 + z1) / 2], [(x1 - x0) / 2, 0, 0], [0, (y1 - y0) / 2, 0], [0, 0, (z1 - z0) / 2], mat);
const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]], addv = (a, b) => [a[0] + b[0], a[1] + b[1], a[2] + b[2]], kv = (a, k) => [a[0] * k, a[1] * k, a[2] * k];
const dotv = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2], crossv = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]], nrmz = a => kv(a, 1 / Math.hypot(a[0], a[1], a[2]));
/* a straight bar, t thick and w wide across, as lhlib.bar */
function bar(S, p0, p1, t, mat, out, w){
  const d = sub(p1, p0), L = Math.hypot(d[0], d[1], d[2]); if (L < 1e-6) return;
  const X = kv(d, 1 / L); let Y = out ? out.slice() : (Math.abs(X[2]) < 0.99 ? [X[1], -X[0], 0] : [1, 0, 0]);
  Y = nrmz(sub(Y, kv(X, dotv(Y, X)))); const Z = crossv(X, Y);
  obox(S, kv(addv(p0, p1), 0.5), kv(X, L / 2), kv(Y, t / 2), kv(Z, (w || t) / 2), mat);
}
/* a cylinder between two points */
function cylAB(S, p0, p1, r0, r1, seg, mat){
  const d = sub(p1, p0), L = Math.hypot(d[0], d[1], d[2]), X = kv(d, 1 / L);
  let U = Math.abs(X[2]) < 0.9 ? [0, 0, 1] : [1, 0, 0]; U = nrmz(sub(U, kv(X, dotv(U, X)))); const V = crossv(X, U), c = kv(addv(p0, p1), 0.5);
  const ring = (p, r, a) => addv(p, addv(kv(U, r * Math.cos(a)), kv(V, r * Math.sin(a))));
  for (let k = 0; k < seg; k++) { const a0 = 2 * Math.PI * k / seg, a1 = 2 * Math.PI * (k + 1) / seg;
    const A = ring(p0, r0, a0), B = ring(p0, r0, a1), C = ring(p1, r1, a1), E = ring(p1, r1, a0);
    S.tri(A, B, C, mat, c); S.tri(A, C, E, mat, c); S.tri(p0, A, B, mat, c); S.tri(p1, C, E, mat, c); }
}
const az_xy = (r, az) => [r * Math.sin(az * D2R), r * Math.cos(az * D2R)];
function railing(S, r, z, h, n, mat, rails){
  for (let i = 0; i < n; i++) { const [x, y] = az_xy(r, 360 * i / n); box(S, x - 0.025, x + 0.025, y - 0.025, y + 0.025, z, z + h, mat); }
  for (const f of (rails || [0.55, 1.0])) hoop(S, r, z + h * f - 0.02, 0.04, 0.04, mat, 48);
}
/* a profile in the x-z plane run from y0 to y1 (a post mill's body) */
function extrudeXZ(S, poly, y0, y1, mat){
  let cx = 0, cz = 0; poly.forEach(p => { cx += p[0]; cz += p[1]; }); cx /= poly.length; cz /= poly.length;
  const c = [cx, (y0 + y1) / 2, cz], n = poly.length;
  for (let i = 0; i < n; i++) { const p = poly[i], q = poly[(i + 1) % n];
    S.tri([p[0], y0, p[1]], [q[0], y0, q[1]], [q[0], y1, q[1]], mat, c); S.tri([p[0], y0, p[1]], [q[0], y1, q[1]], [p[0], y1, p[1]], mat, c); }
  for (let i = 1; i < n - 1; i++) { S.tri([cx, y0, cz], [poly[i][0], y0, poly[i][1]], [poly[i + 1][0], y0, poly[i + 1][1]], mat, null, [0, -1, 0]); S.tri([cx, y1, cz], [poly[i][0], y1, poly[i][1]], [poly[i + 1][0], y1, poly[i + 1][1]], mat, null, [0, 1, 0]); }
}

/* ---- windmill parts, as fit/src/build_wm.py and build_mill.py ---- */
function sails(S, Sp, yh, zh, mat){
  cylAB(S, [0, yh - 0.45, zh], [0, yh + 0.45, zh], 0.32, 0.28, 16, mat);
  const R = Sp.R, w = Sp.w, ts = Math.max(0.12, Math.min(0.22, 0.025 * R)), tb = Math.max(0.06, Math.min(0.09, 0.011 * R)), out = [0, 1, 0];
  for (let k = 0; k < Sp.n; k++) {
    const th = (Sp.phase + 360 * k / Sp.n) * D2R, d = [Math.cos(th), 0, Math.sin(th)], pp = [-Math.sin(th), 0, Math.cos(th)], c = [0, yh, zh], r0 = 0.18 * R;
    bar(S, c, addv(c, kv(d, R)), ts, mat, out);
    const a = addv(c, kv(d, r0)), b = addv(c, kv(d, R));
    for (const off of [0.25 * w, w]) bar(S, addv(a, kv(pp, off)), addv(b, kv(pp, off)), tb, mat, out);
    const nb = Math.max(5, Math.floor((R - r0) / 0.75));
    for (let i = 0; i <= nb; i++) { const q = addv(c, kv(d, r0 + (R - r0) * i / nb)); bar(S, addv(q, kv(pp, -0.05)), addv(q, kv(pp, w)), tb * 0.8, mat, out); }
    for (let i = 0; i < nb; i++) { const q = addv(c, kv(d, r0 + (R - r0) * (i + 0.5) / nb)); bar(S, addv(q, kv(pp, 0.3 * w)), addv(q, kv(pp, 0.95 * w)), 0.16, mat, out, 0.025); }
  }
}
function fantail(S, F, y, z){
  cylAB(S, [-0.25, y, z], [0.25, y, z], 0.12, 0.12, 12, 'white');
  for (let k = 0; k < F.blades; k++) { const a = 2 * Math.PI * k / F.blades, d = [0, Math.cos(a), Math.sin(a)], m = [0, y + d[1] * 0.55 * F.r, z + d[2] * 0.55 * F.r];
    obox(S, m, [0.02, 0, 0], kv(d, 0.4 * F.r), kv([0, -d[2], d[1]], 0.19 * F.r), F.mat); }
}
const MAT = c => c;
function tower(S, P){
  const T = P.tower, seg = P.type === 'S' ? 8 : 48, r0 = T.r0, r1 = T.r1;
  let h = T.h; const mat = (P.type === 'B' && P.cols[0] === 'green') ? 'ivy' : MAT(P.cols[0]);
  if (P.type !== 'B') h = Math.min(h, P.cap.top - 0.9);
  const rz = z => r0 + (r1 - r0) * z / T.h, b = P.band;
  if (b && b.h > 0.5 && b.h < h - 0.5) { turned(S, [[r0, 0], [rz(b.h), b.h]], MAT(b.mat), seg); turned(S, [[rz(b.h), b.h], [rz(h), h]], mat, seg); }
  else turned(S, [[r0, 0], [rz(h), h]], mat, seg);
  const rt = rz(h);
  if (P.type === 'B') {
    hoop(S, rt - 0.12, h - 0.05, 0.3, 0.18, mat, 48);
    if (P.crown) { const n = Math.max(8, Math.floor(2 * Math.PI * rt / 1.1));
      for (let k = 0; k < n; k += 2) { const a = 360 * k / n, [x, y] = az_xy(rt - 0.15, a), X = [Math.cos(a * D2R), -Math.sin(a * D2R), 0], Y = [Math.sin(a * D2R), Math.cos(a * D2R), 0];
        obox(S, [x, y, h + 0.3], kv(X, 0.275), kv(Y, 0.2), [0, 0, 0.35], MAT(P.crown)); } }
    return;
  }
  const capmat = MAT(P.cols[1]), top = P.cap.top;
  hoop(S, rt + 0.05, h, 0.4, 0.3, capmat, P.type !== 'S' ? 48 : 8); const z = h + 0.3, cr = rt + 0.15;
  dome(S, cr, z, 0.12, top, capmat, 1.0, 32);
  const st = P.stage;
  if (st && st > 1.0 && st < h - 0.5) {
    const rs = rz(st), ro = rs + Math.max(0.7, 0.3 * r0);
    lathe(S, [[rs - 0.1, st - 0.15], [ro, st - 0.15], [ro, st], [rs - 0.1, st]], 'deck', 48);
    railing(S, ro - 0.05, st, 1.0, 28, 'white');
    for (let k = 0; k < 8; k++) { const a = 360 * k / 8, [x0, y0] = az_xy(rs, a), [x1, y1] = az_xy(ro - 0.1, a); bar(S, [x0, y0, st - 1.0], [x1, y1, st - 0.15], 0.1, 'white'); }
  }
  const Sp = P.sails;
  if (Sp) {
    const yh = cr + 0.9, hub = Math.min(Math.max(Sp.hub, h + 0.3), top + 0.6), sm = MAT(P.cols[2]);
    bar(S, [0, 0, hub - 0.4], [0, yh, hub], 0.35, sm);
    sails(S, { n: Sp.n, R: Sp.R, w: 0.2 * Sp.R, phase: Sp.n === 4 ? 45 : 90 }, yh, hub, sm);
    if (P.fan) { const fz = (h + top) / 2 + 0.3, F = { r: Math.max(0.8, 0.17 * Sp.R), back: cr + 1.6, blades: 8, mat: 'white' }, yb = -F.back;
      bar(S, [0, -cr + 0.3, fz - 1.4], [0, yb, fz], 0.12, 'white'); bar(S, [0, -cr + 0.3, fz + 0.2], [0, yb, fz], 0.12, 'white'); fantail(S, F, yb, fz); }
  }
}
function post(S, P){
  const B = P.buck, BA = P.base, w = B.w, top = B.top; let z0 = B.z0;
  if (BA.kind === 'roundhouse') {
    const rh = Math.max(1.5, Math.min(BA.h, z0 - 0.6)); z0 = Math.max(z0, rh + 0.6); const r = Math.max(1.2, BA.r);
    turned(S, [[r, 0], [r, rh]], MAT(P.cols[1]), 48);
    dome(S, r + 0.15, rh, 0.4, rh + 0.5, P.rhroof === 'red' ? 'redroof' : 'tar', 0, 48);
    cylAB(S, [0, 0, rh], [0, 0, rh + Math.max(0.4, z0 - rh + 0.2)], 0.3, 0.3, 12, 'white');
  } else {
    z0 = Math.max(z0, 1.6); const r = 0.63 * w, qt = 0.85 * z0;
    for (const a of [45, 135, 225, 315]) { const [x, y] = az_xy(r, a); box(S, x - 0.45, x + 0.45, y - 0.45, y + 0.45, 0, 0.6, 'brick'); }
    for (const a of [45, 135]) { const [x, y] = az_xy(r + 0.3, a); bar(S, [-x, -y, 0.75], [x, y, 0.75], 0.32, 'white'); }
    for (const a of [45, 135, 225, 315]) { const [x, y] = az_xy(r - 0.1, a); bar(S, [x, y, 0.75], [0, 0, qt], 0.26, 'white'); }
    box(S, -0.275, 0.275, -0.275, 0.275, 0.55, z0 + 0.1, 'white');
  }
  z0 = Math.min(z0, top - 2.0);
  const d = 1.45 * w, eave = top - 0.11 * (top - z0), mat = MAT(P.cols[0]);
  const prof = [[-w / 2, z0], [w / 2, z0], [w / 2, eave]];
  for (let i = 1; i < 8; i++) { const a = Math.PI * i / 8; prof.push([w / 2 * Math.cos(a), eave + (top - eave) * Math.sin(a)]); }
  prof.push([-w / 2, eave]);
  extrudeXZ(S, prof, -d / 2, d / 2, mat);
  const Sp = P.sails, sm = MAT(P.cols[2] || 'white');
  if (Sp) { const hub = Math.min(Math.max(Sp.hub, z0 + 1.0), top - 0.3); sails(S, { n: Sp.n, R: Sp.R, w: 0.2 * Sp.R, phase: 45 }, d / 2 + 0.6, hub, sm); }
  const back = 0.8 * z0 + 1.0, y0 = -d / 2, y1 = -d / 2 - back, sw = 0.9;
  for (const sx of [-sw / 2, sw / 2]) bar(S, [sx, y0, z0], [sx, y1, 0], 0.12, mat, [1, 0, 0]);
  const n = Math.max(6, Math.floor(z0 / 0.3));
  for (let i = 1; i < n; i++) { const t = i / n; bar(S, [-sw / 2, y0 + (y1 - y0) * t, z0 * (1 - t)], [sw / 2, y0 + (y1 - y0) * t, z0 * (1 - t)], 0.06, mat); }
  if (P.fan) { const F = { r: 1.2, blades: 8, mat: 'white' }, fz = 0.5 * z0 + 1.0, yb = y1;
    bar(S, [0, yb + 0.3, 0], [0, yb, fz], 0.14, 'white'); bar(S, [0, -d / 2, z0 + 0.5], [0, yb, fz], 0.12, 'white'); fantail(S, F, yb, fz); }
  else bar(S, [0, -d / 2, z0 + 0.3], [0, y1 - 0.6, 0.45], 0.2, 'white');
}

/* ---- lighthouses, as fit/src/build_fit.py tower(): the shaft in paint bands, gallery, lantern, roof ---- */
const interp = (prof, z) => { if (z <= prof[0][0]) return prof[0][1]; for (let i = 1; i < prof.length; i++) if (z <= prof[i][0]) { const a = prof[i - 1], b = prof[i], t = (z - a[0]) / ((b[0] - a[0]) || 1); return a[1] + (b[1] - a[1]) * t; } return prof[prof.length - 1][1]; };
function shaft(S, prof, bands, seg){
  for (const [z0, z1, mat] of bands) { const pts = [[interp(prof, z0), z0]]; for (const [z, r] of prof) if (z > z0 + 1e-6 && z < z1 - 1e-6) pts.push([r, z]); pts.push([interp(prof, z1), z1]);
    lathe(S, [[0, z0]].concat(pts, [[0, z1]]), mat, seg); }
}
function sphere(S, c, r, mat){ const n = 10, m = 6;
  for (let j = 0; j < m; j++) for (let i = 0; i < n; i++) { const P = (a, b) => [c[0] + r * Math.sin(b) * Math.cos(a), c[1] + r * Math.sin(b) * Math.sin(a), c[2] + r * Math.cos(b)];
    const a0 = 2 * Math.PI * i / n, a1 = 2 * Math.PI * (i + 1) / n, b0 = Math.PI * j / m, b1 = Math.PI * (j + 1) / m;
    S.tri(P(a0, b0), P(a1, b0), P(a1, b1), mat, c); S.tri(P(a0, b0), P(a1, b1), P(a0, b1), mat, c); } }
function lattice(S, r, z0, z1, n, tiers, t, mat){ const rows = 2 * tiers, dz = (z1 - z0) / rows, da = 360 / n;
  for (let j = 0; j < rows; j++) for (let k = 0; k < n; k++) { const a0 = (k + 0.5 * (j % 2)) * da;
    for (const sg of [-1, 1]) { const a1 = a0 + sg * da / 2, [x0, y0] = az_xy(r, a0), [x1, y1] = az_xy(r, a1), [xm, ym] = az_xy(1, (a0 + a1) / 2);
      bar(S, [x0, y0, z0 + j * dz], [x1, y1, z0 + (j + 1) * dz], t, mat, [xm, ym, 0]); } } }
function gridBars(S, r, z0, z1, n, rows, t, mat){
  for (let k = 0; k < n; k++) { const [x, y] = az_xy(r, k * 360 / n); bar(S, [x, y, z0], [x, y, z1], t, mat, [x, y, 0]); }
  for (let j = 1; j < rows; j++) hoop(S, r, z0 + (z1 - z0) * j / rows - t / 2, t, t, mat, 48); }
function crenels(S, rin, rout, z0, zg, z1, n, gap, mat, phase, seg){
  lathe(S, [[rin, z0], [rout, z0], [rout, zg], [rin, zg]], mat, seg);
  const rm = (rin + rout) / 2, span = 2 * Math.PI * rm / n - gap;
  for (let i = 0; i < n; i++) { const a = (phase + 360 * (i + 0.5) / n) * D2R, c = [rm * Math.sin(a), rm * Math.cos(a), (zg + z1) / 2];
    obox(S, c, [Math.cos(a) * span / 2, -Math.sin(a) * span / 2, 0], [Math.sin(a) * (rout - rin) / 2, Math.cos(a) * (rout - rin) / 2, 0], [0, 0, (z1 - zg) / 2], mat); } }
function vane(S, z0, z1, az, mat){ cylAB(S, [0, 0, z0], [0, 0, z1], 0.025, 0.02, 8, mat); const [dx, dy] = az_xy(1, az), zc = z1 - 0.22, ar = 0.9, o = [dy, -dx, 0];
  bar(S, [-dx * ar * 0.45, -dy * ar * 0.45, zc], [dx * ar * 0.55, dy * ar * 0.55, zc], 0.025, mat, o, 0.05);
  bar(S, [-dx * ar * 0.45, -dy * ar * 0.45, zc], [-dx * ar * 0.18, -dy * ar * 0.18, zc], 0.02, mat, o, 0.24);
  bar(S, [dx * ar * 0.42, dy * ar * 0.42, zc], [dx * ar * 0.55, dy * ar * 0.55, zc], 0.02, mat, o, 0.14); }
function lighthouse(S, L){
  const p = L.p, K = L.K, sect = K.section || 'round', seg = { round: 64, oct: 8, square: 4 }[sect], kR = { round: 1, oct: 1 / 0.96, square: Math.SQRT2 }[sect];
  let prof = p.profile.map(([z, r]) => [z, r * kR]); const zd = p.z_deck, zs = Math.min(p.z_shaft, zd - 0.5);
  prof = prof.filter(q => q[0] < zs - 0.05).concat([[zs, prof[prof.length - 1][1]]]);
  let bands = p.bands.map(b => b.slice()); bands[0][1] = zs; let zBase = 0;
  if (p.sea) { const gz = p.ground_od, [z1, r1] = prof[1], [z2, r2] = prof[2], sl = Math.max(0, Math.min(1, (r1 - r2) / Math.max(z2 - z1, 0.3))); prof = [[gz, prof[0][1] + sl * (0 - gz)]].concat(prof); zBase = gz; }
  bands[bands.length - 1][0] = zBase; bands = bands.filter(b => b[1] - b[0] > 0.05);
  let zl = p.z_legs;
  if (zl && K.legs) {
    const rTop = interp(prof, zl), rBot = prof[0][1], z0 = prof[0][0], nl = +K.legs, legm = K.leg_paint || bands[bands.length - 1][2], t = +(K.leg_t || Math.max(0.12, 0.045 * rBot)), a0 = nl === 4 ? 45 : 0;
    for (let i = 0; i < nl; i++) { const az = a0 + 360 * i / nl; bar(S, [...az_xy(rBot, az), z0], [...az_xy(rTop, az), zl], t, legm); }
    const lv = Math.max(2, Math.round((zl - z0) / (K.lattice ? 2.2 : 3.0)));
    for (let j = 1; j <= lv; j++) { const za = z0 + (zl - z0) * (j - 1) / lv, zb = z0 + (zl - z0) * j / lv, rA = rBot + (rTop - rBot) * (za - z0) / (zl - z0), rB = rBot + (rTop - rBot) * (zb - z0) / (zl - z0);
      for (let i = 0; i < nl; i++) { const aa = a0 + 360 * i / nl, ab = a0 + 360 * (i + 1) / nl; bar(S, [...az_xy(rB, aa), zb], [...az_xy(rB, ab), zb], t * 0.6, legm);
        if (K.lattice) { bar(S, [...az_xy(rA, aa), za], [...az_xy(rB, ab), zb], t * 0.4, legm); bar(S, [...az_xy(rA, ab), za], [...az_xy(rB, aa), zb], t * 0.4, legm); } } }
    if (K.lattice && zs - zl < 0.4) zl = zs - 0.25;
    prof = [[zl, rTop]].concat(prof.filter(q => q[0] > zl + 0.05)); bands = bands.filter(b => b[1] > zl + 0.05).map(b => [Math.max(b[0], zl), b[1], b[2]]);
  }
  shaft(S, prof, bands, seg);
  const ru = prof[prof.length - 1][1];
  if (K.bare) { const zt = Math.max(p.z_top, zs + 0.3); turned(S, [[ru, zs], [ru, zt - 0.15], [ru + 0.12, zt - 0.1], [ru + 0.12, zt], [0.01, zt]], bands[0][2], seg); return; }
  let rg = p.r_gallery * kR; const galm = K.gal, gt = K.gallery, cm = (gt === 'parapet' || gt === 'crenels' || K.gal === 'ochre') ? galm : bands[0][2];
  rg = Math.max(rg, ru + 0.25); if (K.gal_flush) rg = ru + 0.06;
  turned(S, [[ru, zs], [ru + 0.12 * (rg - ru), zs + 0.18 * (zd - zs)], [rg - 0.15, zd - 0.3], [rg, zd - 0.22], [rg, zd]], cm, seg);
  let rl = p.r_lantern, re = p.r_eaves, zg0 = p.z_glass0, ze = p.z_eaves, zt = p.z_top; const zf = p.z_fin, lanm = K.lan;
  const roofm = { white: 'white', red: 'redroof', black: 'roofblack', grey: 'grey', green: 'green' }[K.roofc] || 'grey';
  lathe(S, [[rl * 0.5, zd], [rg - 0.03, zd], [rg - 0.03, zd + 0.03], [rl * 0.5, zd + 0.03]], 'deck', seg);
  const zp = p.z_ptop;
  if (gt === 'railing') railing(S, rg - 0.1, zd, 1.05, 16, galm, [0.5, 1.0]);
  else if (gt === 'balustrade') { railing(S, rg - 0.12, zd, 0.92, 28, galm, [0.12]); hoop(S, rg - 0.12, zd + 0.9, 0.2, 0.1, galm, sect !== 'round' ? seg : 64); }
  else if (gt === 'parapet') { const hp = Math.max(0.7, Math.min(1.6, zp ? zp - zd : 1.0)); hoop(S, rg - 0.13, zd - 0.05, 0.26, hp + 0.05, galm, seg); }
  else if (gt === 'crenels') { const hp = Math.max(0.9, Math.min(1.7, zp ? zp - zd : 1.1)); crenels(S, rg - 0.38, rg, zd - 0.1, zd + 0.55 * hp, zd + hp, 16, 0.5, galm, sect === 'oct' ? 11.25 : 6, seg); }
  let baseZ = zd;
  if (p.z_deck2) { const rd = p.r_drum || (rl + 0.5), z2 = p.z_deck2; turned(S, [[rd, zd], [rd, z2 - 0.18], [rd + 0.32, z2 - 0.06], [rd + 0.32, z2]], lanm, 64); railing(S, rd + 0.24, z2, 0.95, 14, galm, [0.5, 1.0]); baseZ = z2; }
  zg0 = Math.max(zg0, baseZ + 0.25); ze = Math.max(ze, zg0 + 0.8);
  let ls = 48; if (K.lan_follow && sect !== 'round') { ls = seg; rl = rl * kR; re = Math.max(re * kR, rl + 0.05); }
  turned(S, [[rl + 0.06, baseZ], [rl + 0.06, zg0 - 0.04], [rl, zg0]], lanm, ls);
  if (K.glazing === 'none') turned(S, [[rl, zg0 - 0.05], [rl, ze]], lanm, ls); else turned(S, [[rl - 0.05, zg0], [rl - 0.05, ze]], 'glass', ls);
  if (K.glazing === 'diamond') lattice(S, rl, zg0, ze, 16, (ze - zg0) < 3.4 ? 2 : 3, 0.06, lanm);
  else if (K.glazing === 'grid') gridBars(S, rl, zg0, ze, 14, (ze - zg0) > 2.2 ? 3 : 2, 0.05, lanm);
  else if (K.glazing !== 'none') gridBars(S, rl, zg0, ze, 12, 1, 0.05, lanm);
  const eav = K.roofc !== 'white' ? roofm : lanm;
  hoop(S, rl + 0.01, zg0 - 0.05, 0.1, 0.1, lanm, ls); hoop(S, re - 0.1, ze - 0.06, 0.24, 0.12, eav, ls);
  zt = Math.max(zt, ze + (K.roof === 'flat' ? 0.15 : 0.6)); const power = K.roof === 'cone' ? 0 : 1.0;
  if (K.heli) { zt = Math.max(p.z_top, ze + 0.6); const rh = Math.max(rg * 1.35, re + 1.2); turned(S, [[re, ze - 0.06], [re, ze + 0.25], [0.01, ze + 0.25]], roofm, 48);
    for (let i = 0; i < 8; i++) { const a = (22.5 + 45 * i) * D2R; cylAB(S, [Math.cos(a) * re * 0.8, Math.sin(a) * re * 0.8, ze], [Math.cos(a) * re * 0.8, Math.sin(a) * re * 0.8, zt - 0.15], 0.06, 0.06, 6, roofm); }
    turned(S, [[rh, zt - 0.15], [rh, zt], [0.01, zt], [0.01, zt - 0.15]], roofm, 32); railing(S, rh - 0.05, zt, 0.6, 24, roofm, [1.0]); }
  else if (K.roof === 'flat') { zt = Math.max(p.z_top, ze + 0.15); turned(S, [[re, ze - 0.06], [re, zt], [0.01, zt]], roofm, ls); }
  else if (K.drum) { const rv = 0.5 * rl, zc = ze + 0.45 * (zt - ze); dome(S, re, ze, rv, zc, roofm, power, 64); turned(S, [[rv, zc], [rv, zt - 0.3], [rv * 0.85, zt - 0.12], [rv * 0.4, zt]], roofm, 32); }
  else if (K.roof === 'cone') { const za = p.z_apex || zt; dome(S, re, ze, 0.1, Math.max(za, ze + 0.5), roofm, 0, sect !== 'round' ? seg : 28); }
  else { const rv = 0.2 * rl, zc = zt - 0.3; dome(S, re, ze, rv, Math.max(zc, ze + 0.4), roofm, 1.0, 64); turned(S, [[rv, Math.max(zc, ze + 0.4)], [rv, zt - 0.08], [rv * 0.5, zt]], roofm, 24); }
  let topSolid = zt;
  if (K.ball) { const rb = 0.22, za = p.z_apex, zb = za ? zt - rb : zt + Math.max(0.35, 0.45 * (zf - zt)); cylAB(S, [0, 0, (za || zt) - 0.1], [0, 0, (za || zt) - 0.1 + Math.max(0.1, zb - (za || zt) + 0.1)], 0.05, 0.05, 10, roofm); sphere(S, [0, 0, zb], rb, roofm); topSolid = zb + rb; }
  if (K.chimney) { cylAB(S, [0, 0, zt - 0.15], [0, 0, zt - 0.15 + Math.max(0.3, zf - zt + 0.15)], 0.15, 0.13, 12, roofm); topSolid = Math.max(topSolid, zf); }
  if (K.vane && zf - topSolid > 0.3) vane(S, topSolid - 0.05, zf, 60, 'gold');
}
function buildLighthouse(L){ const S = new Soup(); lighthouse(S, L);
  const K = L.K; if (K.section && K.section !== 'round') { const a = -(K.rot != null ? K.rot : (K.section === 'oct' ? 22.5 : 45)) * D2R, c = Math.cos(a), s = Math.sin(a); S.p = S.p.map(v => [v[0] * c - v[1] * s, v[0] * s + v[1] * c, v[2]]); }
  return S; }

function buildMill(P){ const S = new Soup(); if (P.type === 'P') post(S, P); else tower(S, P); return S; }

/* ---------------- the catalogue ---------------- */
const DATA_URL = (() => { try { return new URL('noctography-foregrounds.json?v=13', document.currentScript && document.currentScript.src || location.href).href; } catch (e) { return 'noctography-foregrounds.json?v=9'; } })();
const BASE = DATA_URL.replace(/[^/]*$/, ''), FG_DIR = '../foregrounds/';
const RANGE = 20000;                 /* metres: as far as Scout draws its own lighthouses */
const SAME = 30;                     /* metres: Scout's own rule for a landmark drawn by hand and its list block beside it */
let dataP = null, DATA = null, failAt = 0;
const KIND = { L: 'Lighthouse', W: 'Windmill' };
/* what a model file holds, from the start of its id */
const MKIND = { cs: 'Castle', ch: 'Church', tw: 'Tower', mn: 'Monument', md: 'Landmark', br: 'Bridge', st: 'Standing stones', ua: 'Lighthouse', tr: 'Tree', nb: 'Sea stack', na: 'Coastal rock', dm: 'Dam', wm: 'Windmill' };
let gen = 0;                         /* goes up each time a model file arrives, so the scene is rebuilt with it */
const FILES = new Map();
function index(j){
  const all = [];
  for (const e of j.L || []) all.push({ k: 'L', id: e.i, name: e.n, area: e.a || '', lat: e.la, lon: e.lo, h: e.h, e });
  for (const e of j.W || []) all.push({ k: 'W', id: e.i, name: e.n, area: e.a || '', lat: e.la, lon: e.lo, h: e.h, e });
  for (const e of j.M || []) all.push({ k: 'M', id: e.i, name: e.n, area: e.a || '', lat: e.la, lon: e.lo, h: e.h, e, label: e.lb || MKIND[e.i.slice(0, 2)] || 'Landmark' });
  /* lighthouses beyond the UK (X): only their names and places are here; their numbers are in area files (cat) */
  for (const x of j.X || []) all.push({ k: 'L', id: x[0], name: x[1], area: x[2] || '', lat: x[3], lon: x[4], h: x[5], e: null, cat: x[6] });
  /* rg: a model that is photographed from far off (an observatory dome with the Moon behind it) says how far away it is still drawn */
  for (const m of all) { m.key = norm(m.name); m.range = m.k === 'M' ? (m.e.rg > 0 ? Math.min(RANGE, m.e.rg) : Math.max(2500, Math.min(RANGE, m.h * 120))) : RANGE; }
  return { v: j.v, all };
}
/* the data file is asked for once, the first time anything needs it. If it cannot be had, it is not asked for again for a minute */
function load(){
  if (dataP) return dataP;
  if (Date.now() - failAt < 60000) return Promise.resolve(null);
  const lost = () => { dataP = null; failAt = Date.now(); return null; };
  return dataP = fetch(NF.url || DATA_URL).then(r => r.ok ? r.json() : null).then(j => { if (!j) return lost(); DATA = index(j); return DATA; }).catch(lost);
}
function metres(lat0, lon0, lat, lon){ return Math.hypot((lat - lat0) * 111320, (lon - lon0) * 111320 * Math.cos(lat0 * D2R)); }
/* An area file (foregrounds/cat_<lat>_<lon>.json, 30 degrees of latitude by 45 of longitude) holds the numbers of the lighthouses in it beyond the UK.
   It is fetched the first time one of them is in range; until it has come, they are left out, and when it comes the scene is
   rebuilt (gen). If it cannot be had, it is asked for again after a minute */
const CATS = new Map();
function catOf(m){
  if (m.e || !m.cat) return m.e;
  if (!CATS.has(m.cat)) {
    const name = m.cat, c = {};
    const drop = () => setTimeout(() => CATS.delete(name), 60000);
    c.p = fetch(BASE + FG_DIR + name + '?v=3').then(r => r.ok ? r.json() : null).then(j => {
      if (!j) { drop(); return; }
      const by = new Map(DATA.all.filter(x => x.cat === name).map(x => [x.id, x]));
      for (const e of j) { const x = by.get(e.i); if (x) x.e = e; }
      gen++; repaint();
    }).catch(drop);
    CATS.set(name, c);
  }
  return null;
}
async function ready(m){ if (m.e) return true; catOf(m); const c = CATS.get(m.cat); if (c) await c.p; return !!m.e; }
function near(lat, lon, rMax){ return DATA ? DATA.all.filter(m => metres(lat, lon, m.lat, m.lon) <= Math.min(rMax, m.range) && (m.e || catOf(m))) : []; }
/* how far round its middle a model stands on the ground */
function footprint(m){ const e = m.e; if (m.k === 'M') return 0; return m.k === 'L' ? e.p.profile[0][1] + 0.5 : e.type === 'P' ? Math.max(e.buck.w * 0.9, (e.base && e.base.r) || 0) + 0.5 : e.tower.r0 + 0.5; }
function soupOf(m){ return m.soup || (m.soup = m.k === 'L' ? buildLighthouse(m.e) : buildMill(m.e)); }
/* a model file: positions packed as 16-bit steps over the model's box, a colour a vertex, triangles. Model files come in bundles,
   one for each area about 110 km by 100 km (foregrounds/fg_<lat>_<lon>.bin); a bundle is fetched once, the first time a model in it is in range */
const BUNDLES = new Map();
/* While the phone is the view (Live and VR) or data saver is on, Scout holds the layer (NF.setHold): a bundle is
   used only if the app already keeps it (the service worker's store), and the rest wait until the hold lifts */
function keptOnly(url){
  try { if (!self.caches) return Promise.resolve(null); return caches.match(new URL(url, location.href).href).then(r => r ? r.arrayBuffer() : null).catch(() => null); }
  catch (e) { return Promise.resolve(null); }
}
function bundle(name){
  let b = BUNDLES.get(name); if (b) return b;
  const url = BASE + FG_DIR + name + '?v=3';
  BUNDLES.set(name, b = { buf: null, held: !!(window.NoctoForegrounds && window.NoctoForegrounds.hold) });
  (b.held ? keptOnly(url) : fetch(url).then(r => r.ok ? r.arrayBuffer() : null)).then(buf => { if (buf) { b.buf = buf; b.held = false; gen++; repaint(); } }).catch(() => {});
  return b;
}
function setHold(on){
  const NFo = window.NoctoForegrounds; if (!NFo || NFo.hold === !!on) return;
  NFo.hold = !!on;
  if (!on) { for (const [k, b] of BUNDLES) if (b.held && !b.buf) BUNDLES.delete(k); gen++; repaint(); }
}
function fileOf(m){
  let f = FILES.get(m.id); if (f) return f;
  const b = bundle(m.e.bf); if (!b.buf) return null;
  const buf = b.buf.slice(m.e.bo, m.e.bo + m.e.b), dv = new DataView(buf), hl = dv.getUint32(0, true), H = JSON.parse(new TextDecoder().decode(new Uint8Array(buf, 4, hl)));
  let o = 4 + hl; const q = new Uint16Array(buf.slice(o, o + H.nv * 6)); o += H.nv * 6;
  const col = new Uint8Array(buf, o, H.nv * 3); o += H.nv * 3; o += (4 - o % 4) % 4;
  const idx = H.i32 ? new Uint32Array(buf, o, H.nt * 3) : new Uint16Array(buf, o, H.nt * 3), pos = new Float32Array(H.nv * 3);
  for (let i = 0; i < H.nv; i++) for (let a = 0; a < 3; a++) pos[i * 3 + a] = H.lo[a] + q[i * 3 + a] * H.step[a];
  FILES.set(m.id, f = { pos, col, idx, nt: H.nt });
  return f;
}
/* a point the given number of metres east and north of a model's origin */
function offset(m, x, y){ return { lat: m.lat + y / 111320, lon: m.lon + x / (111320 * Math.cos(m.lat * D2R)) }; }
/* the ground a model stands on, from Scout: at its origin, or for a model file at the reference point beside it that was on my own ground */
function standOn(sc, m){
  if (m.k === 'M') {
    if (m.e.sea) return 0;
    /* a model with its own height above sea level (z0: a dam, measured on the laser survey) stands at that height, moved by
       however much Scout's ground differs from the survey's at a few points of bare ground round it (g0) */
    if (m.e.z0 != null) {
      const d = [];
      for (const p of m.e.g0 || []) { const q = offset(m, p[0], p[1]), g = sc.groundAt(q.lat, q.lon); if (g != null && g === g) d.push(g - p[2]); }
      d.sort((a, b) => a - b); const n = d.length, k = !n ? 0 : n % 2 ? d[n >> 1] : (d[n / 2 - 1] + d[n / 2]) / 2;
      return m.e.z0 + Math.max(-30, Math.min(30, k));
    }
    const r = offset(m, m.e.ref[0], m.e.ref[1]); return sc.groundAt(r.lat, r.lon);
  }
  return sc.groundAt(m.lat, m.lon);
}
/* how far a model file reaches from its origin: for a windmill, its sails */
function reach(m){ let r = 0; for (const p of m.e.fp) for (const q of p) r = Math.max(r, Math.hypot(q[0], q[1])); return r; }
function inPoly(p, x, y){ let c = false; for (let i = 0, j = p.length - 1; i < p.length; j = i++) { const a = p[i], b = p[j]; if ((a[1] > y) !== (b[1] > y) && x < (b[0] - a[0]) * (y - a[1]) / (b[1] - a[1]) + a[0]) c = !c; } return c; }

/* ---------------- 1. Scout's own copy of each model is taken out ----------------
   Each model in range is handed to Scout as the outline of a landmark drawn by hand, a centimetre high. Scout
   already knows what to do with one of those: its surface model is cut down to the bare ground inside the
   outline, a map building under it is dropped, and a lighthouse on Scout's own list within 30 m of it is not
   drawn. fgH carries the model's real height for the Find shot panel, and thin the reach of a windmill's sails. */
function circle(lat, lon, r, n){ const pts = new Float64Array(n * 2), cl = Math.cos(lat * D2R);
  for (let i = 0; i < n; i++) { const a = i / n * 2 * Math.PI; pts[i * 2] = lon + r * Math.sin(a) / (111320 * cl); pts[i * 2 + 1] = lat + r * Math.cos(a) / 111320; } return pts; }
async function structures(o, list){
  if (!NF.on) return list;
  const D = await load(); if (!D) return list;
  /* a landmark Scout already draws by hand is dropped where a model now stands: all of its parts, once any part lies within
     30 m of the model or inside the model's own reach (the Opera House shells spread 90 m from its middle) */
  const mine = q => q.hand && !q.fg && q.c && D.all.some(m => Math.abs(m.lat - q.c[1]) < 0.003 && metres(m.lat, m.lon, q.c[1], q.c[0]) < Math.max(SAME, m.k === 'M' && m.e && m.e.fp ? reach(m) : 0));
  const gone = new Set(list.filter(mine).map(q => q.hand));
  const out = gone.size ? list.filter(q => !(q.hand && !q.fg && gone.has(q.hand))) : list.slice();
  for (const m of D.all) { const d = metres(o.lat, o.lon, m.lat, m.lon); if (d > Math.min(o.rMax, m.range)) continue;
    if (!m.e && !(await ready(m))) continue;
    if (m.k === 'M') {
      /* a model file's footprint: one outline a piece, in metres from its origin */
      const cl = Math.cos(m.lat * D2R);
      /* cf (a dam): Scout's surface is cut to the bare ground inside the whole outline, as for any model, and goes down out of
         sight (sink) only inside cf, 3 m in from the edge, where the model's own ground covers it */
      const put = (p, sink) => { const pts = new Float64Array(p.length * 2); p.forEach((q, i) => { pts[i * 2] = m.lon + q[0] / (111320 * cl); pts[i * 2 + 1] = m.lat + q[1] / 111320; });
        out.push({ h: 0.01, mh: 0, pts, c: [m.lon, m.lat], d, taper: 1, roof: { shape: 'flat', rh: 0 }, hand: 'model ' + m.name, fg: m.id, fgH: m.h, thin: m.id.slice(0, 3) === 'wm-' ? reach(m) + 1.5 : 0, sink }); };
      if (m.e.cf) { for (const p of m.e.fp) put(p, undefined); for (const p of m.e.cf) put(p, m.e.sink); }
      else for (const p of m.e.fp) put(p, m.e.sink);
      /* cu: the outlines of the map's own buildings that the model stands in for, each a little wider than the map has it. Where
         the map's outline is bigger than the model's, or stands a few metres off it, the part outside the model's outline was
         left standing: a strip a cell or two wide, which Scout drew as spikes (beside the access towers of the MAGIC telescopes,
         22 December 2026). They are cut with the model's own outline; fp alone still says where the model itself stands */
      if (m.e.cu) for (const p of m.e.cu) put(p, undefined);
      continue;
    }
    /* thin: the radius of a windmill's sails. Scout HD cuts the thin lump the survey made of the real sails inside it.
       tower: a lighthouse abroad, built from a description; Scout HD clears the map's building round it as well (21 December 2026) */
    out.push({ h: 0.01, mh: 0, pts: circle(m.lat, m.lon, footprint(m), 16), c: [m.lon, m.lat], d, taper: 1, roof: { shape: 'flat', rh: 0 }, hand: 'model ' + m.name, fg: m.id, fgH: m.h,
      thin: m.k === 'W' && m.e.sails ? m.e.sails.R + 1.5 : 0, tower: m.id.slice(0, 3) === 'lw-' ? 1 : 0 }); }
  return out;
}

/* ---------------- 2. the models, as one more ring that Scout draws ----------------
   Scout draws its ground as rings of mesh, each with a texture, and casts shadows from them. The models in
   range go in as one more ring at the end of the list: a triangle soup standing on Scout's bare ground, with
   a strip of paint colours as its texture. So they get the same sun, moon, shadows, haze and night vision
   as everything else, and Scout's shader is not changed. */
function bearingDist(lat0, lon0, lat, lon){
  const p1 = lat0 * D2R, p2 = lat * D2R, dl = (lon - lon0) * D2R;
  const y = Math.sin(dl) * Math.cos(p2), x = Math.cos(p1) * Math.sin(p2) - Math.sin(p1) * Math.cos(p2) * Math.cos(dl);
  const a = Math.sin((p2 - p1) / 2) ** 2 + Math.cos(p1) * Math.cos(p2) * Math.sin(dl / 2) ** 2;
  return { br: Math.atan2(y, x), d: 2 * 6371000 * Math.asin(Math.sqrt(Math.min(1, a))) };
}
/* a model that brings its own ground (fe: a dam, with a strip of bare ground round the wall) is eased into Scout's ground at its edge:
   within fe metres of its outline each point's height goes over to Scout's own bare ground, a little under it at the very edge so
   that Scout's surface laps over the seam. Without it, where Scout's ground is smoothed more than the survey's (the river below a
   dam), a step of Scout's ground showed beside the model, and elsewhere the model's edge stood above the hillside */
function feather(sc, m, F, g0){
  const P = F.pos, n = P.length / 3, Z = new Float32Array(n), fe = m.e.fe, polys = m.e.fp, cl = Math.cos(m.lat * D2R);
  for (let v = 0; v < n; v++) {
    const x = P[v * 3], y = P[v * 3 + 1]; let d = 1e9;
    for (const p of polys) for (let i = 0, j = p.length - 1; i < p.length; j = i++) {
      const ax = p[j][0], ay = p[j][1], bx = p[i][0] - ax, by = p[i][1] - ay, L = bx * bx + by * by;
      const s = L > 0 ? Math.max(0, Math.min(1, ((x - ax) * bx + (y - ay) * by) / L)) : 0; d = Math.min(d, Math.hypot(x - ax - s * bx, y - ay - s * by)); }
    Z[v] = P[v * 3 + 2];
    if (d >= fe) continue;
    const g = sc.groundAt(m.lat + y / 111320, m.lon + x / (111320 * cl)); if (g == null || g !== g) continue;
    const w = 1 - d / fe, tz = g - g0 - 0.2 * w; Z[v] = Z[v] + (tz - Z[v]) * w;
  }
  return Z;
}
function meshFor(sc, placed){
  let nt = 0; for (const q of placed) nt += q.m.k === 'M' ? q.f.nt : soupOf(q.m).m.length;
  const pos = new Float32Array(nt * 9), uv = new Float32Array(nt * 6), nrm = new Float32Array(nt * 9); let o = 0;
  /* the colours, as a strip one texel each: paint colours first, then each new colour a model file brings, to 6 bits a channel */
  /* once the strip is full (4096 colours), a new colour takes the nearest one already in it */
  const pal = [], seen = new Map(), slot = (r, g, b) => { const k = ((r >> 2) << 12) | ((g >> 2) << 6) | (b >> 2); let i = seen.get(k);
    if (i === undefined) { if (pal.length < 4096) { i = pal.length; pal.push([r, g, b]); } else { let best = 1e9; for (let j = 0; j < pal.length; j++) { const p = pal[j], d = (p[0] - r) ** 2 + (p[1] - g) ** 2 + (p[2] - b) ** 2; if (d < best) { best = d; i = j; } } } seen.set(k, i); } return i; };
  const pk = PK.map(k => slot(PAL[k][0], PAL[k][1], PAL[k][2])), cu = [];
  const tri = (ax, ay, az, bx, by, bz, cx, cy, cz, ia, ib, ic) => {
    let nx = (by - ay) * (cz - az) - (bz - az) * (cy - ay), ny = (bz - az) * (cx - ax) - (bx - ax) * (cz - az), nz = (bx - ax) * (cy - ay) - (by - ay) * (cx - ax); const nl = Math.hypot(nx, ny, nz) || 1; nx /= nl; ny /= nl; nz /= nl;
    pos.set([ax, ay, az, bx, by, bz, cx, cy, cz], o * 9); nrm.set([nx, ny, nz, nx, ny, nz, nx, ny, nz], o * 9); cu.push(ia, ib, ic); o++;
  };
  for (const q of placed) {
    const m = q.m, sea = m.k === 'L' && m.e.p.sea;
    const rot = m.k === 'W' ? -NF.facing * D2R : 0, cr = Math.cos(rot), sr = Math.sin(rot);
    const bd = bearingDist(sc.lat, sc.lon, m.lat, m.lon);
    /* a tower standing in the sea is modelled in metres above Ordnance Datum; everything else stands on the ground under it */
    const ox = bd.d * Math.sin(bd.br), oy = bd.d * Math.cos(bd.br), oz = (sea ? 0 : q.g) - bd.d * bd.d / (2 * R_EFF);
    if (m.k === 'M') {
      const F = q.f, P = F.pos, C = F.col, I = F.idx, Z = m.e.fe ? feather(sc, m, F, q.g) : null;
      /* one colour a triangle, the mean of its corners: the colours are looked up in a strip, so a triangle whose corners had
         different colours ran through every colour that lay between them in the strip, in bands (green rings on a dam's wall) */
      const z = v => Z ? Z[v] : P[v * 3 + 2];
      for (let t = 0; t < F.nt; t++) { const a = I[t * 3], b = I[t * 3 + 1], c = I[t * 3 + 2];
        const k = slot((C[a * 3] + C[b * 3] + C[c * 3]) / 3 | 0, (C[a * 3 + 1] + C[b * 3 + 1] + C[c * 3 + 1]) / 3 | 0, (C[a * 3 + 2] + C[b * 3 + 2] + C[c * 3 + 2]) / 3 | 0);
        tri(ox + P[a * 3], oy + P[a * 3 + 1], oz + z(a), ox + P[b * 3], oy + P[b * 3 + 1], oz + z(b), ox + P[c * 3], oy + P[c * 3 + 1], oz + z(c), k, k, k); }
      continue;
    }
    const S = soupOf(m);
    for (let t = 0; t < S.m.length; t++) {
      const k = PK.indexOf(S.m[t]), u = pk[k < 0 ? 0 : k];
      const a = S.p[t * 3], b = S.p[t * 3 + 1], c = S.p[t * 3 + 2];
      tri(ox + a[0] * cr - a[1] * sr, oy + a[0] * sr + a[1] * cr, oz + a[2], ox + b[0] * cr - b[1] * sr, oy + b[0] * sr + b[1] * cr, oz + b[2], ox + c[0] * cr - c[1] * sr, oy + c[0] * sr + c[1] * cr, oz + c[2], u, u, u);
    }
  }
  const n = Math.min(pal.length, 4096); for (let i = 0; i < cu.length; i++) { uv[i * 2] = (Math.min(cu[i], n - 1) + 0.5) / n; uv[i * 2 + 1] = 0.5; }
  return { pos, uv, nrm, count: nt * 3, pal: pal.slice(0, n) };
}
function drop(sc, ring){
  const i = sc.rings.indexOf(ring); if (i >= 0) sc.rings.splice(i, 1);
  const gl = sc.G && !sc.lost && sc.G.gl; if (!gl || !ring.gpu) return;
  [ring.gpu.pos, ring.gpu.uv, ring.gpu.nrm, ring.gpu.can, ring.gpu.idx].forEach(b => b && gl.deleteBuffer(b)); if (ring.tex && ring.tex.tex) gl.deleteTexture(ring.tex.tex);
}
function repaint(){ const s = window.__scout; if (s && typeof s.dirty === 'function') s.dirty(); }
/* Called by the scene before each frame. Nearly always it finds nothing has changed and returns at once. The
   models are rebuilt only when the scene has moved, or the ground under one of them has changed (the fine
   survey arriving, for one), or the sails have been turned. */
function sync(sc){
  if (!sc || !sc.G || sc.lost || sc.lat == null) return;
  const st = sc.__fg || (sc.__fg = { key: '', ring: null, seen: -1 });
  const has = !!st.ring && sc.rings.indexOf(st.ring) >= 0;
  if (!NF.on) { if (has) { drop(sc, st.ring); st.ring = null; st.key = ''; sc.version++; } return; }
  if (!DATA) { if (!dataP && Date.now() - failAt >= 60000) load().then(d => { if (d) repaint(); }); return; }
  /* nothing has moved since the last look, and the ring is where it was left (or there was nothing to draw) */
  if (st.seen === sc.version && st.facing === NF.facing && st.gen === gen && (has || !st.count)) return;
  /* not until every ring of the ground is in: a first load fills its list ring by ring */
  const want = sc.plan && sc.plan.rings ? sc.plan.rings.length : 0, got = sc.rings.filter(x => x && !x.__fg).length;
  if (!want || got < want) return;
  const placed = []; let key = sc.lat.toFixed(5) + ',' + sc.lon.toFixed(5) + '|' + NF.facing;
  for (const m of near(sc.lat, sc.lon, RANGE)) {
    const f = m.k === 'M' ? fileOf(m) : null; if (m.k === 'M' && !f) continue;
    const g = standOn(sc, m); if (g == null || g !== g) continue; placed.push({ m, g, f }); key += '|' + m.id + ':' + g.toFixed(1); }
  st.seen = sc.version; st.facing = NF.facing; st.gen = gen;
  if (has && key === st.key) return;
  const had = !!st.ring;
  if (st.ring) drop(sc, st.ring);
  /* the triangles of models that are no longer in range are let go */
  for (const m of st.was || []) if (!placed.some(q => q.m === m)) m.soup = null;
  st.ring = null; st.key = key; st.count = placed.length; st.was = placed.map(q => q.m);
  if (placed.length) {
    const gl = sc.G.gl, m = meshFor(sc, placed);
    const buf = (d, t) => { const b = gl.createBuffer(); gl.bindBuffer(t || gl.ARRAY_BUFFER, b); gl.bufferData(t || gl.ARRAY_BUFFER, d, gl.STATIC_DRAW); return b; };
    const idx = new Uint32Array(m.count); for (let i = 0; i < m.count; i++) idx[i] = i;
    const tex = gl.createTexture(); gl.bindTexture(gl.TEXTURE_2D, tex);
    const px = new Uint8Array(m.pal.length * 4); m.pal.forEach((c, i) => { px.set(c, i * 4); px[i * 4 + 3] = 255; });
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, m.pal.length, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, px);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    /* 'can' at (0, 0): not tree canopy and not a map block, so the paint colour is used as it is. data with no
       width: Scout's ground lookups pass over this ring */
    st.ring = { __fg: true, r: { z: 0, x0: 0, y0: 0, f: 1 }, data: { W: 0, heights: [] }, gpu: { pos: buf(m.pos), uv: buf(m.uv), nrm: buf(m.nrm), can: buf(new Float32Array(m.count * 2)), idx: buf(idx, gl.ELEMENT_ARRAY_BUFFER), count: m.count },
      bgpu: null, tex: { tex }, box: null, dirty: false, mipAt: 0 };
    sc.rings.push(st.ring);
  }
  /* the shadow maps are redrawn when the scene's version moves on */
  if (had || st.ring) sc.version++;
  st.seen = sc.version;
}
/* the top of a model standing at a spot, in metres above sea level, or null: for the pin's read-out */
function topAt(sc, lat, lon){
  if (!DATA || !NF.on || !sc) return null;
  for (const m of DATA.all) {
    if (Math.abs(m.lat - lat) > 0.02 || !m.e) continue;
    if (m.k === 'M') { const x = (lon - m.lon) * 111320 * Math.cos(m.lat * D2R), y = (lat - m.lat) * 111320; if (Math.hypot(x, y) > 12 && !m.e.fp.some(p => inPoly(p, x, y))) continue; const g = standOn(sc, m); return g == null ? null : g + m.e.t; }
    if (metres(lat, lon, m.lat, m.lon) > footprint(m) + 2) continue; const g = sc.groundAt ? sc.groundAt(m.lat, m.lon) : null; return g == null ? null : (m.k === 'L' && m.e.p.sea ? 0 : g) + m.h; }
  return null;
}

/* the ground the model at a spot stands on, in metres above sea level, or null: Shotfinder's subject stands on it. The ground
   at the pin itself can be wrong under a building: where the survey's bare ground still has the building in it (the dome of the
   Gran Telescopio Canarias, a cone 37 m high), the pin's ground was the top of the dome, and the height offered was added to that
   (22 December 2026). Whatever height Shotfinder then uses, the top comes out where the model's top is drawn */
function baseAt(sc, lat, lon){
  if (!DATA || !NF.on || !sc) return null;
  for (const m of DATA.all) {
    if (Math.abs(m.lat - lat) > 0.02 || !m.e) continue;
    if (m.k === 'M') { const x = (lon - m.lon) * 111320 * Math.cos(m.lat * D2R), y = (lat - m.lat) * 111320; if (Math.hypot(x, y) > 12 && !m.e.fp.some(p => inPoly(p, x, y))) continue; const g = standOn(sc, m); return g == null || !(g === g) ? null : g + m.e.t - m.h; }
    if (metres(lat, lon, m.lat, m.lon) > footprint(m) + 2) continue; const g = sc.groundAt ? sc.groundAt(m.lat, m.lon) : null; return g == null || !(g === g) ? null : (m.k === 'L' && m.e.p.sea ? 0 : g); }
  return null;
}

/* ---------------- 3. the search box ----------------
   The place search knows towns and viewpoints, and drops towers and lighthouses on purpose. The models are
   looked up here by name, so a search for one finds it. Every word typed has to be in the name. */
function norm(s){ return String(s || '').replace(/['\u2019]/g, '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, ' ').trim(); }
/* Places worth pointing a camera at that have no model (yet): the 12,303 of the candidate list, from lighthouses to mountains,
   with a kind, the place and the country. Fetched once, the first time someone searches. A place found this way opens like a
   model: the pin on it, and a spot with a clear view of it (subj) */
const PLACES_URL = BASE + 'noctography-places.json?v=4';
const PKIND = { L: ['Lighthouse', 20], C: ['Castle', 25], H: ['Church', 35], T: ['Temple', 25], W: ['Tower', 50], M: ['Monument', 25], B: ['Bridge', 40],
  D: ['Landmark', 60], I: ['Windmill', 15], A: ['Ancient site', 5], N: ['Natural feature', 120], U: ['Hut', 6], R: ['Tree', 12] };
let placesP = null, placesFail = 0;
function places(){
  if (placesP) return placesP;
  if (Date.now() - placesFail < 60000) return Promise.resolve(null);
  return placesP = fetch(NF.placesUrl || PLACES_URL).then(r => r.ok ? r.json() : null).then(j => {
    if (!j || !j.p) throw new Error('no places');
    return j.p.map(p => ({ name: p[0], lat: p[1], lon: p[2], k: p[3], cc: j.cn[p[4]] || p[4], pl: p[5], h: p[6] || PKIND[p[3]][1], hk: p[6] > 0, key: norm(p[0]) }));
  }).catch(() => { placesP = null; placesFail = Date.now(); return null; });
}
/* What Scout knows stands at a spot, and how tall, for Shotfinder's pin: the model the spot is on (inside a building model's
   outline or within 15 m of its middle; within 30 m of a lighthouse or a windmill, Scout's own rule for the same landmark), or
   else a place of the candidate list with a recorded height within 60 m. { name, label, h in metres, est, fg or subj, d } or null.
   A place whose height is only the usual one for its kind (a lighthouse 20 m, a castle 25 m) is never offered: that is not a
   known height (21 December 2026) */
async function at(lat, lon){
  if (!NF.on || !(lat === lat) || !(lon === lon)) return null;
  const D = await load(); let best = null;
  if (D) for (const m of D.all) {
    if (Math.abs(m.lat - lat) > 0.03 || !(m.h > 0)) continue;
    const d = metres(lat, lon, m.lat, m.lon); let on = false;
    if (m.k === 'M') { if (!m.e) continue; const x = (lon - m.lon) * 111320 * Math.cos(m.lat * D2R), y = (lat - m.lat) * 111320; on = d <= 15 || (m.e.fp || []).some(p => inPoly(p, x, y)); }
    else on = d <= SAME;
    if (on && (!best || d < best.d)) best = { name: m.name, label: m.label || KIND[m.k], h: m.h, est: !!(m.e && m.e.est === 1), fg: m.id, d };
  }
  if (best) return best;
  const P = await places(); if (!P) return null;
  for (const p of P) {
    if (!p.hk || Math.abs(p.lat - lat) > 0.001) continue;
    const d = metres(lat, lon, p.lat, p.lon);
    if (d <= 60 && (!best || d < best.d)) best = { name: p.name, label: PKIND[p.k][0], h: p.h, est: false, subj: 1, d };
  }
  return best;
}
const rankOf = (key, want) => key === want ? 0 : key.indexOf(want) === 0 ? 1 : key.indexOf(' ' + want) >= 0 ? 2 : 3;
async function search(q, n){
  const want = norm(q); if (want.length < 3 || !NF.on) return [];
  n = n || 4;
  const D = await load(), words = want.split(' '), hits = [];
  /* hs: 1 on a model file: one of a group (each of Velika Planina's herdsmen's huts has its own model, so each stands on its own ground), left out of
     the search so that the group's own entry comes up instead. (A world lighthouse's hs is something else, where its height came
     from; until 21 December 2026 that hid every one whose area file had loaded) */
  if (D) for (const m of D.all) { if (m.k === 'M' && m.e && m.e.hs === 1) continue; if (!words.every(w => m.key.indexOf(w) >= 0)) continue; hits.push({ m, rank: rankOf(m.key, want) }); }
  hits.sort((a, b) => a.rank - b.rank || a.m.name.length - b.m.name.length || (a.m.name < b.m.name ? -1 : 1));
  const out = hits.slice(0, n).map(({ m }) => ({ name: m.name, sub: (m.label || KIND[m.k]) + (m.area ? ', ' + m.area : ''), lat: m.lat, lon: m.lon, fg: m.id, h: m.h }));
  if (out.length >= n) return out;
  /* then the places with no model, leaving out any within 150 m of a model already found or in the catalogue */
  const P = await places(); if (!P) return out;
  const ph = [];
  for (const p of P) { if (!words.every(w => p.key.indexOf(w) >= 0)) continue; ph.push({ p, rank: rankOf(p.key, want) }); }
  ph.sort((a, b) => a.rank - b.rank || a.p.name.length - b.p.name.length || (a.p.name < b.p.name ? -1 : 1));
  for (const { p } of ph) {
    if (out.length >= n) break;
    if (D && D.all.some(m => Math.abs(m.lat - p.lat) < 0.002 && metres(p.lat, p.lon, m.lat, m.lon) < 150)) continue;
    out.push({ name: p.name, sub: PKIND[p.k][0] + ', ' + (p.pl && p.pl !== p.cc ? p.pl + ', ' : '') + p.cc, lat: p.lat, lon: p.lon, subj: 1, h: p.h });
  }
  return out;
}
/* where to stand for a first look at a model picked from the search: a few of its heights to the north of it
   (to the south, below the equator), so that Scout's opening view, which faces the Milky Way's side, has it in frame */
/* a spot to stand with a good view of a model or a place: 48 directions round it and a ladder of distances (from about 40 m out to
   nine times its height, 1.2 km at most) are scored against Scout's own heights, and the best wins. A spot must be open ground
   (nothing standing on it, and not water). Its score is how much of the subject shows from an eye 1.7 m up, how large it stands, whether
   the eye looks down on it or is hemmed in, and the night sky's side (north of it; south below the equator). Returns null if the place
   first opened (from) is as good as the best, within a small margin, or nothing shows a fifth of the subject.
   Until 21 December 2026 this took the first of 48 spots from which two thirds of the height could be seen, and stayed put when
   none passed: in a city none did, and 57 of 207 famous places opened looking at a wall */
/* the tops of the trees Scout draws one by one near the eye (they are not in its surface, which is cut to the ground under a
   wood), on the grid of its nearest ring, so that a clear view is not one straight into a wood */
function treeTops(sc){
  const x = sc.rings && sc.rings[0], T = x && x.data && x.data.trees; if (!T || !T.length || !x.r) return null;
  const r = x.r, W = x.data.W, top = new Float32Array(W * W).fill(-1e9), mpp = r.mPerPx || 1;
  for (let t = 0; t < T.length; t += 6) { const px = T[t], py = T[t + 1], zt = T[t + 5] + T[t + 2], rad = Math.max(1, Math.ceil(Math.max(1.5, T[t + 2] * 0.3) / mpp));
    for (let j = Math.max(0, Math.floor(py) - rad); j <= Math.min(W - 1, Math.floor(py) + rad); j++) for (let i = Math.max(0, Math.floor(px) - rad); i <= Math.min(W - 1, Math.floor(px) + rad); i++) if (top[j * W + i] < zt) top[j * W + i] = zt; }
  const n = Math.pow(2, r.z);
  return (lat, lon) => { const fx = ((lon + 180) / 360 * n - r.x0) * 256, s = Math.sin(lat * D2R), fy = ((0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI)) * n - r.y0) * 256;
    if (fx < 0 || fy < 0 || fx >= W || fy >= W) return -1e9; return top[Math.floor(fy) * W + Math.floor(fx)]; };
}
/* whether a place is inside the part of Scout's nearest ring that holds its detailed surface (45 pixels in from the edge, where it
   eases into the coarser ground beyond, which has no buildings) */
function ringHas(sc){
  const x = sc.rings && sc.rings[0]; if (!x || !x.r || !x.data) return null;
  const r = x.r, W = x.data.W, n = Math.pow(2, r.z);
  return (lat, lon) => { const fx = ((lon + 180) / 360 * n - r.x0) * 256, s = Math.sin(lat * D2R), fy = ((0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI)) * n - r.y0) * 256;
    return fx >= 45 && fy >= 45 && fx < W - 45 && fy < W - 45; };
}
/* what Scout's nearest ring holds at a place (5 and 6: bare rock), or null where it has no such grid */
function kindAt(sc){
  const x = sc.rings && sc.rings[0], K = x && x.data && x.data.kind; if (!K || !x.r) return null;
  const r = x.r, W = x.data.W, n = Math.pow(2, r.z);
  return (lat, lon) => { const fx = ((lon + 180) / 360 * n - r.x0) * 256, s = Math.sin(lat * D2R), fy = ((0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI)) * n - r.y0) * 256;
    return fx < 0 || fy < 0 || fx >= W || fy >= W ? 0 : K[Math.floor(fy) * W + Math.floor(fx)]; };
}
/* the height of a place with none on the list: what Scout's surface holds over it, within 20 m of its point */
function topFrom(sc, r, g0){
  let hi = 0; const cl = Math.cos(r.lat * D2R);
  for (let j = -2; j <= 2; j++) for (let i = -2; i <= 2; i++) { const q = sc.heightAt(r.lat + j * 10 / 111320, r.lon + i * 10 / (111320 * cl)); if (q != null && q === q && q - g0 > hi) hi = q - g0; }
  return hi >= 4 ? Math.min(hi, 400) : 10;
}
function clearSpot(sc, r, from, settled){
  if (!sc || !sc.heightAt || !sc.groundAt) return null;
  const g0 = sc.groundAt(r.lat, r.lon); if (g0 == null || g0 !== g0) return null;
  /* the model's own ground and height (a dam's foot, not the top of the wall where its origin is); vw: the side to see it from
     (a dam's downstream face), which scores highest */
  const mm0 = DATA && DATA.all.find(x => x.id === r.fg && x.e); if (mm0 && mm0.e.st) return null;
  const mm = mm0, isM = mm && mm.k === 'M', cl = Math.cos(r.lat * D2R), ns = mm && mm.e.vw != null ? mm.e.vw : r.lat >= 0 ? 0 : 180;
  const b0 = isM ? standOn(sc, mm) : g0, base = b0 == null || b0 !== b0 ? g0 : b0;
  const at = (b, d) => ({ lat: r.lat + d * Math.cos(b * D2R) / 111320, lon: r.lon + d * Math.sin(b * D2R) / (111320 * cl) });
  const hAt = (la, lo) => { const v = sc.heightAt(la, lo); return v == null || v !== v ? -1e9 : v; };
  const top = isM ? mm.e.t : r.h || topFrom(sc, r, g0);
  const TT = treeTops(sc), tree = (la, lo) => TT ? TT(la, lo) : -1e9;
  const keep0 = Math.max(15, footprintR(r) + 5), selfMax = mm ? keep0 : Math.max(30, Math.min(150, top * 1.5)), wide = Math.max(3, Math.min(30, mm ? keep0 * 0.5 : top * 0.2));
  /* how much of the subject shows from a spot, 0 to 1, along one line to it. Everything between the eye and the subject's own
     near side is taken as standing in the way; the near side is where Scout's surface comes down to the ground on the way out
     from its point (a model has its own outline), so a large building's own walls do not count against it */
  const show = (p, ez, q) => {
    const D = metres(p.lat, p.lon, q.lat, q.lon); if (D < 20) return 0;
    let edge = keep0;
    if (!mm) { let seen = false, gap = 0; for (let s = 0; s <= Math.min(selfMax, D - 12); s += 3) { const f = 1 - s / D, la = p.lat + (q.lat - p.lat) * f, lo = p.lon + (q.lon - p.lon) * f, g = sc.groundAt(la, lo), up = g != null && g === g && hAt(la, lo) - g > 2.5;
        if (up) { seen = true; gap = 0; edge = Math.max(edge, s + 3); } else if (seen) { gap += 3; if (gap >= 9) break; } else if (s > 40) break; } }
    let m = -1e9; const end = D - edge;
    for (let s = 3; s < end; s += 3) { const f = s / D, la = p.lat + (q.lat - p.lat) * f, lo = p.lon + (q.lon - p.lon) * f, hh = Math.max(hAt(la, lo), tree(la, lo)); if (hh < -1e8) continue; const k = (hh - ez) / s; if (k > m) m = k; }
    return m < -1e8 ? 1 : Math.max(0, Math.min(1, (base + top - (ez + m * D)) / top));
  };
  /* where the eye can stand, and how high: open ground, or bare rock that is about level (a slickrock bench stands above the bare-ground
     model, and Scout stands you on it); never a roof, a tree or water */
  const KK = kindAt(sc);
  const stand = p => {
    const g0p = sc.groundAt(p.lat, p.lon), h = sc.heightAt(p.lat, p.lon); if (g0p == null || h == null || g0p !== g0p || tree(p.lat, p.lon) > g0p + 2) return null;
    let g = g0p;
    if (h - g0p > 0.5) { const k = KK ? KK(p.lat, p.lon) : 0; if (k !== 5 && k !== 6) return null;
      for (const o of [[3, 0], [-3, 0], [0, 3], [0, -3]]) if (Math.abs(hAt(p.lat + o[1] / 111320, p.lon + o[0] / (111320 * cl)) - h) > 1.5) return null;
      g = h; }
    if (sc.waterAt && sc.waterAt(p.lat, p.lon) === true) return null;
    /* round a dam (z0) the reservoir is not marked as water in Scout's land cover, but the survey's ground over water is nearly
       flat: there, ground within 12 m that is level to 60 cm is taken for water (a flat field is passed over too, which does no harm) */
    if (mm && mm.e.z0 != null) { let lo = 1e9, hi = -1e9; for (const dy of [-12, 0, 12]) for (const dx of [-12, 0, 12]) { const q = sc.groundAt(p.lat + dy / 111320, p.lon + dx / (111320 * cl)); if (q != null && q === q) { lo = Math.min(lo, q); hi = Math.max(hi, q); } }
      if (hi - lo < 0.6) return null; }
    return g;
  };
  /* a spot's score: how much of the subject shows (its middle and both its sides, so a slot between two blocks does not pass), how
     large it stands in the view (best 6 to 25 degrees tall), not looking down on it, not hemmed in by something close
     beside the line of sight, and the night sky's side of it */
  const score = (p, b) => {
    const g = stand(p); if (g == null) return null;
    const ez = g + 1.7, D = metres(p.lat, p.lon, r.lat, r.lon); if (D < 20) return null;
    const mid = show(p, ez, r), bx = Math.atan2((r.lon - p.lon) * cl, r.lat - p.lat); let vis = mid, hem = 0;
    if (mid > 0) { const ox = Math.cos(bx) * wide / (111320 * cl), oy = -Math.sin(bx) * wide / 111320;
      vis = (2 * mid + show(p, ez, { lat: r.lat + oy, lon: r.lon + ox }) + show(p, ez, { lat: r.lat - oy, lon: r.lon - ox })) / 4;
      /* hemmed in: within 80 m of the eye, 15 degrees to either side of the line to the subject, something stands 24 degrees up or more */
      for (const sd of [-1, 1]) { const bb = bx + sd * 15 * D2R; let m = 0;
        for (let t = 4; t <= 80 && t < D * 0.6; t += 4) { const hh = Math.max(hAt(p.lat + t * Math.cos(bb) / 111320, p.lon + t * Math.sin(bb) / (111320 * cl)), tree(p.lat + t * Math.cos(bb) / 111320, p.lon + t * Math.sin(bb) / (111320 * cl))); if (hh > -1e8 && (hh - ez) / t > m) m = (hh - ez) / t; }
        if (m > 0.45) hem += 0.5; } }
    /* its own height as an angle (best 6 to 25 degrees: a statue on a summit can stand high in the view and still be a speck), and
       less for craning: its top more than 35 degrees up */
    const up = Math.atan2(base + top - ez, D) / D2R, ang = Math.atan2(top, D) / D2R;
    const size = (ang >= 6 && ang <= 25 ? 1 : ang < 6 ? Math.max(0, (ang - 1) / 5) : Math.max(-0.5, (55 - ang) / 30)) - (up > 35 ? Math.min(1, (up - 35) / 30) : 0);
    const down = Math.max(0, Math.min(1, (ez - (base + top * 0.5)) / Math.max(top, 10)));
    const side = (1 + Math.cos((b - ns) * D2R)) / 2;
    /* size scales what shows: from the foot of a 300 m tower all of it is in view and none of it is worth looking at */
    return { p, vis, s: vis * Math.max(0.1, 0.5 + 0.5 * size) + 0.12 * side - 0.4 * down - 0.25 * hem };
  };
  const bear = p => Math.atan2((p.lon - r.lon) * cl, p.lat - r.lat) / D2R;
  const f0 = from ? score(from, bear(from)) : null;
  const d0 = from ? metres(from.lat, from.lon, r.lat, r.lon) : Math.max(120, Math.min(600, (r.h || 20) * 8)), ds = [];
  /* how far the subject itself reaches from its point, where it is a place and not a model: out along eight bearings for as long as
     Scout's surface stands above the ground, the middle of the eight. The nearest spots tried are 25 m beyond that, so a monastery or
     a cathedral is not looked at from under its own eaves */
  let selfR = 0;
  if (!mm) { const rs = []; for (let b = 0; b < 360; b += 45) { let e = 0, seen = false, gap = 0;
      for (let s = 0; s <= selfMax; s += 3) { const q = at(b, s), g = sc.groundAt(q.lat, q.lon), up = g != null && g === g && hAt(q.lat, q.lon) - g > 2.5;
        if (up) { seen = true; gap = 0; e = s + 3; } else if (seen) { gap += 3; if (gap >= 9) break; } else if (s > 40) break; }
      rs.push(e); }
    rs.sort((x, y) => x - y); selfR = rs[4]; }
  const near = Math.max(40, keep0 + 25, selfR + 25);
  const far = Math.max(near * 2, Math.min(1200, Math.max(top * 9, d0 * 1.6)));
  for (let d = near; d <= far; d *= 1.2) ds.push(d);
  /* a subject on a summit or a cliff top (Christ the Redeemer stands 136 m above the slope 240 m from it): from close in the
     hill hides it, so spots farther out are tried too, up to 3 km, as far as Scout's ground goes */
  let low = g0; for (let i = 0; i < 8; i++) { const q = at(i * 45, d0), gq = sc.groundAt(q.lat, q.lon); if (gq != null && gq === gq && gq < low) low = gq; }
  if (g0 - low > 30) for (const k of [4, 8, 14]) ds.push(Math.min(3000, (g0 - low) * k));
  /* only spots inside the detailed ring count (the far ones for a summit apart): beyond it Scout's heights have no buildings, every
     line looks clear, and the spot chosen turned out blocked once Scout had moved there */
  let best = null; const IN = ringHas(sc);
  for (const d of ds) for (let i = 0; i < 48; i++) { const b = ns + i * 7.5, q = at(b, d); if (IN && d <= 1200 && !IN(q.lat, q.lon)) continue; const c = score(q, b); if (c && (!best || c.s > best.s)) best = c; }
  /* nothing shows a fifth of the subject: stay, unless the place first opened is itself no place to stand (on a roof, in a wood) */
  if (!best || (best.vis < 0.2 && f0)) return null;
  /* a spot this chose before (settled) is left only for a much better one, and only when less than half the subject shows from it:
     Scout's heights shift a little when it moves (buildings near the eye are eased into the ground), and without this it moved
     three times running at Tokyo Tower */
  if (f0 && (f0.s >= best.s - 0.12 || (settled && (f0.vis >= 0.5 || f0.s >= best.s - 0.3)))) return null;
  return best.p;
}
/* how far up to look from a spot to a model or a place: at half its height, from Scout's ground at both, so a statue on a summit
   136 m above the spot is about 30 degrees up, not the 4 degrees that suits level ground. null where the ground is not in */
function aimAlt(sc, r, p){
  if (!sc || !sc.groundAt || !p) return null;
  const g = sc.groundAt(p.lat, p.lon), g0 = sc.groundAt(r.lat, r.lon); if (g == null || g0 == null || g !== g || g0 !== g0) return null;
  const mm = DATA && DATA.all.find(x => x.id === r.fg && x.e), base = mm && mm.k === 'M' ? standOn(sc, mm) : g0, top = mm && mm.k === 'M' ? mm.e.t : r.h || topFrom(sc, r, g0);
  const d = metres(p.lat, p.lon, r.lat, r.lon); if (d < 5) return null;
  const tz = (base == null || base !== base ? g0 : base) + Math.max(2, (top || 10) * 0.5);
  return Math.max(-10, Math.min(60, Math.atan2(tz - (g + 1.7), d) / D2R));
}
function footprintR(r){ const m = DATA && DATA.all.find(x => x.id === r.fg && x.e); return !m ? 10 : m.k === 'M' ? reach(m) : footprint(m); }
function standFor(r){
  const d = Math.max(120, Math.min(600, (r.h || 20) * 8)), ns = r.lat >= 0 ? 1 : -1, m = DATA && DATA.all.find(x => x.id === r.fg && x.e);
  /* st: a stand point set by hand, in metres east and north of the model (Garreg Ddu: the east bank, where the arches show) */
  if (m && m.e.st) { const p = offset(m, m.e.st[0], m.e.st[1]); return { lat: p.lat, lon: p.lon, d: Math.hypot(m.e.st[0], m.e.st[1]) }; }
  if (m && m.e.vw != null) { const b = m.e.vw * D2R; return { lat: r.lat + d * Math.cos(b) / 111320, lon: r.lon + d * Math.sin(b) / (111320 * Math.cos(r.lat * D2R)), d }; }
  return { lat: r.lat + ns * d / 111320, lon: r.lon, d };
}

const NF = window.NoctoForegrounds = { on: true, hold: false, setHold, facing: 225, url: null, load, near, structures, sync, topAt, baseAt, search, at, standFor, clearSpot, aimAlt, footprint,
  get count(){ return DATA ? DATA.all.length : 0; },
  /* turn every windmill's sails to face a compass bearing: the models are rebuilt on the next frame */
  setFacing(deg){ NF.facing = ((+deg % 360) + 360) % 360; repaint(); },
  buildMill, buildLighthouse, _state: () => ({ DATA, dataP }) };
})();
