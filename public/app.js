// בית 16 – small progressive enhancements. Everything works without them except the kiosk idle timer.
(function () {
  'use strict';
  var body = document.body;

  // Kiosk safety: never show a page restored from the back/forward cache.
  window.addEventListener('pageshow', function (e) { if (e.persisted) window.location.reload(); });

  // ---- navigation drawer (phones/tablets)
  var openers = document.querySelectorAll('[data-nav-open]');
  function setNav(open) {
    body.classList.toggle('nav-open', open);
    openers.forEach(function (b) { b.setAttribute('aria-expanded', String(open)); });
    if (open) { var first = document.querySelector('#sidebar .navlink'); if (first) first.focus({ preventScroll: true }); }
  }
  openers.forEach(function (b) { b.addEventListener('click', function () { setNav(true); }); });
  document.querySelectorAll('[data-nav-close]').forEach(function (b) { b.addEventListener('click', function () { setNav(false); }); });
  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape') {
      if (body.classList.contains('nav-open')) setNav(false);
      document.querySelectorAll('details.menu[open]').forEach(function (d) { d.removeAttribute('open'); });
    }
  });
  // close action menus when clicking elsewhere
  document.addEventListener('click', function (e) {
    document.querySelectorAll('details.menu[open]').forEach(function (d) { if (!d.contains(e.target)) d.removeAttribute('open'); });
  });

  // ---- idle logout with warning
  var idle = Number(body.getAttribute('data-idle-minutes') || 0);
  var logoutForm = document.getElementById('logout-form');
  if (idle && logoutForm) {
    var warn = document.getElementById('idle-warn');
    var last = Date.now();
    ['pointermove', 'pointerdown', 'keydown', 'scroll', 'touchstart'].forEach(function (ev) {
      document.addEventListener(ev, function () { last = Date.now(); if (warn) warn.classList.remove('show'); }, { passive: true });
    });
    setInterval(function () {
      var left = idle * 60000 - (Date.now() - last);
      if (warn && left < 60000) { warn.classList.add('show'); var s = warn.querySelector('b'); if (s) s.textContent = Math.max(0, Math.ceil(left / 1000)); }
      if (left <= 0) logoutForm.submit();
    }, 1000);
  }

  // ---- sign-in link confirmation: token travels in the URL fragment (never sent on GET)
  var tokenField = document.getElementById('login-token');
  if (tokenField) {
    var t = (window.location.hash || '').slice(1);
    tokenField.value = t;
    if (t) history.replaceState(null, '', window.location.pathname);
    else { var f = document.getElementById('confirm-form'); if (f) f.style.display = 'none'; var m = document.getElementById('no-token'); if (m) m.style.display = 'block'; }
  }

  // ---- confirmations + no double submit
  document.addEventListener('submit', function (e) {
    var form = e.target;
    var msg = form.getAttribute && form.getAttribute('data-confirm');
    if (msg && !window.confirm(msg)) { e.preventDefault(); return; }
    if (form.method && form.method.toLowerCase() === 'post') {
      var btn = e.submitter || form.querySelector('button[type="submit"], button:not([type])');
      if (btn) setTimeout(function () { btn.setAttribute('aria-busy', 'true'); btn.disabled = true; }, 0);
    }
  });

  // ---- payment split helper
  var split = document.getElementById('split');
  if (split) {
    var upd = function () {
      var total = 0; split.querySelectorAll('input[data-alloc]').forEach(function (i) { total += Number(i.value || 0); });
      var amt = Number((document.getElementById('amount') || {}).value || 0);
      var out = document.getElementById('split-sum');
      if (out) out.textContent = '₪' + total.toFixed(2) + ' משויך · ₪' + Math.max(0, amt - total).toFixed(2) + ' יישאר כזכות' + (total > amt + 0.001 ? ' · השיוך גבוה מהסכום!' : '');
    };
    document.addEventListener('input', upd); upd();
  }

  // ---- client-side list filter: <input data-filter="#list">
  document.querySelectorAll('input[data-filter]').forEach(function (inp) {
    var target = document.querySelector(inp.getAttribute('data-filter'));
    if (!target) return;
    inp.addEventListener('input', function () {
      var q = inp.value.trim().toLowerCase();
      target.querySelectorAll('tbody tr').forEach(function (tr) { tr.hidden = q && tr.textContent.toLowerCase().indexOf(q) === -1; });
    });
  });

  // ---- PWA: service worker (static assets only) + install button
  if ('serviceWorker' in navigator && window.isSecureContext) {
    window.addEventListener('load', function () { navigator.serviceWorker.register('/sw.js').catch(function () {}); });
  }
  var deferred = null;
  window.addEventListener('beforeinstallprompt', function (e) {
    e.preventDefault(); deferred = e;
    document.querySelectorAll('[data-install]').forEach(function (b) { b.hidden = false; });
  });
  document.querySelectorAll('[data-install]').forEach(function (b) {
    b.addEventListener('click', function () {
      if (!deferred) return;
      deferred.prompt();
      deferred.userChoice.finally(function () { deferred = null; b.hidden = true; });
    });
  });
})();
