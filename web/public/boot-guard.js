/**
 * Boot guard: the first script in <head>, before theme-bootstrap.js and the
 * module entry. If the cabinet never starts (the entry module fails to load or
 * parse, a chunk is blocked, an early throw), the page is otherwise a silent
 * white screen and nothing reaches the server. This file reports what it can
 * to the existing public endpoint and, after WATCHDOG_MS (counted from the
 * start of the navigation, not from this script) without the app's "mounted"
 * signal, reports `boot.timeout` and puts a plain-HTML card over the page.
 *
 * The card depends on what is known. A page that is merely slow, with no script
 * error and no failed same-origin file, gets the neutral "still loading" card
 * (a secondary reload button, and the page keeps loading under it). The
 * "could not load" card is for a hard error, or for a page still not mounted at
 * HARD_FAIL_MS. Either card leaves when the app mounts.
 *
 * Constraints, all deliberate:
 *   - Classic script, ES5 only (var / function): it must run on any iOS.
 *   - Same-origin file, because the production CSP is `script-src 'self'`
 *     without 'unsafe-inline'. Do not inline this into index.html.
 *   - Never reports the query string or the hash of the page: Telegram puts
 *     `tgWebAppData` there. Paths only. URLs in stacks are stripped the same way.
 *   - Everything is wrapped so the guard itself can never throw into the page.
 *
 * The app flips `window.__reiwaBooted = true` after its first commit
 * (`web/src/lib/boot-signal.tsx`) and moves `window.__reiwaBootStage` along:
 * guard -> dom -> load, and entry -> render -> mounted from the bundle.
 * A boot that completes but takes longer than SLOW_MS sends one `boot.slow`
 * report with the stage timings (see timings()).
 * Server side: `src/api/routes/client-errors.ts` logs `kind: boot.*` reports
 * under the prefix `client-boot-error`.
 */
(function () {
  var w = window;
  var d = document;
  if (w.__reiwaBootGuard) return;
  w.__reiwaBootGuard = true;
  w.__reiwaBooted = false;
  w.__reiwaBootStage = 'guard';

  var ENDPOINT = '/api/v1/client-errors';
  var MAX_REPORTS = 5;
  var WATCHDOG_MS = 15000;
  // A page that has not mounted by now, with no error seen, is called failed.
  var HARD_FAIL_MS = 60000;
  // A cabinet that DID mount, but later than this after navigation start, sends
  // one `boot.slow` report with its stage timings: the slow phones we cannot
  // reproduce tell us where their seconds went.
  var SLOW_MS = 4000;
  var GIVE_UP_MS = 300000;

  var startedAt = new Date().getTime();
  var sent = 0;
  var seen = {};
  var lastMessage = '';
  var failed = [];
  var timeoutFired = false;
  var hardError = false;
  var overlay = null;
  var overlayMode = '';

  function elapsed() {
    return new Date().getTime() - startedAt;
  }

  // Milliseconds since the navigation started (performance.now), which is what
  // the visitor has been waiting; this script itself may only start seconds in,
  // behind a slow first byte. Without performance.now: since this script ran.
  function sinceNav() {
    var p = perfNow();
    return p >= 0 ? p : elapsed();
  }

  // Milliseconds since navigation start (performance.now), or -1 without it.
  function perfNow() {
    try {
      if (w.performance && typeof w.performance.now === 'function') return Math.round(w.performance.now());
    } catch (e) {}
    return -1;
  }

  // Stage times, all in ms since navigation start. `guard`, `dom` and `load`
  // are recorded here; `theme` by theme-bootstrap.js (`__reiwaThemeDoneAt`);
  // `entry`, `render`, `mounted` by the bundle (`__reiwaBootTimes`).
  var marks = { guard: perfNow() };

  function cut(value, max) {
    var s = value === undefined || value === null ? '' : String(value);
    return s.length > max ? s.slice(0, max) : s;
  }

  // `?query` and `#fragment` out of anything address-shaped; the Telegram launch
  // parameters out of free text.
  function scrubUrls(text) {
    return String(text)
      .replace(/tgWebApp[A-Za-z]*=[^\s"')]*/g, 'tgWebApp=<redacted>')
      .replace(/([A-Za-z0-9\/_.\-])[?#][^\s"')]*/g, '$1');
  }

  function stripAddress(url) {
    return cut(String(url || '').split('#')[0].split('?')[0], 300);
  }

  function isTelegram() {
    try {
      return /tgWebApp/.test(w.location.hash + w.location.search);
    } catch (e) {
      return false;
    }
  }

  function post(body) {
    try {
      if (w.navigator && w.navigator.sendBeacon && typeof Blob !== 'undefined') {
        if (w.navigator.sendBeacon(ENDPOINT, new Blob([body], { type: 'application/json' }))) return;
      }
    } catch (e) {}
    try {
      if (typeof w.fetch === 'function') {
        w.fetch(ENDPOINT, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: body,
          keepalive: true,
          credentials: 'omit'
        }).catch(function () {});
        return;
      }
    } catch (e) {}
    try {
      var x = new XMLHttpRequest();
      x.open('POST', ENDPOINT, true);
      x.setRequestHeader('Content-Type', 'application/json');
      x.send(body);
    } catch (e) {}
  }

  // `force` skips the per-page cap: boot.timeout and boot.late are one-offs and
  // the point of the guard.
  function report(kind, message, fields, force) {
    try {
      var key = kind + '|' + message + '|' + ((fields && fields.filename) || '') + '|' + ((fields && fields.lineno) || '');
      if (!force) {
        if (seen[key] || sent >= MAX_REPORTS) return;
        seen[key] = true;
        sent += 1;
      }
      var payload = {
        kind: kind,
        surface: isTelegram() ? 'tma' : 'web',
        message: cut(message, 500) || kind,
        url: cut(w.location.pathname, 300),
        userAgent: cut(w.navigator && w.navigator.userAgent, 300),
        stage: cut(w.__reiwaBootStage, 32),
        elapsedMs: sinceNav(),
        readyState: cut(d.readyState, 16),
        online: !!(w.navigator && w.navigator.onLine)
      };
      var k;
      for (k in fields) {
        if (Object.prototype.hasOwnProperty.call(fields, k)) payload[k] = fields[k];
      }
      post(JSON.stringify(payload));
    } catch (e) {}
  }

  function onScriptOrStyleFailure(el) {
    var src = stripAddress(el.src || el.href);
    if (!src) return;
    var same = src.indexOf(w.location.origin) === 0 || src.charAt(0) === '/';
    if (failed.length < 10) failed.push(cut(src.replace(w.location.origin, ''), 120));
    lastMessage = 'resource ' + el.tagName.toLowerCase() + ' failed: ' + src.replace(w.location.origin, '');
    // A blocked telegram.org SDK is routine on some networks; it is listed in
    // the timeout report, not reported on its own.
    if (same) {
      hardError = true;
      report('boot.resource', lastMessage, { filename: cut(src, 300) });
    }
  }

  w.addEventListener(
    'error',
    function (ev) {
      try {
        var target = ev.target;
        if (target && target !== w && target.tagName) {
          var tag = String(target.tagName).toUpperCase();
          if (tag === 'SCRIPT' || tag === 'LINK') onScriptOrStyleFailure(target);
          return;
        }
        var err = ev.error;
        var message = cut(ev.message || (err && err.message) || 'error', 500);
        lastMessage = message;
        hardError = true;
        report('boot.error', scrubUrls(message), {
          filename: stripAddress(ev.filename),
          lineno: ev.lineno > 0 ? ev.lineno : undefined,
          colno: ev.colno > 0 ? ev.colno : undefined,
          errorName: cut(err && err.name, 64) || undefined,
          stack: err && err.stack ? cut(scrubUrls(err.stack), 2048) : undefined
        });
      } catch (e) {}
    },
    true
  );

  w.addEventListener('unhandledrejection', function (ev) {
    try {
      var reason = ev.reason;
      var message = cut(reason && reason.message ? reason.message : reason, 500) || 'unhandled rejection';
      lastMessage = message;
      hardError = true;
      report('boot.rejection', scrubUrls(message), {
        errorName: cut(reason && reason.name, 64) || undefined,
        stack: reason && reason.stack ? cut(scrubUrls(reason.stack), 2048) : undefined
      });
    } catch (e) {}
  });

  d.addEventListener('DOMContentLoaded', function () {
    marks.dom = perfNow();
    if (w.__reiwaBootStage === 'guard') w.__reiwaBootStage = 'dom';
  });
  w.addEventListener('load', function () {
    marks.load = perfNow();
    if (w.__reiwaBootStage === 'guard' || w.__reiwaBootStage === 'dom') w.__reiwaBootStage = 'load';
  });

  function wholeMs(value) {
    return typeof value === 'number' && value >= 0 && value < 3600000 ? Math.round(value) : undefined;
  }

  // Where the boot's time went: navigation milestones, the stage marks, and the
  // first /api/v1/session request. Integers only; a missing one is left out.
  function timings() {
    var out = {};
    function put(key, value) {
      var v = wholeMs(value);
      if (v !== undefined) out[key] = v;
    }
    try {
      put('guard', marks.guard);
      put('theme', w.__reiwaThemeDoneAt);
      put('dom', marks.dom);
      put('load', marks.load);
      var bt = w.__reiwaBootTimes || {};
      put('entry', bt.entry);
      put('render', bt.render);
      put('mounted', bt.mounted);
      var perf = w.performance;
      var nav = perf && perf.getEntriesByType ? perf.getEntriesByType('navigation')[0] : null;
      if (nav) {
        put('ttfb', nav.responseStart);
        put('html', nav.responseEnd);
        put('domInteractive', nav.domInteractive);
      }
      var res = perf && perf.getEntriesByType ? perf.getEntriesByType('resource') : [];
      var i;
      for (i = 0; i < res.length; i += 1) {
        if (res[i].name && res[i].name.indexOf('/api/v1/session') !== -1) {
          put('sessionStart', res[i].startTime);
          put('sessionEnd', res[i].responseEnd);
          break;
        }
      }
    } catch (e) {}
    return out;
  }

  // Names only: which same-origin /assets files the page asked for and how they
  // went. `s` is the transfer size (0 for a cache hit), `t` the duration in ms.
  function resourceSummary() {
    var out = [];
    try {
      var entries = w.performance && w.performance.getEntriesByType ? w.performance.getEntriesByType('resource') : [];
      var prefix = w.location.origin + '/assets/';
      var i;
      for (i = 0; i < entries.length && out.length < 40; i += 1) {
        var e = entries[i];
        if (e.name && e.name.indexOf(prefix) === 0) {
          out.push(cut(e.name.slice(prefix.length).split('?')[0], 80) + ':' + Math.round(e.transferSize || 0) + ':' + Math.round(e.duration || 0));
        }
      }
    } catch (e) {}
    return out;
  }

  function scriptNames() {
    var out = [];
    try {
      var list = d.scripts;
      var i;
      for (i = 0; i < list.length && out.length < 12; i += 1) {
        var src = list[i].src;
        if (src) out.push(cut(src.replace(w.location.origin, '').split('?')[0], 80));
      }
    } catch (e) {}
    return out;
  }

  // mode 'slow': neutral card, the page is still loading under it, secondary
  // reload button. mode 'failed': the page is broken or hopeless, primary button.
  function showOverlay(mode) {
    try {
      if (overlay || !d.body) return;
      overlayMode = mode;
      overlay = d.createElement('div');
      overlay.setAttribute('id', 'reiwa-boot-fallback');
      overlay.style.cssText =
        'position:fixed;left:0;top:0;right:0;bottom:0;z-index:2147483647;display:flex;align-items:center;justify-content:center;' +
        'padding:24px;box-sizing:border-box;background:#0a0a0a;color:#fff;text-align:center;' +
        'font-family:-apple-system,BlinkMacSystemFont,Helvetica,Arial,sans-serif;';
      var box = d.createElement('div');
      box.style.cssText = 'max-width:320px;';
      var title = d.createElement('div');
      title.style.cssText = 'font-size:18px;font-weight:600;margin-bottom:16px;';
      title.appendChild(
        d.createTextNode(mode === 'slow' ? 'Загрузка идёт дольше обычного, подождите' : 'Не удалось загрузить личный кабинет')
      );
      var button = d.createElement('button');
      button.style.cssText =
        mode === 'slow'
          ? 'font-size:15px;padding:10px 22px;border:1px solid #3a3a3a;border-radius:12px;background:transparent;color:#b5b5b5;'
          : 'font-size:16px;padding:12px 24px;border:0;border-radius:12px;background:#4a6fff;color:#fff;';
      button.appendChild(d.createTextNode('Перезагрузить'));
      button.addEventListener('click', function () {
        try {
          var loc = w.location;
          loc.replace(loc.pathname + (loc.search ? loc.search + '&' : '?') + '_r=' + new Date().getTime() + loc.hash);
        } catch (e) {
          w.location.reload();
        }
      });
      box.appendChild(title);
      box.appendChild(button);
      if (mode !== 'slow' && lastMessage) {
        var note = d.createElement('div');
        note.style.cssText = 'margin-top:16px;font-size:12px;color:#8a8a8a;word-break:break-word;';
        note.appendChild(d.createTextNode(cut(scrubUrls(lastMessage), 160)));
        box.appendChild(note);
      }
      overlay.appendChild(box);
      d.body.appendChild(overlay);
    } catch (e) {}
  }

  function hideOverlay() {
    try {
      if (overlay && overlay.parentNode) overlay.parentNode.removeChild(overlay);
    } catch (e) {}
    overlay = null;
    overlayMode = '';
  }

  // The card that fits what is known now: failed on a hard error or at
  // HARD_FAIL_MS, otherwise the neutral one. Swaps a showing card when that changes.
  function syncOverlay(t) {
    var want = hardError || t >= HARD_FAIL_MS ? 'failed' : 'slow';
    if (overlay && overlayMode === want) return;
    hideOverlay();
    showOverlay(want);
  }

  function extras() {
    var controlled = 0;
    try {
      controlled = w.navigator.serviceWorker && w.navigator.serviceWorker.controller ? 1 : 0;
    } catch (e) {}
    return {
      scripts: scriptNames(),
      assets: resourceSummary(),
      failed: failed.slice(0),
      swControlled: controlled,
      esModules: 'noModule' in d.createElement('script') ? 1 : 0
    };
  }

  var finished = false;
  var timer = w.setInterval(function () {
    try {
      if (finished) return;
      if (w.__reiwaBooted === true) {
        finished = true;
        w.clearInterval(timer);
        hideOverlay();
        if (timeoutFired) {
          report('boot.late', 'app mounted after the boot timeout', { timings: timings() }, true);
          return;
        }
        var bt = w.__reiwaBootTimes || {};
        var mountedAt = typeof bt.mounted === 'number' ? bt.mounted : perfNow();
        if (mountedAt < 0) mountedAt = elapsed();
        if (mountedAt > SLOW_MS) {
          var slow = extras();
          slow.timings = timings();
          slow.mountedMs = Math.round(mountedAt);
          report('boot.slow', 'app mounted after ' + Math.round(mountedAt) + ' ms', slow, true);
        }
        return;
      }
      var t = sinceNav();
      if (!timeoutFired && t >= WATCHDOG_MS) {
        timeoutFired = true;
        var fields = extras();
        report('boot.timeout', lastMessage ? 'boot timeout after: ' + lastMessage : 'boot timeout', fields, true);
      }
      if (timeoutFired) syncOverlay(t);
      if (t >= GIVE_UP_MS) w.clearInterval(timer);
    } catch (e) {}
  }, 250);
})();
