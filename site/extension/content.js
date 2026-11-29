// content.js - Album Library Player (LOCAL TEST BUILD).
//
// Runs on every http(s) page. Two jobs:
//   1. INLINE PLAYER: click on any provider link (embed/watch) -> a fixed
//      centered overlay with an <iframe> instead of leaving the page. The
//      invalid-token problem inside that iframe is fixed by background.js's
//      cookie bridge (DNR header injection), not here.
//   2. DOWNLOAD PANEL: a floating pill that lists every provider video on the
//      page with checkboxes -> "Download selected" queues them
//      FIRST-COME-FIRST-SERVED in background (one at a time). Downloads are
//      DIRECT: the provider's own file URL handed to the browser's downloader.
//
// Deliberately NOT touching any site code: the extension works on our site,
// the preview site, or any other page that links to anonmp4.art.

(() => {
  'use strict';
  if (window.__alpLoaded) return;
  window.__alpLoaded = true;
  // LOCAL TEST BUILD marker: proves the content script actually injected on
  // this page (invisible to page JS - isolated world - but shows in console).
  console.log('[ALP] content on', location.href);

  const PROVIDER_RE = /https:\/\/(?:[\w-]+\.)*anonmp4\.art\/(embed|watch|e)\/([A-Za-z0-9_-]+)/i;
  const api = (typeof browser !== 'undefined' && browser.runtime) ? browser : chrome;

  // ---- Title extraction (v6: "the injection isn't showing the file names,
  // only some random download buttons") -------------------------------------
  // Button words are NOT file names: an anchor that says "Watch/Download" or
  // a bare thumbnail must never become the row label or the saved filename.
  const GENERIC_LABEL_RE = /^(?:watch\/download|open on anonmp4|open on anon|view|watch|play|download(?:\s+selected)?|open|details?|more|go|see|click here|here|\u2B07(?:\s*download)?(?:\s*\(\d+\))?)$/i;
  // The provider appends " - AnonMP4" to its page titles - never part of the
  // owner's file name.
  const PROVIDER_SUFFIX_RE = /\s+[\u2014\u2013-]\s*anonmp4(?:\.art|\.to)?\s*$/i;
  const TITLE_SEL = '[data-title], .title, .name, .fname, .filename';

  function cleanTitle(s) {
    s = String(s || '').replace(/\s+/g, ' ').trim().slice(0, 160);
    return s.replace(PROVIDER_SUFFIX_RE, '').trim();
  }

  /** 0 = not a name, 1 = id-shaped, 2 = a real file name. */
  function scoreTitle(t) {
    if (!t || GENERIC_LABEL_RE.test(t)) return 0;
    if (/^[A-Za-z0-9_-]{10,}$/.test(t)) return 1;
    return 2;
  }

  /** Every plausible name around this anchor, best sources first via score. */
  function bestTitleFor(a) {
    let best = '';
    let bestScore = 0;
    const consider = (raw) => {
      const s = cleanTitle(raw);
      const sc = scoreTitle(s);
      if (sc > bestScore) { best = s; bestScore = sc; }
    };
    if (a.getAttribute) {
      consider(a.getAttribute('data-title'));
      const inner = a.querySelector && a.querySelector(TITLE_SEL);
      if (inner) consider(inner.getAttribute('data-title') || inner.textContent);
      consider(a.getAttribute('aria-label'));
      consider(a.getAttribute('title'));
      const img = a.querySelector && a.querySelector('img');
      if (img) consider(img.alt);
      consider(a.textContent);
      // Nearest card/row: on our site the thumbnail anchor carries no text,
      // but its card holds the real file name.
      const card = a.closest && a.closest('[data-title], .video-card, .file-row, li, tr, article, .row');
      if (card) {
        consider(card.getAttribute('data-title'));
        const t = card.querySelector && card.querySelector(TITLE_SEL);
        if (t) consider(t.getAttribute('data-title') || t.textContent);
      }
    }
    return best;
  }

  // ---------------------------------------------------------------------------
  // Inline player overlay
  // ---------------------------------------------------------------------------

  let overlay = null;

  function embedUrlOf(href) {
    const m = PROVIDER_RE.exec(href);
    if (!m) return null;
    return 'https://anonmp4.art/embed/' + m[2];
  }

  function closeOverlay() {
    if (!overlay) return;
    const ifr = overlay.querySelector('iframe');
    if (ifr) ifr.src = 'about:blank'; // stop playback immediately
    overlay.remove();
    overlay = null;
    document.removeEventListener('keydown', onEsc, true);
  }

  function onEsc(e) {
    if (e.key === 'Escape') { e.stopPropagation(); closeOverlay(); }
  }

  function openOverlay(embedUrl, title) {
    closeOverlay();
    const wrap = document.createElement('div');
    wrap.style.cssText = [
      'position:fixed', 'inset:0', 'z-index:2147483646',
      'background:rgba(0,0,0,.82)', 'display:flex', 'flex-direction:column',
      'align-items:center', 'justify-content:center', 'padding:12px',
      'font-family:system-ui,sans-serif',
    ].join(';');

    const bar = document.createElement('div');
    bar.style.cssText = 'display:flex;gap:8px;align-items:center;width:min(960px,96vw);margin-bottom:8px;color:#eee;font-size:13px;';

    const label = document.createElement('div');
    label.style.cssText = 'flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;';
    label.textContent = title || 'Player';
    bar.appendChild(label);

    const mkBtn = (text, fn) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.textContent = text;
      b.style.cssText = 'background:#2a2a2e;color:#eee;border:1px solid #444;border-radius:6px;padding:5px 10px;font-size:12px;cursor:pointer;';
      b.addEventListener('click', fn);
      bar.appendChild(b);
      return b;
    };

    // Direct download of THIS video, straight from the overlay (owner:
    // "the download button is direct download like what other browsers extract").
    mkBtn('\u2B07 Download', () => {
      api.runtime.sendMessage({ type: 'download', url: embedUrl, title: title || '' })
        .then(() => flashPill())
        .catch(() => {});
    });
    mkBtn('Open on anonmp4', () => { window.open(embedUrl, '_blank', 'noopener'); });
    mkBtn('\u00D7', closeOverlay);

    const frameBox = document.createElement('div');
    frameBox.style.cssText = 'width:min(960px,96vw);aspect-ratio:16/9;background:#000;border-radius:10px;overflow:hidden;box-shadow:0 10px 40px rgba(0,0,0,.6);';
    const ifr = document.createElement('iframe');
    ifr.src = embedUrl;
    // Same click/popup hijack guard as the site's video page: scripts and the
    // player's own session yes, popups and top-level navigation no.
    ifr.setAttribute('sandbox', 'allow-scripts allow-same-origin allow-forms allow-presentation');
    ifr.allow = 'autoplay; fullscreen; encrypted-media; picture-in-picture';
    ifr.setAttribute('allowfullscreen', '');
    ifr.style.cssText = 'width:100%;height:100%;border:0;display:block;';
    frameBox.appendChild(ifr);

    const hint = document.createElement('div');
    hint.style.cssText = 'color:#9a9a9a;font-size:11px;margin-top:8px;';
    hint.textContent = 'Esc closes \u00B7 playing inline via the extension';

    wrap.appendChild(bar);
    wrap.appendChild(frameBox);
    wrap.appendChild(hint);
    wrap.addEventListener('click', (e) => { if (e.target === wrap) closeOverlay(); });
    document.documentElement.appendChild(wrap);
    overlay = wrap;
    document.addEventListener('keydown', onEsc, true);
  }

  // Capture phase on the way DOWN: stopPropagation here keeps the site's own
  // onclick (popup opener) from ever seeing the event, so exactly one player
  // opens - ours. Modified clicks (ctrl/middle) still pass through untouched.
  document.addEventListener('click', (e) => {
    if (overlay) return;
    if (e.button !== 0 || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
    const a = e.target && e.target.closest ? e.target.closest('a[href]') : null;
    if (!a) return;
    const embed = embedUrlOf(a.href);
    if (!embed) return;
    e.preventDefault();
    e.stopPropagation();
    openOverlay(embed, bestTitleFor(a));
  }, true);

  // ---------------------------------------------------------------------------
  // Download panel (multi-select -> FCFS batch in background)
  // ---------------------------------------------------------------------------

  let pill = null;
  let panel = null;

  function collectVideos() {
    // One entry per provider id, in document order (= the FCFS order the
    // owner asked for), keeping the BEST title found across every anchor for
    // that id: the first anchor is usually the bare thumbnail (no text), so
    // deduping naively kept the provider id and the real name - sitting in a
    // later anchor - was thrown away (that is the "random buttons, no file
    // names" panel).
    const byId = new Map();
    document.querySelectorAll('a[href]').forEach((a) => {
      const m = PROVIDER_RE.exec(a.href);
      if (!m) return;
      const id = m[2];
      const title = bestTitleFor(a);
      const score = scoreTitle(title);
      const cur = byId.get(id);
      if (!cur || score > cur.score) {
        // Map.set on an existing key keeps the original insert position.
        byId.set(id, { id, url: 'https://anonmp4.art/embed/' + id, title: title || id, score });
      }
    });
    return [...byId.values()].map((v) => ({ id: v.id, url: v.url, title: v.title }));
  }

  function flashPill() {
    if (!pill) return;
    pill.animate([{ transform: 'scale(1)' }, { transform: 'scale(1.18)' }, { transform: 'scale(1)' }], { duration: 400 });
    refreshQueueView();
  }

  function ensurePill() {
    if (pill || document.documentElement.dataset.alpNoPill) return;
    const videos = collectVideos();
    if (!videos.length) return;
    pill = document.createElement('button');
    pill.type = 'button';
    pill.textContent = '\u2B07 Videos (' + videos.length + ')';
    pill.style.cssText = [
      'position:fixed', 'right:14px', 'bottom:14px', 'z-index:2147483645',
      'background:#1f6feb', 'color:#fff', 'border:0', 'border-radius:20px',
      'padding:9px 14px', 'font-size:13px', 'font-family:system-ui,sans-serif',
      'box-shadow:0 4px 18px rgba(0,0,0,.45)', 'cursor:pointer',
    ].join(';');
    pill.addEventListener('click', togglePanel);
    document.documentElement.appendChild(pill);
  }

  function togglePanel() {
    if (panel) { panel.remove(); panel = null; return; }
    const videos = collectVideos();
    panel = document.createElement('div');
    panel.style.cssText = [
      'position:fixed', 'right:14px', 'bottom:56px', 'z-index:2147483645',
      'width:min(360px,92vw)', 'max-height:60vh', 'display:flex', 'flex-direction:column',
      'background:#16161a', 'color:#e6e6e6', 'border:1px solid #333', 'border-radius:12px',
      'font-family:system-ui,sans-serif', 'font-size:13px', 'box-shadow:0 8px 30px rgba(0,0,0,.5)',
      'overflow:hidden',
    ].join(';');

    const head = document.createElement('div');
    head.style.cssText = 'display:flex;gap:6px;padding:10px;border-bottom:1px solid #2a2a2e;align-items:center;';
    const titleEl = document.createElement('strong');
    titleEl.style.cssText = 'flex:1;font-size:13px;';
    titleEl.textContent = 'Download (' + videos.length + ')';
    head.appendChild(titleEl);

    // Quality choice (owner: "make sure the download is the best quality or
    // give options"). Default Best = highest variant; the others ask for a
    // height and background picks the closest rung the provider actually
    // serves (falls back to best when the ladder is unknown).
    const qsel = document.createElement('select');
    qsel.title = 'Quality';
    qsel.style.cssText = 'background:#2a2a2e;color:#eee;border:1px solid #444;border-radius:6px;padding:3px 4px;font-size:12px;cursor:pointer;';
    [['best', 'Best'], ['1080', '1080p'], ['720', '720p'], ['480', '480p'], ['360', '360p']].forEach(([v, l]) => {
      const o = document.createElement('option');
      o.value = v;
      o.textContent = l;
      qsel.appendChild(o);
    });
    head.appendChild(qsel);

    const mk = (text, fn) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.textContent = text;
      b.style.cssText = 'background:#2a2a2e;color:#eee;border:1px solid #444;border-radius:6px;padding:4px 8px;font-size:12px;cursor:pointer;';
      b.addEventListener('click', fn);
      head.appendChild(b);
      return b;
    };
    mk('All', () => {
      panel.querySelectorAll('input[type=checkbox]').forEach((c) => { c.checked = true; });
    });
    mk('None', () => {
      panel.querySelectorAll('input[type=checkbox]').forEach((c) => { c.checked = false; });
    });
    mk('\u2B07 Selected', () => {
      const items = [];
      panel.querySelectorAll('input[type=checkbox]:checked').forEach((c) => {
        items.push({ url: c.dataset.url, title: c.dataset.title, quality: qsel.value });
      });
      if (!items.length) return;
      // One message, background queues them in THIS array order = FCFS.
      api.runtime.sendMessage({ type: 'download-batch', items })
        .then(() => { refreshQueueView(); flashPill(); })
        .catch(() => {});
    });
    mk('Clear done', () => {
      api.runtime.sendMessage({ type: 'queue-clear-done' }).then(refreshQueueView).catch(() => {});
    });
    panel.appendChild(head);

    const list = document.createElement('div');
    list.style.cssText = 'overflow-y:auto;padding:6px 0;flex:1;';
    videos.forEach((v) => {
      const row = document.createElement('label');
      row.style.cssText = 'display:flex;gap:8px;align-items:flex-start;padding:6px 10px;cursor:pointer;';
      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.dataset.url = v.url;
      cb.dataset.title = v.title;
      cb.style.cssText = 'margin-top:2px;';
      const t = document.createElement('span');
      t.style.cssText = 'flex:1;overflow:hidden;text-overflow:ellipsis;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;';
      t.textContent = v.title;
      const one = document.createElement('button');
      one.type = 'button';
      one.textContent = '\u2B07';
      one.title = 'Download this one now';
      one.style.cssText = 'background:none;border:1px solid #444;color:#ccc;border-radius:6px;padding:2px 7px;cursor:pointer;';
      one.addEventListener('click', (ev) => {
        ev.preventDefault();
        api.runtime.sendMessage({ type: 'download', url: v.url, title: v.title, quality: qsel.value })
          .then(refreshQueueView)
          .catch(() => {});
      });
      row.appendChild(cb);
      row.appendChild(t);
      row.appendChild(one);
      list.appendChild(row);
    });
    panel.appendChild(list);

    const qview = document.createElement('div');
    qview.dataset.alpQueue = '1';
    qview.style.cssText = 'border-top:1px solid #2a2a2e;padding:8px 10px;max-height:22vh;overflow-y:auto;font-size:12px;color:#aaa;';
    qview.textContent = 'Queue idle.';
    panel.appendChild(qview);

    document.documentElement.appendChild(panel);
    refreshQueueView();
  }

  function refreshQueueView() {
    const box = panel && panel.querySelector('[data-alp-queue]');
    if (!box) return;
    api.runtime.sendMessage({ type: 'queue' }).then((res) => {
      if (!box.isConnected) return;
      const items = (res && res.queue) || [];
      if (!items.length) { box.textContent = 'Queue idle.'; return; }
      box.innerHTML = '';
      items.forEach((it) => {
        const row = document.createElement('div');
        row.style.cssText = 'display:flex;gap:6px;padding:2px 0;align-items:center;';
        const dot = it.state === 'done' ? '\u2713' : it.state === 'error' ? '\u2717' : it.state === 'running' ? '\u25CF' : '\u25CB';
        const s = document.createElement('span');
        s.textContent = dot;
        s.style.color = it.state === 'done' ? '#3fb950' : it.state === 'error' ? '#f85149' : '#58a6ff';
        const n = document.createElement('span');
        n.style.cssText = 'flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;';
        let text = (it.filename || it.title || it.url);
        if (it.quality) text += ' \u00B7 ' + it.quality;
        if (it.state === 'running') {
          if (it.pct) text += ' ' + it.pct + '%';
          text += ' \u00B7 ' + (it.stage || 'working\u2026');
          if (it.bytes && it.total) {
            text += ' (' + (it.bytes / 1048576).toFixed(1) + '/' + (it.total / 1048576).toFixed(1) + ' MB)';
          }
        } else if (it.state === 'error') {
          text += ' - ' + (it.error || 'failed');
        } else if (it.state === 'done' && it.savedAs) {
          // Show the name the browser actually used (owner: "still no name or
          // extension" - this makes that visible right in the panel).
          text += ' \u00b7 saved as ' + it.savedAs;
          if (it.filename && it.savedAs !== it.filename) row.title = 'asked for: ' + it.filename + ' - saved as: ' + it.savedAs;
        }
        n.textContent = text;
        row.appendChild(s);
        row.appendChild(n);
        box.appendChild(row);
      });
    }).catch(() => {});
  }

  // ---------------------------------------------------------------------------
  // Page-side save (the name fix, 2026-11-03)
  // ---------------------------------------------------------------------------
  // WHY: Chromium IGNORES chrome.downloads.download's `filename` when the URL
  // is a blob: URL - the file lands as the blob GUID, no name, no extension
  // (documented: chromium issue 40453079, playwright#32692). The `download`
  // attribute of an anchor clicked INSIDE A PAGE is honoured, so the service
  // worker streams the finished bytes here and the page saves the file. Only
  // the page's own download path can guarantee the name.
  const pendingSaves = new Map(); // save id -> { parts: [], filename, mime }

  function startPageSave(msg) {
    // The name is REQUIRED here: it becomes the anchor's `download` attribute,
    // which is what Chromium actually uses for a blob save. Guard it so a
    // missing field can never produce a file called "undefined.mp4".
    let name = String(msg.filename || '')
      .replace(/[\\/:*?"<>|]+/g, '_')
      .replace(/[\u0000-\u001f\u007f]/g, '')
      .trim()
      .replace(/[. ]+$/, '');
    if (!name) name = 'video';
    if (!/\.[A-Za-z0-9]{1,8}$/.test(name)) name += '.mp4';
    pendingSaves.set(msg.id, { parts: [], filename: name, mime: msg.mime || 'video/mp4' });
    return { ok: true, filename: name };
  }

  function pushPageSaveChunk(msg) {
    const entry = pendingSaves.get(msg.id);
    if (!entry) return { ok: false, error: 'no save in progress' };
    try {
      const bin = atob(msg.data);
      const u8 = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
      entry.parts.push(u8);
      return { ok: true };
    } catch (e) {
      pendingSaves.delete(msg.id);
      return { ok: false, error: String((e && e.message) || e) };
    }
  }

  function finishPageSave(msg) {
    const entry = pendingSaves.get(msg.id);
    pendingSaves.delete(msg.id);
    if (!entry || !entry.parts.length) return { ok: false, error: 'no bytes arrived' };
    let url = null;
    try {
      const blob = new Blob(entry.parts, { type: entry.mime });
      url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = entry.filename; // THE name the browser will use
      a.rel = 'noopener';
      a.style.display = 'none';
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => { try { URL.revokeObjectURL(url); } catch (_) { /* gone */ } }, 5 * 60 * 1000);
      return { ok: true, savedAs: entry.filename, bytes: blob.size };
    } catch (e) {
      if (url) { try { URL.revokeObjectURL(url); } catch (_) {} }
      return { ok: false, error: String((e && e.message) || e) };
    }
  }

  // Live queue updates pushed from background.
  const seenErrors = new Set();
  try {
    api.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
      if (!msg || !msg.type) return;
      // Page-side save protocol (see above): start -> chunks -> finish.
      if (msg.type === 'save-start') { sendResponse(startPageSave(msg)); return; }
      if (msg.type === 'save-chunk') { sendResponse(pushPageSaveChunk(msg)); return; }
      if (msg.type === 'save-finish') { sendResponse(finishPageSave(msg)); return; }
      if (msg.type !== 'queue') return;
      refreshQueueView();
      // Surface NEW failures on the site itself (owner: "both gave error" -
      // with no reason anywhere). The page shows them as toasts.
      try {
        for (const j of msg.items || []) {
          if (j.state === 'error') {
            const k = j.id + ':' + (j.error || '');
            if (seenErrors.has(k)) continue;
            seenErrors.add(k);
            window.postMessage({ alpError: j.error || 'download failed', title: j.title || '' }, '*');
          } else if (j.state === 'done' && j.savedAs) {
            // Tell the page the name the browser really used, so the owner sees
            // the saved file name instead of having to hunt in Downloads.
            const k = 'saved:' + j.id + ':' + j.savedAs;
            if (seenErrors.has(k)) continue;
            seenErrors.add(k);
            window.postMessage({ alpSaved: j.savedAs, title: j.title || '' }, '*');
          }
        }
      } catch (_) { /* torn down */ }
    });
  } catch (_) {}

  // Site bridge: the album page's "Download selected" button hands us
  // {url,title} items via window.postMessage (the standard page <-> content
  // script bridge). We queue them FCFS in background and ack back so the page
  // can clear its selection (or explain that the extension is missing).
  window.addEventListener('message', (e) => {
    if (e.source !== window || !e.data || !Array.isArray(e.data.alpDownload)) return;
    const items = e.data.alpDownload
      .filter((it) => it && typeof it.url === 'string' && PROVIDER_RE.test(it.url))
      .slice(0, 100)
      .map((it) => ({ url: it.url, title: String(it.title || '').slice(0, 160) }));
    if (!items.length) {
      window.postMessage({ alpAck: 'download-batch', queued: 0 }, '*');
      return;
    }
    api.runtime.sendMessage({ type: 'download-batch', items })
      .then(() => {
        window.postMessage({ alpAck: 'download-batch', queued: items.length }, '*');
        refreshQueueView();
        flashPill();
      })
      .catch(() => { /* no background: page times out and explains */ });
  });

  // Page scan: pills appear once provider links exist (lists render async).
  function scan() {
    const n = collectVideos().length;
    if (n && !pill) ensurePill();
    else if (pill) {
      const has = collectVideos().length;
      pill.textContent = '\u2B07 Videos (' + has + ')';
      if (!has) { pill.remove(); pill = null; if (panel) { panel.remove(); panel = null; } }
    }
  }
  const mo = new MutationObserver(() => {
    clearTimeout(mo._t);
    mo._t = setTimeout(scan, 500);
  });
  mo.observe(document.documentElement, { childList: true, subtree: true });
  setTimeout(scan, 800);
})();
