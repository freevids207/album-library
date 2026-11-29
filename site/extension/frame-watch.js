// frame-watch.js - runs INSIDE anonmp4.art frames (all_frames: true).
//
// The provider's player renders the session failure as text/DOM state. When
// we see it, ask background to re-sync the cookie bridge, and reload the
// frame AT MOST ONCE per session if a session cookie now exists. The reload
// gives the player a fresh one-time ticket (its error says "already used" -
// a replayed ticket never succeeds, only a fresh page load mints a new one).

(() => {
  'use strict';
  if (window.__alpFrame) return;
  window.__alpFrame = true;

  const api = (typeof browser !== 'undefined' && browser.runtime) ? browser : chrome;
  const ERR_RE = /invalid\s*(session|token)|ticket\s*(already\s*)?used|playback\s*ticket|forbidden\s*:\s*playback|session\s*(error|invalid|expired)/i;

  const KEY = 'alp_frame_reloads';
  function reloadBudget() {
    try {
      const n = Number(sessionStorage.getItem(KEY) || '0');
      if (n >= 3) return false; // never loop: max 3 bridge-triggered reloads per tab session
      sessionStorage.setItem(KEY, String(n + 1));
      return true;
    } catch (_) {
      return false; // sessionStorage blocked (partitioned?) - stay safe, do not reload
    }
  }

  let fired = false;
  function check() {
    if (fired) return;
    const t = (document.body && document.body.innerText) || '';
    if (!ERR_RE.test(t)) return;
    fired = true;
    api.runtime.sendMessage({ type: 'frame-error' }).then((res) => {
      // Bridge has a session to inject AND budget remains -> one fresh load
      // re-mints the ticket with the cookie now riding along.
      if (res && res.ok && res.hasSession && reloadBudget()) {
        setTimeout(() => { try { location.reload(); } catch (_) {} }, 600);
      }
    }).catch(() => { /* bridge unavailable: give up quietly */ });
  }

  // ---- AD-OVERLAY / CLICK-HIJACK NEUTRALIZER -------------------------
  // The provider parks an invisible full-screen div[data-cl-overlay] (and
  // similar click-hijack layers) over the player. It swallows the first click
  // and navigates the TOP window to a random ad site - the "it redirects me"
  // symptom. We delete these layers on sight and stop any capture-phase
  // navigate attempt they make. Purely cosmetic/defensive; the real playback
  // fix is background's top-level resolve.
  const AD_SEL = '[data-cl-overlay], [data-ad-overlay], [class*="cl-overlay"], [id*="cl-overlay"], [style*="z-index: 1001"], [style*="z-index:1001"]';
  function stripAds() {
    try {
      const kill = (root) => {
        root.querySelectorAll(AD_SEL).forEach((el) => {
          // Only remove genuinely overlay-ish full-screen layers, never the player.
          const r = el.getBoundingClientRect();
          const fullish = r.width * r.height >= window.innerWidth * window.innerHeight * 0.5;
          if (fullish || el.matches('[data-cl-overlay], [data-ad-overlay]')) el.remove();
        });
        // Ad stacks also hide their layers (and their click/time hijack handlers)
        // inside OPEN shadow roots, which a flat querySelectorAll never sees -
        // walk those too (this is what kept the redirect + hover-seek alive).
        root.querySelectorAll('*').forEach((el) => {
          if (el.shadowRoot) kill(el.shadowRoot);
        });
      };
      kill(document);
    } catch (_) { /* frame torn down */ }
  }
  // Stop ad layers from navigating our top window away from the player.
  try {
    window.addEventListener('beforeunload', (e) => {
      // If the player is still present this is an ad-driven nav; block once.
      if (document.querySelector('video, [class*="jwplayer"], .jw-wrapper')) { e.preventDefault(); e.returnValue = ''; }
    }, { capture: true });
  } catch (_) {}

  const mo = new MutationObserver(() => {
    clearTimeout(mo._t);
    mo._t = setTimeout(() => { stripAds(); check(); }, 400);
  });
  mo.observe(document.documentElement, { childList: true, subtree: true, characterData: true });
  stripAds();
  setInterval(stripAds, 1200);
  setTimeout(check, 2500);
  window.addEventListener('load', () => { stripAds(); setTimeout(check, 1200); });
})();
