/* Noctography Learn. One small script: the Share button.
   Uses the phone's own share sheet where there is one, and copies the link everywhere else. */
(function () {
  document.addEventListener('click', async function (e) {
    var b = e.target && e.target.closest ? e.target.closest('[data-share]') : null;
    if (!b) return;
    var url = b.getAttribute('data-share');
    var title = b.getAttribute('data-title') || document.title;
    var note = b.parentNode.querySelector('.share-note');
    function say(t) { if (note) { note.textContent = t; note.hidden = false; } }
    if (navigator.share) {
      try { await navigator.share({ title: title, url: url }); return; }
      catch (err) { if (err && err.name === 'AbortError') return; }
    }
    try { await navigator.clipboard.writeText(url); say('Link copied: ' + url); }
    catch (err) { say(url); }
  });
})();

/* Inside the app's Learn tab: keep links in the tab, and tell the app how tall the page is so
   the app does the scrolling. Night vision follows the app's own setting. */
(function () {
  if (!/[?&]embed=1/.test(location.search) || window.parent === window) return;
  var root = document.documentElement;
  function say(m) { try { m.nocto = 'learn'; window.parent.postMessage(m, '*'); } catch (e) {} }
  function tall() { say({ type: 'h', h: Math.ceil(document.body.getBoundingClientRect().height) }); }
  document.addEventListener('click', function (e) {
    var a = e.target && e.target.closest ? e.target.closest('a[href]') : null;
    if (!a) return;
    var u; try { u = new URL(a.getAttribute('href'), location.href); } catch (err) { return; }
    if (u.origin !== location.origin || u.pathname.indexOf('/learn/') < 0) { a.target = '_blank'; a.rel = 'noopener'; return; }
    if (u.pathname === location.pathname) return;
    if (!/[?&]embed=1/.test(u.search)) { u.search = (u.search ? u.search + '&' : '?') + 'embed=1'; }
    e.preventDefault(); location.href = u.href;
  });
  window.addEventListener('storage', function (e) {
    if (e.key === 'noctography.nv') root.classList.toggle('nv', e.newValue === 'on');
    if (e.key === 'noctography.palette' && /^[a-z]+$/.test(e.newValue || '')) root.setAttribute('data-palette', e.newValue);
  });
  if (window.ResizeObserver) new ResizeObserver(tall).observe(document.body);
  window.addEventListener('load', tall);
  say({ type: 'page', path: location.pathname }); tall();
})();
