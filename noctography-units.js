/* Units: metric unless somebody asks otherwise, and each kind chosen on its own, so miles with
   Celsius is as valid as it is common. Everything inside the app stays metric; this only turns a
   number into words at the moment it is shown. The choice lives in this browser's storage under
   noctography.units, which Scout reads too because it sits on the same site.

     temp    'c' | 'f'    temperatures and temperature differences
     dist    'km' | 'mi'  distances, map scales, wind speed (km/h or mph), visibility. Short
                          distances under a tenth of a mile are given in feet.
     height  'm' | 'ft'   heights: ground above sea level, tides, terrain */
(function () {
  var KEY = 'noctography.units';
  var DEF = { temp: 'c', dist: 'km', height: 'm' };
  var OK = { temp: { c: 1, f: 1 }, dist: { km: 1, mi: 1 }, height: { m: 1, ft: 1 } };
  var KM_MI = 0.621371, M_FT = 3.28084;
  var subs = [];

  function get() {
    var out = { temp: DEF.temp, dist: DEF.dist, height: DEF.height };
    try {
      var v = JSON.parse(localStorage.getItem(KEY) || 'null');
      if (v && typeof v === 'object') {
        for (var k in OK) if (v[k] && OK[k][v[k]]) out[k] = v[k];
      }
    } catch (e) {}
    return out;
  }
  function set(kind, val) {
    if (!OK[kind] || !OK[kind][val]) return get();
    var u = get();
    u[kind] = val;
    try { localStorage.setItem(KEY, JSON.stringify(u)); } catch (e) {}
    for (var i = 0; i < subs.length; i++) { try { subs[i](u); } catch (e) {} }
    return u;
  }
  function onChange(fn) { subs.push(fn); }

  var MINUS = '−';
  function signed(n, dp) {
    var s = (Math.abs(n)).toFixed(dp || 0);
    return (n < 0 && +s !== 0 ? MINUS : '') + s;
  }

  /* A temperature, from Celsius. dp is decimal places. */
  function tempVal(c) { return get().temp === 'f' ? c * 9 / 5 + 32 : c; }
  function temp(c, dp) {
    if (c == null || isNaN(c)) return '–';
    return signed(tempVal(c), dp) + (get().temp === 'f' ? '°F' : '°C');
  }
  /* A difference between two temperatures, from Celsius: no offset, just the scale. */
  function tempGapVal(dc) { return get().temp === 'f' ? dc * 9 / 5 : dc; }
  function tempGap(dc, dp) {
    if (dc == null || isNaN(dc)) return '–';
    return tempGapVal(dc).toFixed(dp == null ? 1 : dp) + '°';
  }
  function tempUnit() { return get().temp === 'f' ? '°F' : '°C'; }

  /* A distance, from kilometres. Rounded the way a person would say it: whole numbers once it is
     ten or more, one decimal below that. */
  function distVal(km) { return get().dist === 'mi' ? km * KM_MI : km; }
  function distUnit(n) { return get().dist === 'mi' ? (n === 1 ? 'mile' : 'miles') : 'km'; }
  function dist(km, dp) {
    if (km == null || isNaN(km)) return '';
    var v = distVal(km);
    var s = dp != null ? v.toFixed(dp) : (v >= 10 ? String(Math.round(v)) : v.toFixed(1));
    return s + ' ' + distUnit(+s);
  }
  /* A distance that can be short, from metres: metres or feet up close, then km or miles.
     step rounds the short form (to the nearest 5 or 10 metres, say, and the same in feet). */
  function near(m, opt) {
    if (m == null || isNaN(m)) return '';
    opt = opt || {};
    var step = opt.step || 1;
    if (get().dist === 'mi') {
      var ft = m * M_FT;
      if (ft < 528) {
        var fs = step > 1 ? Math.max(step, Math.round(ft / step) * step) : Math.round(ft);
        return fs + ' ft';
      }
      var mi = m / 1609.344;
      var dp = opt.dp != null ? opt.dp : (mi >= 10 ? 0 : 1);
      var s = mi.toFixed(dp);
      return s + (+s === 1 ? ' mile' : ' miles');
    }
    if (m < 1000) return (step > 1 ? Math.round(m / step) * step : Math.round(m)) + ' m';
    var km = m / 1000;
    var d2 = opt.dp != null ? opt.dp : (km >= 10 ? 0 : 1);
    return km.toFixed(d2) + ' km';
  }
  /* A speed, from km/h: km/h, or mph when distances are in miles. */
  function speedVal(kmh) { return get().dist === 'mi' ? kmh * KM_MI : kmh; }
  function speedUnit() { return get().dist === 'mi' ? 'mph' : 'km/h'; }
  function speed(kmh) {
    if (kmh == null || isNaN(kmh)) return '–';
    return Math.round(speedVal(kmh)) + ' ' + speedUnit();
  }
  /* A height, from metres. */
  function heightVal(m) { return get().height === 'ft' ? m * M_FT : m; }
  function heightUnit() { return get().height === 'ft' ? 'ft' : 'm'; }
  function height(m, dp) {
    if (m == null || isNaN(m)) return '–';
    var v = heightVal(m);
    return (dp ? v.toFixed(dp) : String(Math.round(v))) + ' ' + heightUnit();
  }
  /* A height that needs its decimals, such as a tide: two places in metres, one in feet. */
  function heightFine(m) {
    if (m == null || isNaN(m)) return '–';
    return get().height === 'ft' ? (m * M_FT).toFixed(1) + ' ft' : m.toFixed(2) + ' m';
  }

  /* A map scale bar: the round length nearest to target metres, with its label, in whichever
     units distances are in. Returns { m, label }. */
  function scaleBar(targetM) {
    if (get().dist === 'mi') {
      var FT = [25, 50, 100, 200, 500, 1000, 2000];
      var MI = [0.5, 1, 2, 5, 10, 20, 50, 100];
      var c = [];
      FT.forEach(function (f) { c.push({ m: f / M_FT, label: f + ' ft' }); });
      MI.forEach(function (x) { c.push({ m: x * 1609.344, label: x + (x === 1 ? ' mile' : ' miles') }); });
      return c.reduce(function (a, b) { return Math.abs(b.m - targetM) < Math.abs(a.m - targetM) ? b : a; });
    }
    var NICE = [10, 20, 50, 100, 200, 500, 1000, 2000, 5000, 10000, 20000, 50000, 100000, 200000];
    var n = NICE.reduce(function (a, b) { return Math.abs(b - targetM) < Math.abs(a - targetM) ? b : a; });
    return { m: n, label: n >= 1000 ? (n / 1000) + ' km' : n + ' m' };
  }

  /* The ladder of round lengths a map scale can step through, shortest first, each { m, label }. */
  function scaleSteps() {
    if (get().dist === 'mi') {
      var out = [];
      [25, 50, 100, 200, 500, 1000, 2000].forEach(function (f) { out.push({ m: f / M_FT, label: f + ' ft' }); });
      [0.5, 1, 2, 5, 10, 20].forEach(function (x) { out.push({ m: x * 1609.344, label: x + (x === 1 ? ' mile' : ' miles') }); });
      return out;
    }
    return [10, 20, 50, 100, 200, 500, 1000, 2000, 5000, 10000, 20000].map(function (n) {
      return { m: n, label: n >= 1000 ? (n / 1000) + ' km' : n + ' m' };
    });
  }

  window.NoctoUnits = {
    scaleSteps: scaleSteps,
    get: get, set: set, onChange: onChange,
    temp: temp, tempVal: tempVal, tempGap: tempGap, tempGapVal: tempGapVal, tempUnit: tempUnit,
    dist: dist, distVal: distVal, distUnit: distUnit, near: near,
    speed: speed, speedVal: speedVal, speedUnit: speedUnit,
    height: height, heightVal: heightVal, heightUnit: heightUnit, heightFine: heightFine,
    scaleBar: scaleBar,
  };
})();
