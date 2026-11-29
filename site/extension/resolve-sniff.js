// resolve-sniff.js - MAIN world, document_start (registered in the manifest).
//
// WHY THIS EXISTS (download fix, 2026-11-01): the /video-api playback ticket
// is ONE-SHOT. The player spends it the moment its scripts run, so any
// "inject a POST after the page loaded" resolve could only lose the race and
// got {"status":"error","error":"Forbidden: Playback ticket already used or
// invalid session."} - the download queue then had NO url to hand the
// downloader ("watching works, downloading does not" - owner). Watching works
// because the PLAYER'S OWN exchange succeeds, so we simply RECORD its
// response here and background reads it out of the tab (world:'MAIN').
//
// Constraints: observer only - never mutates requests or responses, never
// blocks; wraps fetch/XHR before any page script runs (document_start),
// which is only possible in the page's MAIN world (content scripts' default
// isolated world cannot see the player's calls).
(() => {
  'use strict';
  try {
    if (window.__alpSniff) return;
    window.__alpSniff = true;

    const keep = (j) => {
      try {
        if (j && typeof j === 'object') window.__alpVideoApiJson = { json: j, at: Date.now() };
      } catch (_) { /* torn down */ }
    };
    const isVideoApi = (u) => /\/video-api/.test(String(u || ''));

    const origFetch = window.fetch;
    if (typeof origFetch === 'function') {
      window.fetch = function (input) {
        let u = '';
        try { u = typeof input === 'string' ? input : (input && input.url) || ''; } catch (_) {}
        const p = origFetch.apply(this, arguments);
        if (isVideoApi(u)) {
          p.then((r) => { try { r.clone().json().then(keep).catch(() => {}); } catch (_) {} }).catch(() => {});
        }
        return p;
      };
    }

    const origOpen = XMLHttpRequest.prototype.open;
    const origSend = XMLHttpRequest.prototype.send;
    XMLHttpRequest.prototype.open = function (m, u) {
      this.__alpU = u;
      return origOpen.apply(this, arguments);
    };
    XMLHttpRequest.prototype.send = function () {
      if (isVideoApi(this.__alpU)) {
        this.addEventListener('load', function () {
          try { keep(JSON.parse(this.responseText)); } catch (_) {}
        });
      }
      return origSend.apply(this, arguments);
    };

    // ---- redirect guard (owner rule: "do not let the popup redirect me at
    // all"). MAIN-world, document_start - so these hooks are in place BEFORE
    // the ad stack runs. Complements background's DNR block (which also catches
    // location jumps we cannot hook); here we stop popups and link hops BEFORE
    // anything opens. Same-site navigation is always allowed.
    const okHost = (h) => /(^|\.)anonmp4\.(art|to)$/.test(h);
    const safeNav = (href) => {
      try {
        const u = new URL(String(href), location.href);
        if (!/^https?:$/.test(u.protocol)) return true; // about:blank etc - DNR covers where it lands
        return okHost(u.hostname);
      } catch (_) { return true; }
    };
    try {
      const origOpen = window.open;
      window.open = function (target) {
        try { if (target != null && !safeNav(target)) return null; } catch (_) {}
        return origOpen.apply(this, arguments);
      };
    } catch (_) { /* window.open not wrappable */ }
    try {
      document.addEventListener('click', (e) => {
        try {
          if (e.defaultPrevented) return;
          const a = e.target && e.target.closest ? e.target.closest('a[href]') : null;
          if (!a || !a.href) return;
          if (!safeNav(a.href)) { e.preventDefault(); e.stopImmediatePropagation(); }
        } catch (_) { /* torn down */ }
      }, true);
    } catch (_) {}
  } catch (_) { /* never break the page */ }
})();
