/* Noctography AR: the framing view aimed by the phone instead of by sliders.
   Two long-standing browser APIs and no WebXR, because iOS Safari still has no handheld WebXR
   AR: getUserMedia for the passthrough, DeviceOrientation for the aim. Everything stays on the
   device, including the camera feed, which is never read back off the video element. */
"use strict";
(function(){
if (window.NoctoAR) return;
const D2R = Math.PI / 180, R2D = 180 / Math.PI;
const norm = a => ((a % 360) + 360) % 360;
const KEY = 'nocto-ar-v1';

/* A modern phone is three cameras, not one, and which one is fitted matters more than any
   slider: framing a 135mm shot through a 68-degree wide lens leaves a rectangle the size of a
   postage stamp. Nominal horizontal fields for the three kinds, used to choose between them and
   as the starting calibration for each. */
const MAX_ZOOM = 12;
/* Horizontal fields for the three kinds of camera a phone fits, and these are not the numbers
   off a spec sheet. A 35mm-equivalent focal length is quoted on the diagonal, the stream is a
   16:9 crop of a 4:3 sensor, and iOS takes another five to ten per cent off the edges for video
   stabilisation. Worked through for the common moderns: a 13mm ultra wide sees about 106 degrees
   across, a 24mm main about 71, a 5x 120mm telephoto about 16.

   The old telephoto figure here was 26, which is a 3x 77mm lens. On a 5x phone that made the
   overlay's angular scale wrong by more than half, so everything away from the centre of the
   frame was drawn in the wrong place and the error grew towards the edges. That is most of why
   the long end never lined up. These remain starting points: what the slider saves per lens
   always wins, because no published figure survives the stabilisation crop anyway. */
const LENS_NOMINAL = { ultrawide: 106, wide: 71, tele: 18 };
const LENS_WAS = { ultrawide: 104, wide: 62, tele: 26 };   // what earlier builds defaulted to
const LENS_LABEL = { ultrawide: 'ultra wide', wide: 'wide', tele: 'telephoto' };
/* Fields that were measured on a real phone, by model, where the published figures turned out wrong for the picture
   a browser gets. One so far. Galaxy S25 (SM-S931), 22 December 2026, from two screen recordings of Live: with neither
   camera zoomed, the main camera's picture is 1.68 times the ultra wide's (1.67 to 1.71 with the camera answering
   1920 by 824, 1.62 to 1.70 with it answering 1920 by 1080), where 106 and 71 degrees say 1.86. Samsung gives the
   two cameras' fields as 120 and 85 degrees, which taken across the diagonal is 1.89, and the lenses are listed as
   13mm and 24mm, which is 1.85. So one of the two pictures is not the whole of what its lens sees. A picture cannot
   be wider than its lens, and 71 degrees is already about the whole of what the main lens sees along the long side
   of its sensor, so it is the ultra wide's that is cut: 100 degrees puts the two in the measured ratio. The ratio is measured; that
   the main camera's 71 is right is not. Measuring a strip of wall at a known distance through each camera would
   settle both. v goes up when a figure here changes, so that phones take the new one. A field the user has set by
   hand is never overwritten. */
const MEASURED = [{ model: /^SM-S931/, v: 1, hfov: { ultrawide: 100 } }];
let modelAsk = null;
function phoneModel(){
  if (!modelAsk) modelAsk = (async () => {
    try { const d = navigator.userAgentData; if (d && d.getHighEntropyValues) { const h = await d.getHighEntropyValues(['model']); return (h && h.model) || ''; } } catch (e) {}
    return '';
  })();
  return modelAsk;
}
const CAL_V = 2;
const LENS_MAP_V = 2;   // 2: cameras named "camera N" are sorted too (21 December 2026)
const ALIGN_TTL = 6 * 3600 * 1000;   // an alignment is worth reloading for a night, not a week
/* A line-up corrects the compass where it was made. It is kept for six hours and within 2 km, and
   dropped once either is passed: a correction from another night or another place is a fresh error. */
const NUDGE_V = 2, NUDGE_KM = 2;

/* What to ask a camera for. Until 22 December 2026 this was a width of 1920 and nothing else, and a Galaxy S25 answered
   with 1920 by 824: the whole width of the sensor and barely half its height. Held upright, the screen then showed
   59 degrees across through the ultra wide, where a 16:9 picture from the same lens shows about 73, so a 24mm frame
   only just fitted and there was no room to zoom in on it. Chrome on Android is now asked for 1920 by 1080 as well,
   and not to resize: the camera's own 16:9 picture, or the nearest it has. 16:9 and not the sensor's whole 4:3,
   because a phone's screen is taller in shape than either and cuts both to the same view, and 16:9 is a quarter fewer
   pixels to move and is offered by every camera. Not resizing matters: left to crop and scale, a browser may cut the
   picture asked for out of a wider one, which loses the ends of the long side, and the long side is what every lens
   figure here describes. All three are wishes, not demands, so a camera that cannot meet them still opens.
   Constraints are given as for a phone held sideways, whichever way it is held; the browser turns the picture.
   Safari is left as it was: an iPhone already answers a width of 1920 with 16:9. plain is the old request, for a
   camera that will not open for the new one (askPlain: until Live is opened again, said by the page that found out). */
const ASK_HEIGHT = (() => { const ua = (typeof navigator !== 'undefined' && navigator.userAgent) || ''; return /Android/i.test(ua) && /Chrome\/\d/.test(ua) && !/Firefox/i.test(ua); })();
function videoWant(base, plain){
  const w = Object.assign({}, base || {}, { width: { ideal: 1920 } });
  if (ASK_HEIGHT && !plain && !S.askPlain) { w.height = { ideal: 1080 }; w.resizeMode = 'none'; }
  return w;
}

const S = {
  motion: false, camera: false, stream: null, video: null,
  alpha: 0, beta: 70, gamma: 0, absolute: false, compass: null, compassRaw: null,
  screenAngle: 0, flip: false, nudge: 0, offCache: 0, haveEvent: false, listening: false,
  prefer: 'abs', src: null, srcN: 0, seen: { abs: 0, rel: 0 }, alphaSeen: false, wantWake: false,
  zoomTrack: null, failedAt: {}, opened: null,
  smooth: null,
  /* how fast the phone is turning, and how long it has been still: the offset is only allowed
     to move while nothing else is */
  last: null, rate: 0, stillSince: 0, stillNow: 0, offAt: 0,
  /* an alignment on the sun or the moon is a measurement, and it outranks the magnetometer for
     as long as it stands */
  aligned: false, alignedAt: 0,
  /* the fitted lens, the digital zoom on top of it, and how much of that zoom the hardware
     agreed to do for us (the rest is done in CSS, which is all iOS Safari allows) */
  lens: 'wide', cameras: [], deviceId: null, zoom: 1, hwZoom: 1,
  trackLabel: '', trackAuto: false,
  /* the picture the camera gave: its size as the browser reports it, frames a second, and whether the browser resized
     it; whether the fuller request has opened a camera in this visit, and whether it has been given up */
  shape: null, zoomCaps: null, askOk: false, askPlain: false,
  hfovByLens: Object.assign({}, LENS_NOMINAL),
  calibrated: {},
  /* true north: the World Magnetic Model's declination where the user stands, added to every heading
     measured from magnetic north. Zero until the page says where that is (setPlace). */
  decl: 0, place: null,
  /* when and where the side-to-side correction was made, what it was made on, and whether it is one
     carried over from an earlier visit rather than made in this one */
  nudgeAt: 0, nudgePlace: null, alignedOn: '', restored: false, motionWhy: '',
};
try {
  const saved = JSON.parse(localStorage.getItem(KEY) || '{}');
  /* A correction saved before 3.4 has no time, place or true north behind it, so it is not used. */
  if (typeof saved.nudge === 'number' && saved.nudgeV === NUDGE_V && saved.nudgeAt && Date.now() - saved.nudgeAt < ALIGN_TTL) {
    S.nudge = saved.nudge; S.nudgeAt = saved.nudgeAt; S.nudgePlace = saved.nudgePlace || null;
    S.alignedOn = typeof saved.on === 'string' ? saved.on : ''; S.restored = Math.abs(S.nudge) > 1e-6;
  }
  if (saved.calibrated && typeof saved.calibrated === 'object')
    S.calibrated = Object.assign({}, saved.calibrated);
  if (typeof saved.lensMapV === 'number') S.lensMapV = saved.lensMapV;
  if (typeof saved.measuredV === 'number') S.measuredV = saved.measuredV;
  /* Corrected defaults have to reach phones that already have a saved file, without throwing
     away a figure the user actually measured. A value that still sits exactly on an old default
     was never touched and is replaced; anything else is a measurement and is kept. */
  const keep = (k, v) => typeof v === 'number' && (saved.calV === CAL_V || S.calibrated[k]
    || Math.abs(v - (LENS_WAS[k] == null ? -999 : LENS_WAS[k])) > 0.5);
  if (saved.hfovByLens && typeof saved.hfovByLens === 'object') {
    Object.keys(saved.hfovByLens).forEach(k => {
      if (LENS_NOMINAL[k] && keep(k, saved.hfovByLens[k])) S.hfovByLens[k] = saved.hfovByLens[k];
    });
  }
  // one calibration figure was saved before there was more than one lens: it was the wide
  else if (keep('wide', saved.hfov)) S.hfovByLens.wide = saved.hfov;
  /* The frozen compass base (align) is no longer brought back after a reload. On an iPhone it is
     measured from where the gyroscope happened to start in the old session, which is arbitrary, so
     restoring it turned the sky by an arbitrary amount and ignored the compass. */
} catch (e) {}
const save = () => {
  try {
    localStorage.setItem(KEY, JSON.stringify({
      calV: CAL_V, nudge: S.nudge, nudgeV: NUDGE_V, nudgeAt: S.nudgeAt, nudgePlace: S.nudgePlace, on: S.alignedOn,
      hfovByLens: S.hfovByLens, calibrated: S.calibrated, lensMapV: S.lensMapV, measuredV: S.measuredV,
    }));
  } catch (e) {}
};

/* ---------- true north ---------- */
/* Magnetic declination from the World Magnetic Model 2025 (NOAA and the British Geological Survey,
   public domain, valid from 2025.0 to 2030.0), at sea level, after the equations in the model's
   report. Checked against the pygeomag package at twelve places from Seattle to McMurdo: the same to
   the third decimal. East is positive: true heading = magnetic heading + declination. */
const WMM = [-29351.8,0,12,0,-1410.8,4545.4,9.7,-21.5,-2556.6,0,-11.6,0,2951.1,-3133.6,-5.2,-27.7,1649.3,-815.1,-8,-12.1,1361,0,-1.3,0,-2404.1,-56.6,-4.2,4,1243.8,237.5,0.4,-0.3,453.6,-549.5,-15.6,-4.1,895,0,-1.6,0,799.5,278.6,-2.4,-1.1,55.7,-133.9,-6,4.1,-281.1,212,5.6,1.6,12.1,-375.6,-7,-4.4,-233.2,0,0.6,0,368.9,45.4,1.4,-0.5,187.2,220.2,0,2.2,-138.7,-122.9,0.6,0.4,-142,43,2.2,1.7,20.9,106.1,0.9,1.9,64.4,0,-0.2,0,63.8,-18.4,-0.4,0.3,76.9,16.8,0.9,-1.6,-115.7,48.8,1.2,-0.4,-40.9,-59.8,-0.9,0.9,14.9,10.9,0.3,0.7,-60.7,72.7,0.9,0.9,79.5,0,-0,0,-77,-48.9,-0.1,0.6,-8.8,-14.4,-0.1,0.5,59.3,-1,0.5,-0.8,15.8,23.4,-0.1,0,2.5,-7.4,-0.8,-1,-11.1,-25.1,-0.8,0.6,14.2,-2.3,0.8,-0.2,23.2,0,-0.1,0,10.8,7.1,0.2,-0.2,-17.5,-12.6,0,0.5,2,11.4,0.5,-0.4,-21.7,-9.7,-0.1,0.4,16.9,12.7,0.3,-0.5,15,0.7,0.2,-0.6,-16.8,-5.2,-0,0.3,0.9,3.9,0.2,0.2,4.6,0,-0,0,7.8,-24.8,-0.1,-0.3,3,12.2,0.1,0.3,-0.2,8.3,0.3,-0.3,-2.5,-3.3,-0.3,0.3,-13.1,-5.2,0,0.2,2.4,7.2,0.3,-0.1,8.6,-0.6,-0.1,-0.2,-8.7,0.8,0.1,0.4,-12.9,10,-0.1,0.1,-1.3,0,0.1,0,-6.4,3.3,0,0,0.2,0,0.1,-0,2,2.4,0.1,-0.2,-1,5.3,-0,0.1,-0.6,-9.1,-0.3,-0.1,-0.9,0.4,0,0.1,1.5,-4.2,-0.1,0,0.9,-3.8,-0.1,-0.1,-2.7,0.9,-0,0.2,-3.9,-9.1,-0,-0,2.9,0,0,0,-1.5,0,-0,-0,-2.5,2.9,0,0.1,2.4,-0.6,0,-0,-0.6,0.2,0,0.1,-0.1,0.5,-0.1,-0,-0.6,-0.3,0,-0,-0.1,-1.2,-0,0.1,1.1,-1.7,-0.1,-0,-1,-2.9,-0.1,0,-0.2,-1.8,-0.1,0,2.6,-2.3,-0.1,0,-2,0,0,0,-0.2,-1.3,0,-0,0.3,0.7,-0,0,1.2,1,-0,-0.1,-1.3,-1.4,-0,0.1,0.6,-0,-0,-0,0.6,0.6,0.1,-0,0.5,-0.1,-0,-0,-0.1,0.8,0,0,-0.4,0.1,0,-0,-0.2,-1,-0.1,-0,-1.3,0.1,-0,0,-0.7,0.2,-0.1,-0.1];
function wmmDecl(lat, lon, year){
  const a = 6378.137, f = 1 / 298.257223563, e2 = f * (2 - f), re = 6371.2;
  const phi = lat * D2R, lam = lon * D2R, sp = Math.sin(phi), cp = Math.cos(phi);
  const N = a / Math.sqrt(1 - e2 * sp * sp), px = N * cp, pz = N * (1 - e2) * sp;
  const r = Math.hypot(px, pz), phic = Math.asin(pz / r);
  const ct = Math.sin(phic), st = Math.max(1e-9, Math.cos(phic));
  const dt = Math.max(0, Math.min(5, year - 2025));   // the model is not stretched outside its five years
  const P = [[1]], dP = [[0]], Sn = [[1]];
  let bt = 0, bp = 0, br = 0, k = 0;
  for (let n = 1; n <= 12; n++) {
    P[n] = []; dP[n] = []; Sn[n] = [];
    const ar = Math.pow(re / r, n + 2);
    for (let m = 0; m <= n; m++) {
      if (n === m) { P[n][m] = st * P[n - 1][m - 1]; dP[n][m] = st * dP[n - 1][m - 1] + ct * P[n - 1][m - 1]; }
      else {
        const K = n > 1 ? ((n - 1) * (n - 1) - m * m) / ((2 * n - 1) * (2 * n - 3)) : 0;
        const p2 = n - 2 >= m ? P[n - 2][m] : 0, d2 = n - 2 >= m ? dP[n - 2][m] : 0;
        P[n][m] = ct * P[n - 1][m] - K * p2; dP[n][m] = ct * dP[n - 1][m] - st * P[n - 1][m] - K * d2;
      }
      Sn[n][m] = m === 0 ? Sn[n - 1][0] * (2 * n - 1) / n : Sn[n][m - 1] * Math.sqrt((n - m + 1) * (m === 1 ? 2 : 1) / (n + m));
      const g = WMM[k] + dt * WMM[k + 2], h = WMM[k + 1] + dt * WMM[k + 3]; k += 4;
      const cm = Math.cos(m * lam), sm = Math.sin(m * lam), s = Sn[n][m];
      const t1 = g * cm + h * sm, t2 = g * sm - h * cm;
      bt -= ar * t1 * dP[n][m] * s;
      bp += ar * m * t2 * P[n][m] * s;
      br += ar * (n + 1) * t1 * P[n][m] * s;
    }
  }
  bp /= st;
  const ca = Math.cos(phi - phic), sa = Math.sin(phi - phic);
  return Math.atan2(bp, -bt * ca - br * sa) * R2D;
}
const kmApart = (a, b) => {
  const p1 = a.lat * D2R, p2 = b.lat * D2R, dl = (b.lon - a.lon) * D2R;
  const h = Math.sin((p2 - p1) / 2) ** 2 + Math.cos(p1) * Math.cos(p2) * Math.sin(dl / 2) ** 2;
  return 12742 * Math.asin(Math.min(1, Math.sqrt(h)));
};
/* Where the user stands: sets true north for here, and drops a line-up made somewhere else. */
function setPlace(lat, lon, when){
  if (!(isFinite(lat) && isFinite(lon))) return S.decl;
  const d = when ? new Date(when) : new Date(), y0 = Date.UTC(d.getUTCFullYear(), 0, 1), y1 = Date.UTC(d.getUTCFullYear() + 1, 0, 1);
  const year = d.getUTCFullYear() + (d.getTime() - y0) / (y1 - y0);
  try { S.decl = wmmDecl(lat, lon, year); } catch (e) { S.decl = 0; }
  S.place = { lat, lon };
  if (S.nudge && S.nudgePlace && kmApart(S.nudgePlace, S.place) > NUDGE_KM) { S.nudge = 0; S.nudgeAt = 0; S.nudgePlace = null; S.alignedOn = ''; S.restored = false; save(); }
  else if (S.nudge && !S.nudgePlace) { S.nudgePlace = S.place; save(); }
  return S.decl;
}
/* The heading added for true north: only where the heading comes from magnetic north and has not
   been replaced by a line-up's frozen base. iOS adds it inside the compass base (headingOffset). */
function magFix(){ return S.compass == null && S.src === 'abs' ? S.decl : 0; }

/* ---------- rotation ---------- */
/* The W3C device frame: X across the screen, Y up the screen, Z out of the glass, so the rear
   camera looks along -Z. R = Rz(alpha)Rx(beta)Ry(gamma) takes device coordinates into the world
   frame, which here is X east, Y north, Z up. */
function mul(a, b){
  const o = new Array(9);
  for (let r = 0; r < 3; r++) for (let c = 0; c < 3; c++)
    o[r * 3 + c] = a[r * 3] * b[c] + a[r * 3 + 1] * b[3 + c] + a[r * 3 + 2] * b[6 + c];
  return o;
}
function rotZ(t){ const c = Math.cos(t), s = Math.sin(t); return [c, -s, 0, s, c, 0, 0, 0, 1]; }
function rotX(t){ const c = Math.cos(t), s = Math.sin(t); return [1, 0, 0, 0, c, -s, 0, s, c]; }
function rotY(t){ const c = Math.cos(t), s = Math.sin(t); return [c, 0, s, 0, 1, 0, -s, 0, c]; }
const apply = (m, v) => [
  m[0] * v[0] + m[1] * v[1] + m[2] * v[2],
  m[3] * v[0] + m[4] * v[1] + m[5] * v[2],
  m[6] * v[0] + m[7] * v[1] + m[8] * v[2],
];

/* Raw orientation events jitter by a degree or two even on a tripod, which reads as the whole
   sky shivering. A low-pass on the angles is enough, taken the short way round the circle. */
function lerpAng(a, b, k){
  let d = ((b - a + 540) % 360) - 180;
  return a + d * k;
}
/* rotation matrix (row-major 3x3) to quaternion [w, x, y, z], and back */
function matQuat(m){
  const t = m[0] + m[4] + m[8];
  let w, x, y, z;
  if (t > 0) { const s = Math.sqrt(t + 1) * 2; w = s / 4; x = (m[7] - m[5]) / s; y = (m[2] - m[6]) / s; z = (m[3] - m[1]) / s; }
  else if (m[0] > m[4] && m[0] > m[8]) { const s = Math.sqrt(1 + m[0] - m[4] - m[8]) * 2; w = (m[7] - m[5]) / s; x = s / 4; y = (m[1] + m[3]) / s; z = (m[2] + m[6]) / s; }
  else if (m[4] > m[8]) { const s = Math.sqrt(1 + m[4] - m[0] - m[8]) * 2; w = (m[2] - m[6]) / s; x = (m[1] + m[3]) / s; y = s / 4; z = (m[5] + m[7]) / s; }
  else { const s = Math.sqrt(1 + m[8] - m[0] - m[4]) * 2; w = (m[3] - m[1]) / s; x = (m[2] + m[6]) / s; y = (m[5] + m[7]) / s; z = s / 4; }
  return [w, x, y, z];
}
function quatMat(q){
  const w = q[0], x = q[1], y = q[2], z = q[3];
  return [1 - 2 * (y * y + z * z), 2 * (x * y - z * w), 2 * (x * z + y * w),
          2 * (x * y + z * w), 1 - 2 * (x * x + z * z), 2 * (y * z - x * w),
          2 * (x * z - y * w), 2 * (y * z + x * w), 1 - 2 * (x * x + y * y)];
}
/* angles for R = Rz(alpha) Rx(beta) Ry(gamma), in degrees: one valid set, not necessarily the one
   the browser would report, which does not matter as everything downstream rebuilds the matrix */
function eulerOf(m){
  const sb = Math.max(-1, Math.min(1, m[7])), b = Math.asin(sb), cb = Math.cos(b);
  let a, g;
  if (cb > 1e-6) { g = Math.atan2(-m[6], m[8]); a = Math.atan2(-m[1], m[4]); }
  else { g = 0; a = Math.atan2(m[3], m[0]); }
  return [((a * R2D) + 360) % 360, b * R2D, g * R2D];
}
/* One constant cannot serve both ends of the lens range. What settles a 71-degree view leaves a
   16-degree one swimming, and the lag it buys is invisible wide and unusable tight. So the
   constant follows two things: how fast the phone is actually turning, because lag only matters
   while you move and jitter only shows when you stop, and how much sky is on the screen, because
   the same tenth of a degree is a pixel at one end of the zoom and a finger's width at the
   other. */
function filterK(){
  const f = Math.max(6, effHfov());
  const still = Math.max(0.045, Math.min(0.2, 0.1 * (f / 62)));
  const t = Math.max(0, Math.min(1, (S.rate - 3) / 25));
  return still + (0.55 - still) * t;
}
const STILL_RATE = 6;      // degrees a second, below which the phone counts as held
const STILL_FOR = 400;     // and for this long before the compass is believed again
function onOrient(e){
  if (e.alpha == null && e.beta == null && e.gamma == null) return;
  /* Android Chrome fires two streams at once: deviceorientationabsolute, measured from north, and
     deviceorientation, measured from wherever the phone was when it started. Their alphas differ
     by an arbitrary angle, and fed alternately into one filter they made the view flick back and
     forth between two headings and never settle. One stream is used at a time: the preferred one
     (north for Live, the gyro for VR), the other only when the preferred has gone quiet. */
  const now0 = (typeof performance !== 'undefined' ? performance.now() : Date.now());
  const kind = (e.type === 'deviceorientationabsolute' || e.absolute === true) ? 'abs' : 'rel';
  S.seen[kind] = now0;
  const want = S.prefer, other = want === 'abs' ? 'rel' : 'abs';
  const use = kind === want || !(S.seen[want] && now0 - S.seen[want] < 1000) ? kind : null;
  if (!use) return;
  if (S.src !== use) {
    S.src = use; S.srcN++;
    /* a different frame: start the filter and the motion estimate again rather than swing to it */
    S.smooth = null; S.last = null; S.rate = 0; S.compass = null;
  }
  if (kind !== use) return;
  void other;
  S.haveEvent = true;
  if (e.alpha != null) S.alphaSeen = true;
  const now = (typeof performance !== 'undefined' ? performance.now() : Date.now());
  const a = e.alpha == null ? S.alpha : e.alpha;
  const b = e.beta == null ? S.beta : e.beta;
  const g = e.gamma == null ? S.gamma : e.gamma;
  /* How fast the aim is moving, in degrees a second, as the angle between where the phone
     pointed last event and where it points now. Deliberately not the difference of the Euler
     angles: the W3C set gimbal-locks at beta = 90, which is the phone held upright looking at
     the horizon, and there alpha and gamma swing against each other by tens of degrees a second
     while the phone sits dead still on a tripod. Reading that as motion would hold the compass
     off for ever and drive the filter to its loosest setting in exactly the pose the app is used
     in. The aim vector has no such pole. Roll about the lens axis reads as still, which is
     right: it does not change where you are looking. */
  const Rraw = mul(mul(rotZ(a * D2R), rotX(b * D2R)), rotY(g * D2R));
  const f = apply(Rraw, [0, 0, -1]);
  if (S.last) {
    const dt = Math.max(0.008, Math.min(0.5, (now - S.last.t) / 1000));
    const c = Math.max(-1, Math.min(1, f[0] * S.last.f[0] + f[1] * S.last.f[1] + f[2] * S.last.f[2]));
    S.rate += (Math.acos(c) * R2D / dt - S.rate) * 0.3;
  }
  S.last = { f: f, t: now };
  if (S.rate > STILL_RATE) S.stillSince = 0;
  else if (!S.stillSince) S.stillSince = now;
  S.stillNow = now;
  const k = filterK();
  /* The smoothing is done on the rotation itself, as a quaternion, and the three angles are read
     back out of the result. Smoothing alpha, beta and gamma one by one went badly wrong with the
     phone upright: there the three swap between two equivalent sets (gamma wraps from +90 to -90
     while alpha jumps 180), and easing each on its own passes through orientations the phone was
     never in. On Android that was the frame spinning diagonally and VR turning upside down. */
  const qr = matQuat(Rraw);
  if (!S.smooth || !S.smooth.q) S.smooth = { q: qr };
  else {
    const q = S.smooth.q, d = q[0] * qr[0] + q[1] * qr[1] + q[2] * qr[2] + q[3] * qr[3], s = d < 0 ? -1 : 1;
    const mq = [0, 1, 2, 3].map(i => q[i] + (s * qr[i] - q[i]) * k), n = Math.hypot(mq[0], mq[1], mq[2], mq[3]) || 1;
    S.smooth.q = mq.map(v => v / n);
  }
  const eu = eulerOf(quatMat(S.smooth.q));
  S.alpha = eu[0]; S.beta = eu[1]; S.gamma = eu[2];
  if (typeof e.webkitCompassHeading === 'number' && !isNaN(e.webkitCompassHeading)) {
    S.compassRaw = e.webkitCompassHeading;
    /* the iPhone's own figure for how far its compass may be out, in degrees; -1 when it has none */
    if (typeof e.webkitCompassAccuracy === 'number' && e.webkitCompassAccuracy >= 0) S.compassAcc = e.webkitCompassAccuracy;
    /* Filtered with the same constant as the angles. It used to be taken raw and compared
       against the smoothed aim, so every pan wrote the filter's own lag straight into the
       offset, and whatever the last frame before you stopped happened to compute was what
       stuck. That alone is worth tens of degrees after a quick swing round. */
    S.compass = S.compass == null ? S.compassRaw : lerpAng(S.compass, S.compassRaw, k);
    S.absolute = true;
  } else if (e.absolute === true) S.absolute = true;
}
function heldStill(){
  return !!(S.stillSince && (S.stillNow - S.stillSince) > STILL_FOR);
}
function readScreen(){
  const o = window.screen && window.screen.orientation;
  S.screenAngle = o && typeof o.angle === 'number' ? o.angle : (window.orientation || 0);
}

function listen(){
  if (S.listening) return;
  S.listening = true;
  readScreen();
  window.addEventListener('orientationchange', readScreen);
  if (window.screen && window.screen.orientation && window.screen.orientation.addEventListener)
    window.screen.orientation.addEventListener('change', readScreen);
  window.addEventListener('deviceorientationabsolute', onOrient, true);
  window.addEventListener('deviceorientation', onOrient, true);
  wake();
}
function unlisten(){
  if (!S.listening) return;
  S.listening = false;
  window.removeEventListener('deviceorientationabsolute', onOrient, true);
  window.removeEventListener('deviceorientation', onOrient, true);
  window.removeEventListener('orientationchange', readScreen);
  if (window.screen && window.screen.orientation && window.screen.orientation.removeEventListener)
    window.screen.orientation.removeEventListener('change', readScreen);
  unwake();
}

/* Aiming a phone at the sky involves no touching, so after thirty seconds most phones dim and then
   lock, and the view dies mid-composition. The screen is held awake while the sensors are in use.
   The system drops the hold whenever the page is hidden, so it is asked for again on return. */
let wakeHold = null;
async function wake(){
  S.wantWake = true;
  if (wakeHold || !navigator.wakeLock || document.visibilityState !== 'visible') return;
  try { wakeHold = await navigator.wakeLock.request('screen'); wakeHold.addEventListener('release', () => { wakeHold = null; }); }
  catch (e) { wakeHold = null; }
}
function unwake(){
  S.wantWake = false;
  if (wakeHold) { try { wakeHold.release(); } catch (e) {} wakeHold = null; }
}
/* Lock the phone, or switch app, and every make stops the camera: iOS ends the track for good,
   Android usually does too. Coming back to a black picture was the result. The camera is started
   again on return, on the same lens, if it was meant to be running. */
/* And the camera's own zoom does not survive it. Chrome on Android keeps the track alive while another app is in
   front, and carries on from the same camera on return, but at no zoom. The picture came back wider while the app
   went on drawing its frame and sky for the zoom it had asked for: after a visit to another app the houses were
   0.78 times their size and the 50mm frame unchanged, and with the main camera at 2.2 times the picture came back
   at 1 with no frame at all (a Galaxy S25, upload 35, 22 December 2026). The same figure is not normally sent to
   the camera twice (hardwareZoomOnce), so it is sent again on purpose: when the page is back, and once more a
   second later in case the camera was not ready to take it. Also when the track says its picture has started
   again, which covers an interruption that never hid the page. */
function rezoom(ev){
  /* (a track can say this as it first starts, when the zoom has just been sent anyway) */
  if (ev && ev.type === 'unmute' && Date.now() - (S.streamAt || 0) < 3000) return;
  [350, 1500].forEach(ms => setTimeout(() => {
    if (!S.camera || !S.stream || !(S.zoom > 1.0001)) return;
    if (S.zoomTrack) S.zoomTrack.sent = null;
    applyHardwareZoom();
  }, ms));
}
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible') return;
  if (S.wantWake) wake();
  const tr = S.stream && S.stream.getVideoTracks ? S.stream.getVideoTracks()[0] : null;
  if (S.camera && S.video && (!tr || tr.readyState === 'ended')) {
    startCamera(S.video, { deviceId: S.deviceId, lens: S.lens }).then(() => applyHardwareZoom()).catch(() => {});
  } else if (S.camera && S.video) {
    if (S.video.paused) { try { const p = S.video.play(); if (p && p.catch) p.catch(() => {}); } catch (e) {} }
    rezoom();
  }
});

/* ---------- fields of view ---------- */
/* Two figures, kept apart on purpose. The base is what the fitted lens sees, and it is what the
   calibration slider adjusts, per lens, because a phone's published figures are marketing. The
   effective field is the base narrowed by whatever zoom is applied, and it is what the overlay
   projects through: zoom in and the sky, the subjects and the lens rectangle all grow together,
   which is the only way a zoomed view stays honest. */
function baseHfov(){
  return S.hfovByLens[S.lens] || LENS_NOMINAL[S.lens] || 62;
}
function effHfov(){
  const b = baseHfov();
  const z = Math.max(1, S.zoom || 1);
  if (z <= 1.0001) return b;
  return 2 * Math.atan(Math.tan(b / 2 * D2R) / z) * R2D;
}
/* What CSS has to make up, because the hardware would not do it. */
function cssZoom(){
  return Math.max(1, (S.zoom || 1) / (S.hwZoom || 1));
}

/* ---------- the aim ---------- */
/* The compass is the weak link: 10 to 20 degrees out is routine and worse beside a tripod head
   or a car, and the error is direction-dependent, so checking it against the sun facing south
   says nothing about how wrong it is facing east. Where iOS gives a true heading we take it as
   the opening guess; a line-up on the sun or the moon replaces it outright. */
function headingOffset(fwd, screenDeg){
  /* Once an alignment has been taken, that is the answer, and the magnetometer is never asked
     again. This used to be recomputed on nearly every frame with the alignment added on top as
     a nudge: a correction sitting on a base that moved. Line up on the sun in the south, turn
     to the north-east, and the compass error over there quietly replaced the one just measured,
     so the sky came out tens of degrees off on ground the user knows by heart. */
  if (S.aligned) return S.offCache;
  if (S.compass == null) return 0;
  /* Two corrections, and both are needed. The compass is compared against the azimuth this
     matrix gives for the aim, not against alpha on its own, because 360 - alpha only equals that
     azimuth while the phone is upright in portrait. And the reading itself is the heading of the
     phone's physical TOP EDGE, which is not where you are aiming unless the phone is upright:
     turned sideways the top edge lies along the horizon a quarter turn from the aim, which is
     exactly the screen angle, so that angle is added back. Portrait is the case where both
     corrections are zero, which is why it was right all along. Only refreshed while the aim has
     a well-defined azimuth at all; nearer than about 20 degrees to straight up the last good
     value stands. And only while the phone is being held still, because compass and gyro settle
     at different rates and mid-pan the two disagree by whatever the difference happens to be.
     The very first reading is taken whatever the phone is doing, so there is something to draw
     with before the user stops moving. */
  const level = Math.hypot(fwd[0], fwd[1]);
  if (level > 0.35 && (heldStill() || !S.offAt)) {
    const aim = norm(Math.atan2(fwd[0], fwd[1]) * R2D);
    S.offCache = norm(S.compass + S.decl + screenDeg - aim);
    S.offAt = S.stillNow || 1;
  }
  return S.offCache || 0;
}

/* How far to rotate the basis back for the screen's own rotation. The platform's reported angle
   is the starting guess, but its sign convention is not something to bet the overlay on: get it
   wrong and both landscapes come out 180 degrees round, with the ground wash above the horizon
   and the compass labels swapped end for end, while portrait looks perfect because 0 and 180
   negate to themselves. So the guess is checked against gravity, which cannot be misread: the
   screen's own up direction has to point up in the world, or the user is reading the display
   upside down. Near flat, screen up and down are the same thing and the test means nothing, so
   the last good decision is held instead. */
function screenTurn(){
  const t = -S.screenAngle * D2R;
  const b = S.beta * D2R, g = S.gamma * D2R;
  const cb = Math.cos(b), sb = Math.sin(b), sg = Math.sin(g);
  const upZ = a => cb * sg * Math.sin(a) + sb * Math.cos(a);
  if (Math.hypot(cb * sg, sb) > 0.42) S.flip = upZ(t) < 0;   // 0.42 is about 25 degrees off flat
  return S.flip ? t + Math.PI : t;
}

function basis(){
  const R = mul(mul(rotZ(S.alpha * D2R), rotX(S.beta * D2R)), rotY(S.gamma * D2R));
  const t = screenTurn(), ct = Math.cos(t), st = Math.sin(t);
  const right = apply(R, [ct, st, 0]);
  const up = apply(R, [-st, ct, 0]);
  const fwd = apply(R, [0, 0, -1]);
  /* The turn actually applied, which the gravity check may have taken 180 from what the platform
     reported. The compass correction has to use the same figure or the two disagree. */
  const off = headingOffset(fwd, norm(-t * R2D)) + S.nudge + magFix();
  return { right, up, fwd, off,
    alt: Math.asin(Math.max(-1, Math.min(1, fwd[2]))) * R2D,
    az: norm(Math.atan2(fwd[0], fwd[1]) * R2D + off) };
}

/* A point on the sky as a unit vector, with the calibration offset folded in so that the stars,
   the subjects, the moon, the trails and the cardinals all move together. */
function vecFor(alt, az, off){
  const a = alt * D2R, z = (az - off) * D2R, c = Math.cos(a);
  return [c * Math.sin(z), c * Math.cos(z), Math.sin(a)];
}
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];

/* A projector with the same signature idea as the framing view's: give it the canvas and it
   hands back a function from alt/az to pixels, or null when the point is behind you. */
function projector(W, H, opts){
  const b = (opts && opts.basis) || basis();
  const hf = ((opts && opts.hfov) || effHfov()) * D2R;
  const vf = 2 * Math.atan(Math.tan(hf / 2) * (H / W));
  const kx = (W / 2) / Math.tan(hf / 2), ky = (H / 2) / Math.tan(vf / 2);
  const fn = (alt, az) => {
    const p = vecFor(alt, az, b.off);
    const f = dot(p, b.fwd);
    if (f <= 0.08) return null;
    return { x: W / 2 + (dot(p, b.right) / f) * kx, y: H / 2 - (dot(p, b.up) / f) * ky, f };
  };
  fn.basis = b;
  fn.hfovDeg = hf * R2D;
  fn.vfovDeg = vf * R2D;
  /* the inverse, for tap to align: which direction is under this pixel */
  fn.unproject = (x, y) => {
    const dx = (x - W / 2) / kx, dy = -(y - H / 2) / ky;
    const v = [
      b.fwd[0] + dx * b.right[0] + dy * b.up[0],
      b.fwd[1] + dx * b.right[1] + dy * b.up[1],
      b.fwd[2] + dx * b.right[2] + dy * b.up[2],
    ];
    const n = Math.hypot(v[0], v[1], v[2]);
    return { alt: Math.asin(v[2] / n) * R2D, az: norm(Math.atan2(v[0], v[1]) * R2D + b.off) };
  };
  return fn;
}

/* ---------- permissions and camera ---------- */
function motionNeedsPermission(){
  return typeof DeviceOrientationEvent !== 'undefined'
    && typeof DeviceOrientationEvent.requestPermission === 'function';
}
async function requestMotion(){
  S.motionWhy = '';
  if (typeof DeviceOrientationEvent === 'undefined') { S.motionWhy = 'none'; return false; }
  if (motionNeedsPermission()) {
    try {
      const r = await DeviceOrientationEvent.requestPermission();
      if (r !== 'granted') { S.motionWhy = 'refused'; return false; }
    } catch (e) { S.motionWhy = 'refused'; return false; }
  }
  listen();
  S.motion = true;
  /* Give the first reading up to two seconds to arrive, so callers can report honestly. It used to be
     350 ms, and a slower phone failed the first tap and worked on the second. */
  const t0 = Date.now();
  while (!S.haveEvent && Date.now() - t0 < 2000) await new Promise(r => setTimeout(r, 50));
  if (!S.haveEvent) S.motionWhy = navigator.brave ? 'brave' : 'quiet';
  return S.haveEvent;
}
/* Links opened inside another app's own browser: some of those never give a page the camera. Named
   from the user agent, so a browser that hides it is not caught. Android's own web view says "wv". */
function inApp(){
  const ua = navigator.userAgent || '';
  const list = [[/Instagram/i, 'Instagram'], [/FBAN|FBAV|FB_IAB|FBIOS/, 'Facebook'], [/Messenger/i, 'Messenger'], [/\bLine\//, 'LINE'],
    [/Snapchat/i, 'Snapchat'], [/musical_ly|BytedanceWebview|TikTok/i, 'TikTok'], [/LinkedInApp/i, 'LinkedIn'], [/Twitter/i, 'X'],
    [/Pinterest/i, 'Pinterest'], [/; wv\)/, 'an app']];
  for (const [re, nm] of list) if (re.test(ua)) return nm;
  return '';
}
/* The browser's own answer on the camera, before asking: 'granted', 'denied', 'prompt', or 'unknown'
   where the browser will not say (older Safari, Firefox). A refused camera is not asked for again,
   because the request would fail at once with no prompt shown. */
async function cameraPerm(){
  try { const p = await navigator.permissions.query({ name: 'camera' }); return p && p.state ? p.state : 'unknown'; }
  catch (e) { return 'unknown'; }
}

/* Which of the phone's cameras is which. Labels are blank until a stream has been granted once,
   so this is worth calling again after startCamera rather than only before it. */
function classify(label){
  const l = (label || '').toLowerCase();
  if (/ultra|0\.5/.test(l)) return 'ultrawide';
  if (/tele|telephoto/.test(l)) return 'tele';
  return 'wide';
}
/* iOS also lists a virtual camera that switches physical lens by itself, on light level and
   focus distance, and tells the page nothing when it does. Fine for snapshots and ruinous here:
   the field of view the overlay is projecting through changes underneath it with no event to
   catch. Where a real single-lens device is listed, that is the one to open.

   Only the combining devices are virtual. Plain "Back Camera" is iOS's name for the fixed main
   lens and must not be caught here: flagging it sent the no-deviceId path past every wide entry
   and opened the ultra wide instead, which is a 106-degree view where a 71-degree one was
   wanted. */
function isAuto(label){ return /dual|triple|virtual/i.test(label || ''); }
async function listCameras(){
  if (!navigator.mediaDevices || !navigator.mediaDevices.enumerateDevices) return S.cameras;
  let devs = [];
  try { devs = await navigator.mediaDevices.enumerateDevices(); } catch (e) { return S.cameras; }
  const vids = devs.filter(d => d.kind === 'videoinput');
  const back = vids.filter(d => !/front|face|user|selfie/i.test(d.label || ''));
  const pool = back.length ? back : vids;
  /* Android Chrome names every camera "camera2 N, facing back", with nothing to say which lens is
     which, so each one classed as the main lens and only the first was kept: no ultra wide, and no
     zooming out past 1x. Samsung, Xiaomi and most others number the main lens first and the ultra
     wide next. Depth and macro sensors are tiny, so anything under 1280 px wide is left out. A wrong
     guess shows as a field that needs the slider once, which is far better than no ultra wide. */
  /* Some phones give the same numbering without the 2: "camera 2, facing back" and "camera 0, facing back" (a Galaxy
     S25, Chrome 159, 21 December 2026). The pattern here only knew "camera2", so on that phone both rear cameras were
     classed as the main lens, the first listed was kept, and Live could not zoom out to the ultra wide. Both forms now. */
  const c2 = d => { const m = /camera2?\s+(\d+)/i.exec(d.label || ''); return m ? +m[1] : null; };
  const plain = pool.filter(d => classify(d.label) === 'wide' && !isAuto(d.label));
  let guess = null;
  if (plain.length > 1 && plain.every(d => c2(d) != null)) {
    const real = plain.filter(d => {
      try { const c = d.getCapabilities && d.getCapabilities(); return !(c && c.width && c.width.max && c.width.max < 1280); }
      catch (e) { return true; }
    }).sort((a, b) => c2(a) - c2(b));
    guess = new Map();
    ['wide', 'ultrawide', 'tele'].forEach((k, i) => { if (real[i]) guess.set(real[i].deviceId, k); });
    /* A phone whose cameras were not sorted before (the "camera N" form above): Live had opened whichever was listed
       first and called it the main lens, so a field saved for the main lens there was measured through another camera.
       Both go back to the published figures, once. */
    if (S.lensMapV !== LENS_MAP_V) {
      if (real.length > 1 && !plain.some(d => /camera2\s+\d/i.test(d.label || ''))) {
        ['wide', 'ultrawide'].forEach(k => { S.hfovByLens[k] = LENS_NOMINAL[k]; if (S.calibrated) delete S.calibrated[k]; });
      }
      S.lensMapV = LENS_MAP_V; save();
    }
  }
  /* a phone whose cameras have been measured takes the measured fields, once for each version of them */
  try { S.model = await phoneModel(); const mm = MEASURED.find(x => x.model.test(S.model || ''));
    if (mm && S.measuredV !== mm.v) { Object.keys(mm.hfov).forEach(k => { if (!S.calibrated[k]) S.hfovByLens[k] = mm.hfov[k]; }); S.measuredV = mm.v; save(); } } catch (e) {}
  const seen = {};
  const out = [];
  pool.forEach(d => {
    const kind = guess && plain.includes(d) ? guess.get(d.deviceId) : classify(d.label);
    if (!kind) return;
    const auto = isAuto(d.label);
    const prev = seen[kind];
    // one representative per kind, and a fixed lens beats a self-switching one
    if (prev && !(prev.auto && !auto)) return;
    const entry = { id: d.deviceId, label: d.label || LENS_LABEL[kind], kind, auto };
    if (prev) out[out.indexOf(prev)] = entry; else out.push(entry);
    seen[kind] = entry;
  });
  out.sort((a, b) => LENS_NOMINAL[b.kind] - LENS_NOMINAL[a.kind]);   // widest first
  if (out.length) S.cameras = out;
  return S.cameras;
}

/* Ask the track for real optical or sensor zoom, and remember how much of the request it took.
   Chrome on Android usually obliges; iOS Safari does not expose zoom at all, so this returns 1
   and CSS carries the whole factor. Either way the overlay maths uses the total. */
/* One request at a time. A pinch fires sixty moves a second; Samsung's camera takes a good part of
   a second over each zoom change, and a queue of them left the picture stuck while it caught up.
   Requests arriving mid-change collapse into one, made with the latest figure when it finishes. */
let zoomBusy = null, zoomAgain = false;
function applyHardwareZoom(){
  if (zoomBusy) { zoomAgain = true; return zoomBusy; }
  zoomBusy = (async () => {
    try { do { zoomAgain = false; await hardwareZoomOnce(); } while (zoomAgain); }
    finally { zoomBusy = null; }
  })();
  return zoomBusy;
}
async function hardwareZoomOnce(){
  const track = S.stream && S.stream.getVideoTracks && S.stream.getVideoTracks()[0];
  if (!track || !track.getCapabilities || !track.applyConstraints) { S.hwZoom = 1; return; }
  let caps = null;
  try { caps = track.getCapabilities(); } catch (e) { caps = null; }
  if (!caps || !caps.zoom) { S.hwZoom = 1; return; }
  const want = Math.max(caps.zoom.min || 1, Math.min(caps.zoom.max || 1, S.zoom));
  const Z = S.zoomTrack && S.zoomTrack.t === track ? S.zoomTrack : (S.zoomTrack = { t: track, sent: null, trusted: false, refused: false });
  /* The same figure again is not sent again. Samsung's camera reconfigures on every request, even
     an unchanged one, and the picture lurched each time. */
  if (Z.sent != null && Math.abs(Z.sent - want) < 0.01) return;
  if (Z.refused) { S.hwZoom = 1; return; }
  Z.sent = want; Z.at = Date.now();
  try { await track.applyConstraints({ advanced: [{ zoom: want }] }); } catch (e) {}
  /* Once a camera has shown it does what it is asked, it is believed from then on. Samsung reports
     the zoom it had a moment ago for several frames after a change, and reading that back as the
     truth made the app enlarge the picture on top of a camera that had already zoomed: the
     picture swung between far too tight and right every few seconds. */
  if (Z.trusted) { S.hwZoom = Math.max(1, Math.min(S.zoom, want)); return; }
  S.hwZoom = Math.max(1, Math.min(S.zoom, want));
  /* First change on this camera: watch it settle, for up to a second and a half. */
  let got = null;
  for (let i = 0; i < 15; i++) {
    await new Promise(r => setTimeout(r, 100));
    if (S.zoomTrack !== Z) return;
    try { const s = track.getSettings && track.getSettings(); got = s && s.zoom; } catch (e) { got = null; }
    if (got > 0 && Math.abs(got - want) < 0.03) { Z.trusted = true; return; }
  }
  /* never got there: an advanced constraint the camera cannot meet is dropped without an error, so
     what it really did is what the picture shows, and the app makes up the rest itself */
  if (got > 0 && Math.abs(got - (caps.zoom.min || 1)) < 0.03 && want > (caps.zoom.min || 1) + 0.05) Z.refused = true;
  S.hwZoom = got > 0 ? Math.max(1, Math.min(S.zoom, got)) : 1;
}

/* A look every two seconds at what the camera says its zoom is, for a camera that has shown it reports truly
   (trusted). If it has gone back to something else, by whatever road, the figure is sent again. Twice at most
   without the camera coming round: a camera that will not report truly is left alone, because Samsung's lurches at
   every request, even an unchanged one. */
let zoomWatch = null;
function zoomCheck(){
  const track = S.stream && S.stream.getVideoTracks && S.stream.getVideoTracks()[0], Z = S.zoomTrack;
  if (!track || !Z || Z.t !== track || !Z.trusted || zoomBusy || Z.sent == null || document.visibilityState !== 'visible') return;
  if (Date.now() - (Z.at || 0) < 1500) return;
  let got = null;
  try { const g = track.getSettings && track.getSettings(); got = g && g.zoom; } catch (e) {}
  if (!(got > 0)) return;
  if (Math.abs(got - Z.sent) <= 0.04 * Z.sent) { Z.fix = 0; return; }
  if ((Z.fix || 0) >= 2) return;
  Z.fix = (Z.fix || 0) + 1; Z.sent = null; applyHardwareZoom();
}

/* Which camera actually opened. Asking for one by deviceId can hand back another (a fallback, or a
   phone that routes every request to its main lens), and trusting the request left the overlay
   drawn for an ultra wide over the main lens's picture: no zooming out, and a frame the wrong size. */
function settleIdentity(tr, asked){
  let id = null;
  try { const s = tr && tr.getSettings ? tr.getSettings() : null; id = s && s.deviceId; } catch (e) {}
  if (!id) return asked;
  S.deviceId = id;
  const c = S.cameras.find(x => x.id === id);
  return c ? c.kind : asked;
}

async function startCamera(video, opts){
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) return false;
  let o = opts || {};
  /* a stream handed over was asked for by the page, which says how: the old way only if the new way would not open.
     Said afresh at each opening of Live. Before, one refusal (a camera still closing is enough) left every later
     camera of the visit asked the old way. */
  if (o.stream) S.askPlain = !!o.plainAsk;
  let want;
  if (o.deviceId) {
    want = videoWant({ deviceId: { exact: o.deviceId } });
  } else {
    /* A named single-lens device in preference to facingMode, which on iOS hands back the
       self-switching virtual camera and with it a field of view that quietly changes. Labels
       only exist once a grant has happened, so the first run still goes through facingMode and
       every run after it does better. */
    /* The wanted kind, then the main lens, then anything fixed. Never just "the first fixed
       one": the list is sorted widest first, so that lands on the ultra wide. */
    const pick = S.cameras.filter(c => c.kind === (o.lens || S.lens) && !c.auto)[0]
      || S.cameras.filter(c => c.kind === 'wide' && !c.auto)[0]
      || S.cameras.filter(c => !c.auto)[0];
    if (pick) {
      o = Object.assign({}, o, { deviceId: pick.id, lens: pick.kind });
      want = videoWant({ deviceId: { exact: pick.id } });
    } else {
      want = videoWant({ facingMode: { ideal: 'environment' } });
    }
  }
  /* the second try, for whatever the phone calls its rear camera: asked the old way too, unless the fuller request is
     known to open a camera on this phone */
  if (o._retry) want = videoWant({ facingMode: { ideal: 'environment' } }, !S.askOk);
  /* One stream at a time: asking for a second camera while the first is live fails outright on
     iOS, so the old one is released before the new one is requested. */
  if (S.stream && S.stream !== o.stream) {
    S.stream.getTracks().forEach(t => { try { t.stop(); } catch (e) {} });
    S.stream = null;
    /* iOS takes a moment to let go of a camera; asking again at once fails with NotReadableError.
       Android's camera service is slower still, so it gets longer. */
    await new Promise(r => setTimeout(r, /Android/i.test(navigator.userAgent) ? 600 : 250));
  }
  try {
    /* a stream already granted (the page's own first ask) is used as it is, rather than closed and
       asked for again, which is what failed on an iPhone from the home screen */
    const stream = o.stream || await navigator.mediaDevices.getUserMedia({ video: want, audio: false });
    S.lastErr = '';
    S.stream = stream; S.camera = true; S.video = video || S.video;
    S.zoomTrack = null;
    if (o.deviceId) S.deviceId = o.deviceId;
    if (o.lens) S.lens = o.lens;
    /* What actually opened, which is not always what was asked for. Worth recording: if this is
       a virtual device the assumed field cannot be trusted, and the diagnostics should say so
       rather than leaving a wrong overlay to be blamed on the compass. */
    const tr = stream.getVideoTracks ? stream.getVideoTracks()[0] : null;
    S.streamAt = Date.now();
    try { if (tr && tr.addEventListener) tr.addEventListener('unmute', rezoom); } catch (e) {}
    if (!zoomWatch) zoomWatch = setInterval(zoomCheck, 2000);
    S.trackLabel = (tr && tr.label) || '';
    S.trackAuto = isAuto(S.trackLabel);
    if (S.trackLabel && !o.lens) S.lens = classify(S.trackLabel);
    const v = S.video;
    if (v) {
      v.muted = true; v.playsInline = true; v.setAttribute('playsinline', ''); v.setAttribute('muted', '');
      v.srcObject = stream;
      try { await v.play(); } catch (e) { S.lastErr = 'play: ' + ((e && e.name) || e); }
    }
    await listCameras();
    if (tr) { const k = settleIdentity(tr, S.lens); if (k && k !== S.lens && (o._retry || S.cameras.length > 1)) S.lens = k; }
    S.opened = { asked: o.deviceId || null, got: S.deviceId, at: Date.now() };
    S.shape = null; S.zoomCaps = null;
    try { const g = tr && tr.getSettings ? tr.getSettings() : null;
      if (g && g.width && g.height) S.shape = { w: g.width, h: g.height, fps: g.frameRate ? Math.round(g.frameRate) : null, resize: g.resizeMode || '' }; } catch (e) {}
    if (ASK_HEIGHT && !S.askPlain && !o._retry && S.shape && Math.max(S.shape.w, S.shape.h) / Math.min(S.shape.w, S.shape.h) < 1.9) S.askOk = true;
    await applyHardwareZoom();
    return true;
  } catch (e) {
    S.lastErr = (e && (e.name + (e.message ? ': ' + e.message : ''))) || String(e);
    /* a camera still being let go of is busy, not refused: the same one is asked for once more,
       a little later, before giving up on it for whatever the phone calls its rear camera */
    if (o.deviceId && !o._again && !o._retry && e && e.name === 'NotReadableError') {
      await new Promise(r => setTimeout(r, 700));
      return startCamera(video, Object.assign({}, o, { _again: true }));
    }
    if (o.deviceId && !o._retry) { S.failedAt[o.deviceId] = Date.now(); await new Promise(r => setTimeout(r, 250)); return startCamera(video, { _retry: true }); }
    S.camera = false;
    return false;
  }
}
function stopCamera(){
  if (zoomWatch) { clearInterval(zoomWatch); zoomWatch = null; }
  if (S.stream) { S.stream.getTracks().forEach(t => { try { t.stop(); } catch (e) {} }); S.stream = null; }
  if (S.video) { try { S.video.srcObject = null; } catch (e) {} S.video = null; }
  S.camera = false;
}
function stop(){ stopCamera(); unlisten(); S.motion = false; S.haveEvent = false; S.alphaSeen = false; S.smooth = null; S.src = null; S.last = null; }

/* A line-up made now, here, on this */
function marked(on){ S.nudgeAt = Date.now(); S.nudgePlace = S.place; S.alignedOn = typeof on === 'string' ? on : ''; S.restored = false; }
/* Stop asking the magnetometer. Called by every deliberate act of alignment. */
function hold(){
  if (!S.aligned) { S.aligned = true; S.alignedAt = Date.now(); }
}

/* Zooming is expressed as one continuous quantity: the field of view you want to see. The lens
   fitted and the zoom applied are both derived from it, which is what makes a pinch flow through
   the phone's cameras instead of stopping at the edge of one. Nothing here consults the focal
   length being planned: that only decides where a pinch STARTS.

   The rule for a wanted field: the narrowest camera that still contains it, so zoom is only ever
   used to go tighter than a lens natively sees, never wider (which would be pure upscaling with
   a better lens sitting unused). */
function hfovFor(kind){
  return S.hfovByLens[kind] || LENS_NOMINAL[kind] || 62;
}
function pickLensForField(target){
  if (!S.cameras.length) return null;
  const fit = S.cameras.filter(c => hfovFor(c.kind) >= target * 0.999);
  // nothing contains a field this wide, so the widest camera there is; otherwise the tightest
  // one that still holds it, which is the one that needs the least digital zoom
  return fit.length ? fit[fit.length - 1] : S.cameras[0];
}
/* Whether the camera in use takes zoom itself (Chrome on Android), or the page has to enlarge the picture (Safari). */
function zoomOffered(){
  const track = S.stream && S.stream.getVideoTracks && S.stream.getVideoTracks()[0];
  if (!track || !track.getCapabilities) return false;
  if (S.zoomTrack && S.zoomTrack.t === track && S.zoomTrack.refused) return false;
  if (S.zoomCaps && S.zoomCaps.t === track) return S.zoomCaps.ok;
  let ok = false;
  try { const c = track.getCapabilities(); ok = !!(c && c.zoom && (c.zoom.max || 1) >= 2); } catch (e) {}
  S.zoomCaps = { t: track, ok };
  return ok;
}
/* Which camera for a wanted field, given the one in use. Changing camera restarts the picture, about a second of
   black on a phone, so a pinch does it as seldom as it can. The camera in use is kept for as long as it can show the
   field at all. A wider one is taken only when it cannot, and then at once. A tighter one is taken only once the one
   in use would be enlarging by more than STAY past the point where the tighter one could take over: three quarters as
   much again where the camera zooms itself (it reads the sensor afresh), and a tenth where the page can only enlarge the picture it has.

   Before (pickLensForField alone, with a margin in Scout), the tighter camera was taken the moment it could hold the
   field, and the wider one only 10 per cent past the tighter one's limit. Between those two nothing happened: a pinch
   out from the main camera did nothing at all unless one movement of the fingers carried it past the margin, and a
   pinch resting near the changeover went through the black twice (a Galaxy S25, 22 December 2026). */
/* 1.75 from upload 36 (it was 1.5). At 1.5 the change to the main camera came at 47 degrees, which is where a 50mm
   upright frame fills an upright phone's screen: the black second arrived just as the frame was being fitted, and
   the pinch ran on past it (the same recording). At 1.75 it comes at 41 degrees, past where a 35mm or a 50mm frame
   fills the screen whichever way up the phone is, and before an 85mm frame is half way there. */
const STAY_HW = 1.75, STAY_CSS = 1.1;
function lensForField(target){
  if (!S.cameras.length) return null;
  const cur = S.cameras.find(c => c.kind === S.lens);
  if (!cur) return pickLensForField(target);
  const hc = hfovFor(cur.kind);
  if (target > hc * 1.004) { const n = pickLensForField(target); return n && hfovFor(n.kind) > hc ? n : cur; }
  const stay = zoomOffered() ? STAY_HW : STAY_CSS;
  let pick = cur;
  S.cameras.forEach(c => { const h = hfovFor(c.kind); if (h < hfovFor(pick.kind) && h >= target * stay) pick = c; });
  return pick;
}
function zoomForField(target, kind){
  const b = hfovFor(kind || S.lens);
  if (!(target > 0) || target >= b) return 1;
  return Math.max(1, Math.min(MAX_ZOOM, Math.tan(b / 2 * D2R) / Math.tan(target / 2 * D2R)));
}
/* How wide and how tight this phone can actually go, across every camera it has. */
function fieldRange(){
  const bases = S.cameras.length ? S.cameras.map(c => hfovFor(c.kind)) : [baseHfov()];
  const wide = Math.max.apply(null, bases);
  const narrowBase = Math.min.apply(null, bases);
  return { wide, narrow: 2 * Math.atan(Math.tan(narrowBase / 2 * D2R) / MAX_ZOOM) * R2D };
}

/* Kept for the framing case: the field that puts a frame this wide across most of the screen. */
function fieldForFrame(acrossDeg, fill){
  const f = Math.max(0.2, Math.min(0.95, fill || 0.72));
  return Math.max(1, Math.max(1, acrossDeg) / f);
}

window.NoctoAR = {
  state: S,
  LENS_NOMINAL, LENS_LABEL,
  supported: () => typeof DeviceOrientationEvent !== 'undefined',
  cameraSupported: () => !!(navigator.mediaDevices && navigator.mediaDevices.getUserMedia),
  secure: () => window.isSecureContext !== false,
  motionNeedsPermission, requestMotion, startCamera, stopCamera, stop, listen,
  basis, projector, vecFor,
  lastErr: () => S.lastErr || '',
  live: () => S.haveEvent,
  /* which orientation stream to follow: 'abs' (north, for overlaying the real sky) or 'rel' (the
     gyro alone, steadier indoors, for VR). stream() changes whenever the one in use does. */
  prefer: p => { const v = p === 'rel' ? 'rel' : 'abs'; if (S.prefer !== v) { S.prefer = v; S.src = null; } },
  stream: () => S.srcN,
  absolute: () => S.absolute,
  nudge: () => S.nudge,
  /* Turning the offset by hand is an alignment too: the user is putting a known star where it
     belongs, and having done it they should not have the compass move it back. Both of these
     therefore freeze the base, and clearAlign is the only way back to following the compass. */
  setNudge: (d, on) => { S.nudge = norm(d); marked(on); hold(); save(); },
  addNudge: (d, on) => { S.nudge = norm(S.nudge + d); marked(on); hold(); save(); },
  clearAlign: () => { S.aligned = false; S.alignedAt = 0; S.offAt = 0; save(); },
  /* back to the compass: the line-up and its correction both go */
  reset: () => { S.nudge = 0; S.nudgeAt = 0; S.nudgePlace = null; S.alignedOn = ''; S.restored = false; S.aligned = false; S.alignedAt = 0; S.offAt = 0; save(); },
  setPlace, decl: () => S.decl, wmmDecl,
  motionWhy: () => S.motionWhy, inApp, cameraPerm,
  /* What the aim rests on, for the screen to say: 'aligned' (lined up in this visit, on what and
     when), 'restored' (a line-up from earlier, to be checked), 'compass' (north from the sensors, with
     true north once the place is known), 'none' (no north at all), or 'waiting'. */
  alignState: () => {
    const h = !S.haveEvent ? 'waiting' : !S.alphaSeen ? 'noturn' : S.compass != null ? 'compass' : S.src === 'abs' ? 'north' : 'none';
    if (S.restored && S.nudge) return { state: 'restored', on: S.alignedOn, at: S.nudgeAt, decl: S.decl, place: !!S.place };
    if (S.nudge || S.aligned) return { state: 'aligned', on: S.alignedOn, at: S.nudgeAt || S.alignedAt, decl: S.decl, place: !!S.place };
    return { state: h === 'compass' || h === 'north' ? 'compass' : h === 'waiting' ? 'waiting' : 'none', decl: S.decl, place: !!S.place,
      acc: h === 'compass' && typeof S.compassAcc === 'number' ? S.compassAcc : null };
  },
  aligned: () => S.aligned,
  alignedAt: () => S.alignedAt,
  /* Where the heading comes from: 'compass' (iOS), 'north' (a north-referenced stream), 'none'
     (the gyro alone, so the sky is drawn the wrong way round until lined up), 'noturn' (events
     with no heading at all), or 'waiting' before anything has arrived. */
  heading: () => !S.haveEvent ? 'waiting' : !S.alphaSeen ? 'noturn'
    : S.compass != null ? 'compass' : S.src === 'abs' ? 'north' : 'none',
  /* Everything the AR view needs to say out loud when the overlay and the sky disagree, so the
     next trip out comes back with evidence rather than a hunch. */
  diag: () => ({
    absolute: S.absolute,
    compass: S.compass, compassRaw: S.compassRaw,
    base: S.offCache, nudge: S.nudge, offset: norm(S.offCache + S.nudge + magFix()), decl: S.decl,
    offAge: S.offAt ? Math.max(0, Math.round(((S.stillNow || 0) - S.offAt) / 1000)) : null,
    aligned: S.aligned, alignedAt: S.alignedAt,
    rate: Math.round(S.rate), still: heldStill(),
    lens: S.lens, label: S.trackLabel, auto: S.trackAuto, cameras: S.cameras.length,
    baseHfov: baseHfov(), effHfov: effHfov(), nominal: LENS_NOMINAL[S.lens] || 62,
    calibrated: !!S.calibrated[S.lens], zoom: S.zoom, hwZoom: S.hwZoom, video: S.shape,
  }),
  /* hfov reads and writes the ACTIVE lens's calibration; effHfov is what the overlay uses */
  hfov: baseHfov,
  effHfov,
  setHfov: v => {
    S.hfovByLens[S.lens] = Math.max(5, Math.min(140, v));
    S.calibrated[S.lens] = true;
    save();
  },
  calibrated: () => !!S.calibrated[S.lens],
  cameras: () => S.cameras,
  lens: () => S.lens,
  lensLabel: () => LENS_LABEL[S.lens] || S.lens,
  setLens: k => { if (LENS_NOMINAL[k]) S.lens = k; },
  /* a camera that would not open recently is not asked for again for a while: retrying it on
     every zoom restarted the stream over and over */
  recentlyFailed: id => !!(S.failedAt[id] && Date.now() - S.failedAt[id] < 30000),
  zoomTrusted: () => !!(S.zoomTrack && S.zoomTrack.trusted),
  zoomOffered, videoWant, shape: () => S.shape, model: () => S.model || '', rezoom,
  listCameras, hfovFor, pickLensForField, lensForField, zoomForField, fieldRange, fieldForFrame,
  zoom: () => S.zoom,
  cssZoom,
  maxZoom: () => MAX_ZOOM,
  setZoom: async z => {
    S.zoom = Math.max(1, Math.min(MAX_ZOOM, Number(z) || 1));
    await applyHardwareZoom();
    return S.zoom;
  },
  /* Tap the moon, or the sun, and the whole overlay swings into place in one gesture. The
     compass base is frozen where it stands at the same moment, so the aim measured here is the
     aim from here on rather than a correction riding on a reading that keeps moving. */
  alignTo: (trueAz, screenX, screenY, W, H) => {
    const p = projector(W, H);
    const at = p.unproject(screenX, screenY);
    S.nudge = norm(S.nudge + (trueAz - at.az));
    marked('');
    hold();
    save();
    return S.nudge;
  },
};
})();
