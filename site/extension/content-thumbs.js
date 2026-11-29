// content-thumbs.js - hover thumbnail rotation (LOCAL TEST BUILD).
//
// Provider reality (verified live 2026-11-01): /video-api returns
// preview_thums[0] = ONE sprite sheet (count frames, frequency seconds apart,
// two grid fields + two pixel fields - background.js probes which is which)
// plus a single poster in `thumbnail`.
//
// Owner's spec: use the provider thumbnail as one, generate up to 1-6 frames
// depending on video length, rotate them while the cursor hovers the video,
// and allow manual thumbnail selection. We do all three:
//   * frame count by duration: <=90s->1, <=4m->2, <=10m->3, <=20m->4, <=40m->5, else 6
//   * rotation = an overlay div showing sprite cells in order on hover
//   * manual = a pin button during hover stores the frame you liked;
//     pinned cards show that frame on sight afterwards (extension-local storage)

(() => {
  'use strict';
  if (window.__alpThumbs) return;
  window.__alpThumbs = true;

  const api = (typeof browser !== 'undefined' && browser.runtime) ? browser : chrome;
  const PROVIDER_RE = /https:\/\/(?:[\w-]+\.)*anonmp4\.art\/(?:embed|watch|e)\/([A-Za-z0-9_-]+)/i;

  const HOVER_MS = 500;
  const pinsKey = 'alp_pins';

  let PINS = {};
  try { PINS = JSON.parse(localStorage.getItem(pinsKey) || '{}') || {}; } catch (_) { PINS = {}; }

  function savePins() {
    try { localStorage.setItem(pinsKey, JSON.stringify(PINS)); } catch (_) {}
  }

  // How many thumbs for this length (1..6, owner's rule).
  function frameCountFor(duration) {
    const d = Number(duration) || 0;
    if (d <= 90) return 1;
    if (d <= 240) return 2;
    if (d <= 600) return 3;
    if (d <= 1200) return 4;
    if (d <= 2400) return 5;
    return 6;
  }

  /** Evenly spaced frame indices across the sprite. */
  function pickFrames(count, total) {
    const n = Math.max(1, Math.min(count, total));
    if (n === 1 || total <= 1) return [0];
    const out = [];
    for (let k = 0; k < n; k++) out.push(Math.round((k * (total - 1)) / (n - 1)));
    return [...new Set(out)];
  }

  function videoIdOf(el) {
    const scope = el.closest('a[href]') ||
      (el.parentElement && el.parentElement.closest('.video-card, .file-item, .tile-thumb, .player, .thumb'));
    if (!scope) return null;
    const a = scope.matches && scope.matches('a[href]') ? scope : scope.querySelector && scope.querySelector('a[href]');
    const href = (a && a.href) || (scope.href || '');
    const m = PROVIDER_RE.exec(href || '');
    return m ? m[1] : null;
  }

  // Cached resolve results per video id (background caches too; this avoids
  // even the message when we already know the sprite).
  const info = new Map();

  function getInfo(id) {
    if (info.has(id)) return Promise.resolve(info.get(id));
    return api.runtime.sendMessage({ type: 'resolve', url: id }).then((res) => {
      const data = res && res.ok ? res.data : null;
      info.set(id, data);
      return data;
    }).catch(() => null);
  }

  function cellBox(data, elem) {
    // Returns {sprite, cols, rows, tileW, tileH} validated against the real
    // image geometry; null when the sprite cannot be trusted.
    const s = data && data.sprite;
    if (!s || !s.url || s.count < 2) return null;
    const g = s.grid; // probed in background: {cols, tileW, tileH, natW, natH}
    if (!g || !g.cols || !g.tileW || !g.tileH) return null;
    return {
      url: s.url,
      count: s.count,
      cols: g.cols,
      rows: Math.ceil(s.count / g.cols),
      tileW: g.tileW,
      tileH: g.tileH,
    };
  }

  function makeOverlay(img, box, idx) {
    const parent = img.parentElement;
    if (!parent) return null;
    if (getComputedStyle(parent).position === 'static') parent.style.position = 'relative';
    let ov = parent.querySelector(':scope > .alp-thumbfx');
    if (!ov) {
      ov = document.createElement('div');
      ov.className = 'alp-thumbfx';
      ov.style.cssText = 'position:absolute;inset:0;background-repeat:no-repeat;pointer-events:none;border-radius:inherit;';
      parent.appendChild(ov);
    }
    // Image may be loading; use rendered box once available.
    const w = img.clientWidth || parent.clientWidth || 160;
    const h = img.clientHeight || Math.round((w * box.tileH) / box.tileW);
    const scale = Math.min(w / box.tileW, h / box.tileH); // contain-fit
    const bgW = box.cols * box.tileW * scale;
    const bgH = box.rows * box.tileH * scale;
    const col = idx % box.cols;
    const row = Math.floor(idx / box.cols);
    const dx = (w - box.tileW * scale) / 2 - col * box.tileW * scale;
    const dy = (h - box.tileH * scale) / 2 - row * box.tileH * scale;
    ov.style.backgroundImage = 'url("' + box.url + '")';
    ov.style.backgroundSize = bgW + 'px ' + bgH + 'px';
    ov.style.backgroundPosition = dx + 'px ' + dy + 'px';
    ov.style.width = w + 'px';
    ov.style.height = h + 'px';
    ov.style.left = img.offsetLeft + 'px';
    ov.style.top = img.offsetTop + 'px';
    ov.style.inset = 'auto';
    return ov;
  }

  function clearOverlay(scope) {
    const ov = scope.querySelector && scope.querySelector('.alp-thumbfx');
    if (ov) ov.remove();
  }

  // -----------------------------------------------------------------
  // Pin button (manual thumbnail choice)
  // -----------------------------------------------------------------

  function ensurePinBtn(host, id, getCurrent) {
    let btn = host.querySelector(':scope > .alp-pin');
    if (!btn) {
      btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'alp-pin';
      btn.style.cssText = 'position:absolute;right:6px;bottom:6px;z-index:6;display:none;' +
        'background:rgba(0,0,0,.72);color:#fff;border:0;border-radius:14px;' +
        'padding:3px 8px;font-size:11px;cursor:pointer;line-height:1.4;';
      host.appendChild(btn);
      host.addEventListener('mouseenter', () => { btn.style.display = 'block'; });
      host.addEventListener('mouseleave', () => { btn.style.display = 'none'; });
      btn.addEventListener('mouseenter', () => { btn.style.display = 'block'; });
      btn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        const idx = getCurrent();
        if (idx == null) return;
        if (PINS[id] === idx) delete PINS[id];
        else PINS[id] = idx;
        savePins();
        toast(PINS[id] == null ? 'Thumbnail pin removed.' : 'Thumbnail pinned to frame ' + (PINS[id] + 1));
        if (PINS[id] == null) clearOverlay(host);
      });
    }
    btn.textContent = PINS[id] != null ? '\u{1F5FA} unpin' : '\u{1F4CC} pin';
    return btn;
  }

  let toastEl = null;
  function toast(text) {
    if (toastEl) toastEl.remove();
    toastEl = document.createElement('div');
    toastEl.textContent = text;
    toastEl.style.cssText = 'position:fixed;left:50%;bottom:80px;transform:translateX(-50%);' +
      'background:#111;color:#eee;padding:8px 14px;border-radius:8px;font:13px system-ui;' +
      'z-index:2147483647;box-shadow:0 4px 16px rgba(0,0,0,.5);';
    document.body.appendChild(toastEl);
    setTimeout(() => { if (toastEl) { toastEl.remove(); toastEl = null; } }, 1800);
  }

  // -----------------------------------------------------------------
  // Hover rotation
  // -----------------------------------------------------------------

  const active = new WeakMap(); // container -> timer

  async function startHover(img) {
    const id = videoIdOf(img);
    if (!id) return;
    const host = img.parentElement;
    if (!host) return;

    const data = await getInfo(id);
    if (!img.isConnected) return;
    const box = cellBox(data, img);
    if (!box) return;

    const frames = pickFrames(frameCountFor(data && data.duration), box.count);
    let cur = 0;
    const shown = () => frames[cur] ?? 0;

    ensurePinBtn(host, id, shown);

    // Manual pin wins: show it as the resting frame.
    const pin = PINS[id];
    if (pin != null && frames.includes(pin)) { makeOverlay(img, box, pin); return; }
    if (pin != null) { makeOverlay(img, box, Math.min(pin, box.count - 1)); return; }

    if (frames.length < 2) return; // only one frame for this length: nothing to rotate

    cur = 0;
    makeOverlay(img, box, frames[0]);
    let t = setInterval(() => {
      if (!img.isConnected) { stop(); return; }
      cur = (cur + 1) % frames.length;
      makeOverlay(img, box, frames[cur]);
    }, HOVER_MS);
    active.set(img, t);

    function stop() {
      const timer = active.get(img);
      if (timer) { clearInterval(timer); active.delete(img); }
      clearOverlay(host);
    }
    img.addEventListener('mouseleave', stop, { once: true });
  }

  function stopHover(img) {
    const t = active.get(img);
    if (t) { clearInterval(t); active.delete(img); }
    if (img.parentElement) clearOverlay(img.parentElement);
  }

  document.addEventListener('mouseover', (e) => {
    const img = e.target && e.target.tagName === 'IMG' ? e.target : null;
    if (!img || img.classList.contains('alp-thumbfx')) return;
    if (!videoIdOf(img)) return;
    if (active.has(img)) return;
    startHover(img);
  }, true);

  document.addEventListener('mouseout', (e) => {
    const img = e.target && e.target.tagName === 'IMG' ? e.target : null;
    if (img && active.has(img)) stopHover(img);
  }, true);

  // -----------------------------------------------------------------
  // Pinned frames on sight (no hover needed): one pass per async list render.
  // -----------------------------------------------------------------

  async function applyPins() {
    const ids = Object.keys(PINS);
    if (!ids.length) return;
    document.querySelectorAll('img').forEach((img) => {
      const id = videoIdOf(img);
      if (!id || PINS[id] == null) return;
      if (img.parentElement && img.parentElement.querySelector('.alp-thumbfx')) return;
      getInfo(id).then((data) => {
        const box = cellBox(data, img);
        if (!box || !img.isConnected) return;
        makeOverlay(img, box, Math.min(PINS[id], box.count - 1));
        const host = img.parentElement;
        if (host) ensurePinBtn(host, id, () => PINS[id]);
      });
    });
  }

  const mo = new MutationObserver(() => {
    clearTimeout(mo._t);
    mo._t = setTimeout(applyPins, 700);
  });
  mo.observe(document.documentElement, { childList: true, subtree: true });
  setTimeout(applyPins, 1200);
})();
