// Kiosk safety: idle logout with warning, no restored pages from the back/forward cache.
(function () {
  window.addEventListener('pageshow', function (e) { if (e.persisted) window.location.reload(); });
  var body = document.body;
  var idle = Number(body.getAttribute('data-idle-minutes') || 0);
  var logoutForm = document.getElementById('logout-form');
  if (idle && logoutForm) {
    var warn = document.getElementById('idle-warn');
    var last = Date.now();
    ['mousemove', 'keydown', 'click', 'touchstart', 'scroll'].forEach(function (ev) {
      document.addEventListener(ev, function () { last = Date.now(); if (warn) warn.classList.remove('show'); }, { passive: true });
    });
    setInterval(function () {
      var left = idle * 60000 - (Date.now() - last);
      if (warn && left < 60000) { warn.classList.add('show'); var s = warn.querySelector('b'); if (s) s.textContent = Math.max(0, Math.ceil(left / 1000)); }
      if (left <= 0) logoutForm.submit();
    }, 1000);
  }
  // Login-link confirmation: token travels in the URL fragment (never sent to the server on GET).
  var tokenField = document.getElementById('login-token');
  if (tokenField) {
    var t = (window.location.hash || '').slice(1);
    tokenField.value = t;
    if (t) history.replaceState(null, '', window.location.pathname);
    else { var f = document.getElementById('confirm-form'); if (f) f.style.display = 'none'; var m = document.getElementById('no-token'); if (m) m.style.display = 'block'; }
  }
  // Confirmation for destructive actions
  document.addEventListener('submit', function (e) {
    var msg = e.target.getAttribute && e.target.getAttribute('data-confirm');
    if (msg && !window.confirm(msg)) e.preventDefault();
  });
  // Recompute split total on payment form
  var split = document.getElementById('split');
  if (split) {
    var upd = function () {
      var total = 0; split.querySelectorAll('input[data-alloc]').forEach(function (i) { total += Number(i.value || 0); });
      var amt = Number((document.getElementById('amount') || {}).value || 0);
      var out = document.getElementById('split-sum'); if (out) out.textContent = '₪' + total.toFixed(2) + ' משויך · ₪' + Math.max(0, amt - total).toFixed(2) + ' יישאר כזכות';
    };
    document.addEventListener('input', upd); upd();
  }
})();
