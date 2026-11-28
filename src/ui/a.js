// Snidget analytics: no cookies, no ID. Sends a few anonymous events with sendBeacon.
// The only thing kept in the browser is the campaign tag of the link you arrived from (e.g. utm_source=reddit),
// for 7 days, so a later sign-up still counts for that campaign. No personal data, nothing shared.
// The server turns your address + browser into a one-day hash and throws the address away. Details: /privacy.html
// Respects Do Not Track and Global Privacy Control (then nothing is sent at all).
(function () {
  var nav = navigator;
  if (nav.doNotTrack === '1' || window.doNotTrack === '1' || nav.globalPrivacyControl === true || nav.webdriver) return;
  var KEY = 'sn-src', WEEK = 7 * 864e5;
  function remember(u) { try { localStorage.setItem(KEY, JSON.stringify({ s: u.s, m: u.m, c: u.c, t: Date.now() })); } catch (e) { /* private mode */ } }
  function recall() {
    try { var v = JSON.parse(localStorage.getItem(KEY) || 'null'); if (v && Date.now() - v.t < WEEK) return { s: v.s, m: v.m, c: v.c }; localStorage.removeItem(KEY); } catch (e) { /* ignore */ }
    return null;
  }
  function send(n, props) {
    try {
      var q = new URLSearchParams(location.search);
      var body = { n: n, p: location.pathname, r: document.referrer || '', props: props };
      var u = { s: q.get('utm_source'), m: q.get('utm_medium'), c: q.get('utm_campaign') };
      if (u.s || u.m || u.c) remember(u); else u = recall();
      if (u && (u.s || u.m || u.c)) body.u = u;
      var data = JSON.stringify(body);
      if (!(nav.sendBeacon && nav.sendBeacon('/api/e', new Blob([data], { type: 'text/plain' })))) {
        fetch('/api/e', { method: 'POST', body: data, keepalive: true, headers: { 'Content-Type': 'text/plain' } }).catch(function () {});
      }
    } catch (e) { /* analytics must never break the page */ }
  }
  send('pageview');
  if (/^\/login\/?$/.test(location.pathname)) send('login_viewed');
  document.addEventListener('click', function (e) {
    var a = e.target && e.target.closest && e.target.closest('a,button');
    if (!a) return;
    var t = (a.textContent || '').trim().toLowerCase();
    var href = a.getAttribute('href') || '';
    if (/try (it )?free|get started|start free/.test(t)) send('try_it_used', { where: (a.id || a.className || 'link').toString().slice(0, 30) });
    else if (a.classList && (a.classList.contains('btn') || a.hasAttribute('data-cta')) && /^(\/|#)/.test(href)) send('cta_clicked', { id: (a.getAttribute('data-cta') || t).slice(0, 40) });
  }, true);
  var price = document.getElementById('pricing');
  if (price && 'IntersectionObserver' in window) {
    var io = new IntersectionObserver(function (es) { if (es[0].isIntersecting) { send('pricing_viewed'); io.disconnect(); } }, { threshold: 0.4 });
    io.observe(price);
  } else if (/pricing/.test(location.pathname)) send('pricing_viewed');
})();
