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
    if (String(form.getAttribute('method') || '').toLowerCase() === 'post') {
      var btn = e.submitter || form.querySelector('button[type="submit"], button:not([type])');
      if (btn) setTimeout(function () { btn.setAttribute('aria-busy', 'true'); btn.disabled = true; }, 0);
    }
  });

  // ---- payment split helper: live total, one-tap amounts, "fill" per charge, automatic split from the server rules
  var split = document.getElementById('split');
  if (split) {
    var amountEl = document.getElementById('amount');
    var allocs = function () { return split.querySelectorAll('input[data-alloc]'); };
    var manual = false, timer = null;
    var upd = function () {
      var total = 0; allocs().forEach(function (i) { total += Number(i.value || 0); });
      var amt = Number((amountEl || {}).value || 0);
      var out = document.getElementById('split-sum');
      if (!out) return;
      var left = amt - total;
      out.className = total > amt + 0.001 ? 'bad' : '';
      out.innerHTML = '';
      var b = document.createElement('b'); b.textContent = '₪' + total.toFixed(2) + ' משויך';
      out.appendChild(b);
      out.appendChild(document.createTextNode(total > amt + 0.001 ? ' · השיוך גבוה מהסכום שהתקבל' : (left > 0.001 ? ' · ₪' + left.toFixed(2) + ' יישמר כזכות לדירה' : ' · הכל משויך')));
    };
    var autoSplit = function () {
      var url = split.getAttribute('data-suggest-url');
      if (!url || !amountEl) return;
      var v = Number(amountEl.value || 0);
      if (!(v > 0)) { allocs().forEach(function (i) { i.value = ''; }); upd(); return; }
      fetch(url + '?amount=' + encodeURIComponent(v.toFixed(2)), { credentials: 'same-origin' }).then(function (r) { return r.json(); }).then(function (d) {
        if (manual) return;
        allocs().forEach(function (i) { i.value = ''; });
        (d.allocations || []).forEach(function (a) { var i = split.querySelector('input[name="alloc_' + a.chargeId + '"]'); if (i) i.value = (a.amount / 100).toFixed(2); });
        upd();
      }).catch(function () {});
    };
    if (amountEl && split.getAttribute('data-suggest-url')) {
      amountEl.addEventListener('input', function () { clearTimeout(timer); timer = setTimeout(autoSplit, 250); });
      if (amountEl.value && !split.querySelector('input[data-alloc]:not([value=""])')) autoSplit();
    }
    split.addEventListener('input', function (e) { if (e.target.hasAttribute && e.target.hasAttribute('data-alloc')) manual = true; upd(); });
    split.addEventListener('click', function (e) {
      var t = e.target.closest ? e.target.closest('[data-set-amount],[data-fill],[data-auto-split]') : null;
      if (!t) return;
      if (t.hasAttribute('data-set-amount') && amountEl) { amountEl.value = t.getAttribute('data-set-amount'); manual = false; autoSplit(); amountEl.focus(); }
      if (t.hasAttribute('data-fill')) { var inp = t.parentNode.querySelector('input[data-alloc]'); if (inp) { inp.value = t.getAttribute('data-fill'); manual = true; } }
      if (t.hasAttribute('data-auto-split')) { manual = false; autoSplit(); }
      upd();
    });
    upd();
  }

  // ---- search over cards: <input data-filter-cards="#grid"> filters children with data-search
  document.querySelectorAll('input[data-filter-cards]').forEach(function (inp) {
    var target = document.querySelector(inp.getAttribute('data-filter-cards'));
    if (!target) return;
    inp.addEventListener('input', function () {
      var q = inp.value.trim().toLowerCase();
      target.querySelectorAll('[data-search]').forEach(function (el) { el.hidden = q && el.getAttribute('data-search').toLowerCase().indexOf(q) === -1; });
    });
  });

  // ---- success messages fade away; errors stay until read
  document.querySelectorAll('.flash.ok[role="status"]').forEach(function (f) {
    setTimeout(function () { f.classList.add('fade'); setTimeout(function () { f.remove(); }, 400); }, 6000);
  });

  // ---- client-side list filter: <input data-filter="#list">
  document.querySelectorAll('input[data-filter]').forEach(function (inp) {
    var target = document.querySelector(inp.getAttribute('data-filter'));
    if (!target) return;
    inp.addEventListener('input', function () {
      var q = inp.value.trim().toLowerCase();
      target.querySelectorAll('tbody tr').forEach(function (tr) { tr.hidden = q && tr.textContent.toLowerCase().indexOf(q) === -1; });
    });
  });

  // ---- upload fields: Hebrew drop zone with file name/size and a clear button
  document.querySelectorAll('[data-dropzone]').forEach(function (dz) {
    var input = dz.querySelector('input[type="file"]');
    var box = dz.querySelector('.dz-file');
    var show = function () {
      var f = input.files && input.files[0];
      dz.classList.toggle('has-file', !!f);
      if (box) box.hidden = !f;
      if (f) {
        dz.querySelector('.dz-name').textContent = f.name;
        var kb = f.size / 1024;
        dz.querySelector('.dz-size').textContent = kb > 1024 ? (kb / 1024).toFixed(1) + ' MB' : Math.max(1, Math.round(kb)) + ' KB';
      }
    };
    input.addEventListener('change', show);
    ['dragenter', 'dragover'].forEach(function (ev) { dz.addEventListener(ev, function (e) { e.preventDefault(); dz.classList.add('drag'); }); });
    ['dragleave', 'drop'].forEach(function (ev) { dz.addEventListener(ev, function () { dz.classList.remove('drag'); }); });
    dz.addEventListener('drop', function (e) {
      e.preventDefault();
      if (e.dataTransfer && e.dataTransfer.files.length) { try { input.files = e.dataTransfer.files; } catch (err) {} show(); }
    });
    var clear = dz.querySelector('.dz-clear');
    if (clear) clear.addEventListener('click', function () { input.value = ''; show(); input.focus(); });
  });

  // ---- show / hide password
  document.querySelectorAll('[data-pw-toggle]').forEach(function (b) {
    b.addEventListener('click', function () {
      var i = document.getElementById(b.getAttribute('data-pw-toggle'));
      if (!i) return;
      var show = i.type === 'password';
      i.type = show ? 'text' : 'password';
      b.setAttribute('aria-pressed', String(show));
      b.setAttribute('aria-label', show ? 'הסתרת הסיסמה' : 'הצגת הסיסמה');
    });
  });

  // ---- template variables: click to insert at the cursor
  document.querySelectorAll('[data-insert]').forEach(function (b) {
    b.addEventListener('click', function () {
      var t = document.getElementById(b.getAttribute('data-target'));
      if (!t) return;
      var v = b.getAttribute('data-insert'), st = t.selectionStart || t.value.length, en = t.selectionEnd || st;
      t.value = t.value.slice(0, st) + v + t.value.slice(en);
      t.focus(); t.selectionStart = t.selectionEnd = st + v.length;
    });
  });

  // ---- date range shortcuts: <button data-from="…" data-to="…" data-form="#id">
  document.querySelectorAll('[data-from][data-to]').forEach(function (b) {
    b.addEventListener('click', function () {
      var f = document.querySelector(b.getAttribute('data-form'));
      if (!f) return;
      f.querySelector('[name="from"]').value = b.getAttribute('data-from');
      f.querySelector('[name="to"]').value = b.getAttribute('data-to');
      if (b.hasAttribute('data-submit')) f.submit();
    });
  });

  // ---- "all apartments" switch disables the individual list
  document.querySelectorAll('[data-all-toggle]').forEach(function (cb) {
    var target = document.querySelector(cb.getAttribute('data-all-toggle'));
    var sync = function () { if (target) { target.setAttribute('aria-disabled', String(cb.checked)); } };
    cb.addEventListener('change', sync); sync();
  });

  // ---- "רישום חוב": show/hide plan fields and preview the payment period live
  var debt = document.querySelector('[data-debt-form]');
  if (debt) {
    var HEB = ['ינואר', 'פברואר', 'מרץ', 'אפריל', 'מאי', 'יוני', 'יולי', 'אוגוסט', 'ספטמבר', 'אוקטובר', 'נובמבר', 'דצמבר'];
    var val = function (n) { var el = debt.querySelector('[name="' + n + '"]:checked') || debt.querySelector('[name="' + n + '"]'); return el ? el.value : ''; };
    var money = function (a) { return '₪' + (a / 100).toLocaleString('en-US', { minimumFractionDigits: a % 100 ? 2 : 0, maximumFractionDigits: 2 }); };
    var monthName = function (ym, add) { var y = Number(ym.slice(0, 4)), m = Number(ym.slice(5, 7)) - 1 + add; y += Math.floor(m / 12); m = ((m % 12) + 12) % 12; return HEB[m] + ' (' + (m + 1) + ') ' + y; };
    var desc = debt.querySelector('[name="description"]');
    var renderDebt = function () {
      var planOn = val('pay') === 'plan';
      debt.querySelector('[data-plan-fields]').hidden = !planOn;
      var by = val('by');
      debt.querySelectorAll('[data-by]').forEach(function (el) { el.hidden = el.getAttribute('data-by') !== by; });
      var principal = Math.round(Number(val('amount') || 0) * 100);
      debt.querySelectorAll('input[name="include"]:checked').forEach(function (c) { principal += Math.round(Number(c.getAttribute('data-open')) * 100); });
      var out = document.getElementById('plan-preview');
      if (!out) return;
      out.textContent = '';
      if (!planOn) { out.hidden = true; return; }
      out.hidden = false;
      if (!(principal > 0)) { out.textContent = 'הזינו סכום חוב כדי לראות את לוח התשלומים.'; return; }
      var n, inst;
      if (by === 'count') { n = Math.max(1, Number(val('count')) || 1); inst = Math.ceil(principal / n); n = Math.ceil(principal / inst); }
      else { inst = Math.round(Number(val('installment') || 0) * 100); if (!(inst > 0)) { out.textContent = 'הזינו סכום חודשי.'; return; } n = Math.ceil(principal / inst); }
      var last = principal - inst * (n - 1);
      var first = val('firstMonth'), day = val('firstDay');
      var b = document.createElement('b');
      b.textContent = 'סה״כ ' + money(principal) + ' · ' + n + (n === 1 ? ' תשלום' : ' תשלומים');
      out.appendChild(b);
      out.appendChild(document.createElement('br'));
      out.appendChild(document.createTextNode('מ־' + day + ' ב' + monthName(first, 0) + (n > 1 ? ' עד ' + day + ' ב' + monthName(first, n - 1) : '')));
      out.appendChild(document.createElement('br'));
      out.appendChild(document.createTextNode(n > 1 ? (last === inst ? n + ' × ' + money(inst) : (n - 1) + ' × ' + money(inst) + ' ותשלום אחרון ' + money(last)) : 'תשלום אחד של ' + money(principal)));
      if (n > 120) out.appendChild(document.createTextNode(' · יותר מ-120 תשלומים – יש להגדיל את הסכום החודשי'));
    };
    debt.addEventListener('input', renderDebt); debt.addEventListener('change', renderDebt);
    debt.querySelectorAll('[name="kind"]').forEach(function (r) {
      r.addEventListener('change', function () {
        if (!desc) return;
        if (r.value === 'other' && desc.value === 'חוב קודם') desc.value = '';
        if (r.value === 'opening' && !desc.value) desc.value = 'חוב קודם';
      });
    });
    renderDebt();
  }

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
