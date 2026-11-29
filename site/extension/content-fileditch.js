// content-fileditch.js - FileDitch album crawl + "save for import" bridge.
//
// Runs on every http(s) page and picks its role by where it is:
//
//   A. fileditchalbums.st album page -> CRAWL PANEL
//      Collect every direct file URL (their own `POST <album> action=links`
//      JSON gives the FULL list past pagination; DOM cards are the fallback
//      and add titles/sizes). Panel = multi-select -> download them DIRECTLY
//      (FCFS queue in background, no provider involved), or copy the links,
//      or SAVE THEM FOR IMPORT (chrome.storage).
//
//   B. OUR site (detected by the readable `al_csrf` cookie our middleware
//      sets on every response) -> IMPORT PANEL
//      Only appears when links were saved from step A. Imports them one at a
//      time (first-come-first-served) through the site's own API:
//        POST /api/uploads/from-link  -> provider accepts the URL
//        POST /api/uploads/record     -> catalogue row (remote_link: true)
//      Everything is a same-origin request with the normal session cookie +
//      x-csrf-token double-submit, exactly like the site's own code would do.
//      Needs a signed-in account (remote links may not be recorded by guests).
//
// Deliberately touches NO site code and ships NOTHING: `extension/` is outside
// `public/`, so `npm run deploy` can never publish this file.

(() => {
  'use strict';
  if (window.__alpFdLoaded) return;
  window.__alpFdLoaded = true;

  const api = (typeof browser !== 'undefined' && browser.runtime) ? browser : chrome;
  const host = location.hostname || '';
  const IS_FILEDITCH = /(^|\.)fileditchalbums\.st$/.test(host);
  const IS_OUR_SITE = /(?:^|;\s*)al_csrf=/.test(document.cookie || '');
  const IMPORT_KEY = 'alp_import';

  const css = (el, rules) => { el.style.cssText = rules; return el; };
  const mk = (tag, style, text) => {
    const el = document.createElement(tag);
    if (style) css(el, style);
    if (text != null) el.textContent = text;
    return el;
  };
  const btnStyle =
    'background:#2a2a2e;color:#eee;border:1px solid #444;border-radius:6px;' +
    'padding:4px 8px;font-size:12px;cursor:pointer;';
  const primaryBtnStyle =
    'background:#1f6feb;color:#fff;border:0;border-radius:6px;' +
    'padding:5px 10px;font-size:12px;cursor:pointer;';

  function toast(text, bad) {
    const t = mk('div', '', text);
    css(t, [
      'position:fixed', 'left:50%', 'bottom:22px', 'transform:translateX(-50%)',
      'z-index:2147483647', 'background:' + (bad ? '#5a1a1c' : '#12451f'),
      'color:' + (bad ? '#ffb3ad' : '#7ee2a8'), 'border:1px solid ' + (bad ? '#f85149' : '#3fb950'),
      'border-radius:8px', 'padding:9px 14px', 'font:13px system-ui,sans-serif',
      'box-shadow:0 6px 24px rgba(0,0,0,.5)', 'max-width:80vw',
    ].join(';'));
    document.documentElement.appendChild(t);
    setTimeout(() => t.remove(), 3200);
  }

  // ---------------------------------------------------------------------------
  // A. FileDitch album crawl
  // ---------------------------------------------------------------------------

  /** Full link list from the album's own JSON endpoint (beats pagination). */
  async function fetchAllLinks() {
    const body = new URLSearchParams();
    body.set('action', 'links');
    const res = await fetch(location.pathname, {
      method: 'POST',
      credentials: 'same-origin',
      cache: 'no-store',
      redirect: 'manual',
      headers: { Accept: 'application/json' },
      body,
    });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const j = await res.json();
    if (!j || j.ok !== true || !Array.isArray(j.links)) throw new Error('unexpected answer');
    return j.links;
  }

  /** Titles/sizes for whatever cards are rendered on this page. */
  function domCards() {
    const out = [];
    document.querySelectorAll('article.card').forEach((card) => {
      const a = card.querySelector('a.name[href]') || card.querySelector('a.thumb[href]');
      if (!a) return;
      const sizeEl = card.querySelector('.size');
      out.push({
        url: a.href,
        title: (a.getAttribute('title') || a.textContent || '').trim(),
        size: sizeEl ? sizeEl.textContent.trim() : '',
      });
    });
    if (out.length) return out;
    // Fallback: any direct file link on the page.
    const seen = new Set();
    document.querySelectorAll('a[href*="fileditchvids.st"]').forEach((a) => {
      if (seen.has(a.href)) return;
      seen.add(a.href);
      out.push({ url: a.href, title: (a.getAttribute('title') || a.textContent || '').trim(), size: '' });
    });
    return out;
  }

  function titleFromUrl(url) {
    try {
      const last = new URL(url).pathname.split('/').filter(Boolean).pop() || url;
      return decodeURIComponent(last);
    } catch (_) { return url; }
  }

  async function collectAlbum() {
    const cards = domCards();
    const byUrl = new Map(cards.map((c) => [c.url, c]));
    try {
      const urls = await fetchAllLinks(); // full album, past any pagination
      for (const u of urls) {
        if (!byUrl.has(u)) byUrl.set(u, { url: u, title: titleFromUrl(u), size: '' });
      }
    } catch (_) {
      // JSON endpoint unavailable -> the rendered cards are still a valid list.
    }
    return [...byUrl.values()];
  }

  // --- crawl UI (same visual language as content.js) --------------------------

  let fdPill = null;
  let fdPanel = null;

  function closeFdPanel() {
    if (fdPanel) { fdPanel.remove(); fdPanel = null; }
  }

  function saveForImport(items) {
    // Promise style works in both browsers: Chrome 95+ returns a promise when
    // the callback is omitted, Firefox's browser.* always returns one.
    return Promise.resolve(
      api.storage.local.set({ [IMPORT_KEY]: { at: Date.now(), from: location.href, items } })
    ).then(() => true).catch(() => false);
  }

  function openFdPanel(items) {
    closeFdPanel();
    const panel = mk('div');
    css(panel, [
      'position:fixed', 'right:14px', 'bottom:56px', 'z-index:2147483645',
      'width:min(380px,94vw)', 'max-height:62vh', 'display:flex', 'flex-direction:column',
      'background:#16161a', 'color:#e6e6e6', 'border:1px solid #333',
      'border-radius:12px', 'font:13px system-ui,sans-serif',
      'box-shadow:0 8px 30px rgba(0,0,0,.5)', 'overflow:hidden',
    ].join(';'));

    const head = mk('div');
    css(head, 'display:flex;gap:6px;padding:10px;border-bottom:1px solid #2a2a2e;align-items:center;flex-wrap:wrap;');
    const title = mk('strong', 'flex:1;font-size:13px;', 'FileDitch (' + items.length + ')');
    head.appendChild(title);
    const mkBtn = (text, fn, style) => {
      const b = mk('button', style || btnStyle, text);
      b.type = 'button';
      b.addEventListener('click', fn);
      head.appendChild(b);
      return b;
    };
    mkBtn('All', () => panel.querySelectorAll('input[type=checkbox]').forEach((c) => { c.checked = true; }));
    mkBtn('None', () => panel.querySelectorAll('input[type=checkbox]').forEach((c) => { c.checked = false; }));
    panel.appendChild(head);

    const actions = mk('div');
    css(actions, 'display:flex;gap:6px;padding:8px 10px;border-bottom:1px solid #2a2a2e;flex-wrap:wrap;');
    const aBtn = (text, fn, style) => {
      const b = mk('button', style || btnStyle, text);
      b.type = 'button';
      b.addEventListener('click', fn);
      actions.appendChild(b);
      return b;
    };
    const picked = () => {
      const out = [];
      panel.querySelectorAll('input[type=checkbox]:checked').forEach((c) => {
        const it = items[Number(c.dataset.i)];
        if (it) out.push(it);
      });
      return out;
    };
    aBtn('⬇ Download selected', () => {
      const sel = picked();
      if (!sel.length) return toast('Select at least one file.', true);
      // raw:true -> background skips provider resolving and hands each URL
      // straight to the browser's own downloader (true direct download).
      const jobs = sel.map((s) => ({ url: s.url, title: s.title, raw: true }));
      for (let i = 0; i < jobs.length; i += 100) {
        api.runtime.sendMessage({ type: 'download-batch', items: jobs.slice(i, i + 100) }).catch(() => {});
      }
      toast('Queued ' + jobs.length + ' (first come, first served).');
    }, primaryBtnStyle);
    aBtn('Copy links', async () => {
      const sel = picked();
      if (!sel.length) return toast('Select at least one file.', true);
      const text = sel.map((s) => s.url).join('\n');
      try { await navigator.clipboard.writeText(text); toast('Copied ' + sel.length + ' link(s).'); }
      catch (_) { toast('Clipboard blocked by the browser.', true); }
    });
    aBtn('⇄ Save for import', async () => {
      const sel = picked();
      if (!sel.length) return toast('Select at least one file.', true);
      const ok = await saveForImport(sel.map((s) => ({ url: s.url, title: s.title })));
      toast(ok ? 'Saved ' + sel.length + ' - open our site to import them.' : 'Could not save.', !ok);
    });
    panel.appendChild(actions);

    const list = mk('div');
    css(list, 'overflow-y:auto;padding:6px 0;flex:1;');
    items.forEach((it, i) => {
      const row = mk('label');
      css(row, 'display:flex;gap:8px;align-items:flex-start;padding:5px 10px;cursor:pointer;');
      const cb = mk('input');
      cb.type = 'checkbox';
      cb.dataset.i = String(i);
      cb.style.cssText = 'margin-top:2px;';
      const box = mk('span');
      css(box, 'flex:1;overflow:hidden;');
      const nm = mk('div', 'text-overflow:ellipsis;white-space:nowrap;overflow:hidden;', it.title || titleFromUrl(it.url));
      const meta = mk('div', 'color:#9a9a9a;font-size:11px;', it.size || '');
      box.appendChild(nm);
      box.appendChild(meta);
      const one = mk('button', btnStyle, '⬇');
      one.type = 'button';
      one.title = 'Download this one now';
      one.addEventListener('click', (e) => {
        e.preventDefault();
        api.runtime.sendMessage({ type: 'download-raw', url: it.url, title: it.title }).catch(() => {});
        toast('Queued ' + (it.title || 'file') + '.');
      });
      row.appendChild(cb);
      row.appendChild(box);
      row.appendChild(one);
      list.appendChild(row);
    });
    panel.appendChild(list);

    const foot = mk('div', 'border-top:1px solid #2a2a2e;padding:7px 10px;color:#9a9a9a;font-size:11px;',
      'Downloads go directly through the browser, one at a time (FCFS). "Save for import" moves the list to our site.');
    panel.appendChild(foot);

    document.documentElement.appendChild(panel);
    fdPanel = panel;
  }

  async function initFileditch() {
    // Only album pages (path is a short code), never the home/account pages.
    if (!/^\/[A-Za-z0-9]{4,}$/.test(location.pathname)) return;
    let items = [];
    try { items = await collectAlbum(); } catch (_) { /* panel still opens below */ }
    if (!items.length) return;

    fdPill = mk('button');
    fdPill.type = 'button';
    fdPill.textContent = '⬇ FileDitch (' + items.length + ')';
    css(fdPill, [
      'position:fixed', 'right:14px', 'bottom:14px', 'z-index:2147483645',
      'background:#8a2be2', 'color:#fff', 'border:0', 'border-radius:20px',
      'padding:9px 14px', 'font:13px system-ui,sans-serif',
      'box-shadow:0 4px 18px rgba(0,0,0,.45)', 'cursor:pointer',
    ].join(';'));
    fdPill.addEventListener('click', () => {
      if (fdPanel) closeFdPanel();
      else openFdPanel(items);
    });
    document.documentElement.appendChild(fdPill);
  }

  // ---------------------------------------------------------------------------
  // B. Import panel (our site) - saved links -> from-link -> record, FCFS
  // ---------------------------------------------------------------------------

  let impPill = null;
  let impPanel = null;

  function readImport() {
    return Promise.resolve(api.storage.local.get([IMPORT_KEY]))
      .then((r) => (r && r[IMPORT_KEY]) || null)
      .catch(() => null);
  }

  function clearImport() {
    return Promise.resolve(api.storage.local.remove([IMPORT_KEY]))
      .then(() => true)
      .catch(() => false);
  }

  const cookie = (name) => {
    const m = (document.cookie || '').match(new RegExp('(?:^|;\\s*)' + name + '=([^;]+)'));
    return m ? decodeURIComponent(m[1]) : '';
  };

  function apiHeaders() {
    return { 'content-type': 'application/json', 'x-csrf-token': cookie('al_csrf') };
  }

  async function postJson(path, bodyObj) {
    const res = await fetch('/api' + path, {
      method: 'POST',
      credentials: 'same-origin',
      headers: apiHeaders(),
      body: JSON.stringify(bodyObj),
    });
    let data = null;
    const text = await res.text();
    if (text) { try { data = JSON.parse(text); } catch (_) { data = null; } }
    if (!res.ok) {
      const err = new Error((data && data.error && data.error.message) || 'Request failed (' + res.status + ').');
      err.code = data && data.error && data.error.code;
      throw err;
    }
    return data;
  }

  /** Stable idempotency key so a retry never creates a second catalogue row. */
  function idemKey(url) {
    let h = 5381;
    for (let i = 0; i < url.length; i++) h = (((h << 5) + h) + url.charCodeAt(i)) >>> 0;
    return 'fdimp' + h.toString(36) + url.length.toString(36);
  }

  async function importOne(item) {
    const link = await postJson('/uploads/from-link', { url: item.url, title: item.title || undefined });
    await postJson('/uploads/record', {
      provider: link.provider,
      filename: link.filename,
      file_size: link.file_size || 0,
      remote_link: true,
      idempotency_key: idemKey(item.url),
      title: link.title || item.title || undefined,
    });
  }

  function openImpPanel(store) {
    if (impPanel) { impPanel.remove(); impPanel = null; return; }
    const items = (store && store.items) || [];
    if (!items.length) return;

    const panel = mk('div');
    const pillBottom = impPill ? (parseInt(impPill.style.bottom, 10) || 14) : 14;
    css(panel, [
      'position:fixed', 'right:14px', 'bottom:' + (pillBottom + 42) + 'px', 'z-index:2147483645',
      'width:min(380px,94vw)', 'max-height:62vh', 'display:flex', 'flex-direction:column',
      'background:#16161a', 'color:#e6e6e6', 'border:1px solid #333',
      'border-radius:12px', 'font:13px system-ui,sans-serif',
      'box-shadow:0 8px 30px rgba(0,0,0,.5)', 'overflow:hidden',
    ].join(';'));

    const head = mk('div');
    css(head, 'display:flex;gap:6px;padding:10px;border-bottom:1px solid #2a2a2e;align-items:center;');
    head.appendChild(mk('strong', 'flex:1;font-size:13px;', 'Import from FileDitch (' + items.length + ')'));
    const closeB = mk('button', btnStyle, '✕');
    closeB.type = 'button';
    closeB.addEventListener('click', () => { panel.remove(); impPanel = null; });
    head.appendChild(closeB);
    panel.appendChild(head);

    const status = mk('div', 'padding:8px 10px;color:#9a9a9a;font-size:12px;border-bottom:1px solid #2a2a2e;', 'Ready.');
    panel.appendChild(status);

    const actions = mk('div');
    css(actions, 'display:flex;gap:6px;padding:8px 10px;border-bottom:1px solid #2a2a2e;flex-wrap:wrap;');
    const runBtn = mk('button', primaryBtnStyle, '⇄ Import all (one at a time)');
    runBtn.type = 'button';
    const clearBtn = mk('button', btnStyle, 'Clear list');
    clearBtn.type = 'button';
    actions.appendChild(runBtn);
    actions.appendChild(clearBtn);
    panel.appendChild(actions);

    const list = mk('div');
    css(list, 'overflow-y:auto;padding:6px 0;flex:1;');
    const rows = items.map((it) => {
      const row = mk('div');
      css(row, 'display:flex;gap:8px;padding:5px 10px;align-items:center;');
      const dot = mk('span', 'width:8px;height:8px;border-radius:50%;background:#666;flex:none;');
      const nm = mk('span', 'flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:12px;',
        it.title || titleFromUrl(it.url));
      nm.title = it.url;
      row.appendChild(dot);
      row.appendChild(nm);
      list.appendChild(row);
      return { dot, nm };
    });
    panel.appendChild(list);

    panel.appendChild(mk('div', 'border-top:1px solid #2a2a2e;padding:7px 10px;color:#9a9a9a;font-size:11px;',
      'Files land in your default folder. Needs a signed-in account.'));

    document.documentElement.appendChild(panel);
    impPanel = panel;

    let running = false;
    runBtn.addEventListener('click', async () => {
      if (running) return;
      running = true;
      runBtn.disabled = true;
      try {
        const me = await fetch('/api/auth/me', { credentials: 'same-origin' }).then((r) => r.json());
        if (!me || !me.ok || !me.user) {
          status.textContent = 'Sign in first - remote links can only be imported by an account.';
          toast('Sign in to import.', true);
          return;
        }
        // First-come-first-served: strictly sequential, front of the list on.
        const failed = new Set();
        for (let i = 0; i < items.length; i++) {
          status.textContent = 'Importing ' + (i + 1) + ' of ' + items.length + '…';
          rows[i].dot.style.background = '#58a6ff';
          try {
            await importOne(items[i]);
            rows[i].dot.style.background = '#3fb950';
            rows[i].nm.style.color = '#7ee2a8';
          } catch (e) {
            failed.add(i);
            rows[i].dot.style.background = '#f85149';
            rows[i].nm.style.color = '#ffb3ad';
            rows[i].nm.title = (e && e.message) || 'failed';
            status.textContent = (i + 1) + '/' + items.length + ' - last error: ' + ((e && e.message) || 'failed');
            // Keep going: one rejected link must not stall the queue.
          }
          // leave a beat so the daily/hourly budgets and provider can breathe
          await new Promise((r) => setTimeout(r, 350));
        }
        status.textContent = 'Done - failures stay red (hover a row for the reason).';
        if (!failed.size) {
          // Everything landed: retire the list (idempotency keys make a
          // re-import harmless anyway, but the pill should disappear).
          await clearImport();
          if (impPill) { impPill.remove(); impPill = null; }
        }
      } finally {
        running = false;
        runBtn.disabled = false;
      }
    });

    clearBtn.addEventListener('click', async () => {
      await clearImport();
      panel.remove();
      impPanel = null;
      if (impPill) { impPill.remove(); impPill = null; }
      toast('Import list cleared.');
    });
  }

  async function initImport() {
    const store = await readImport();
    if (!store || !store.items || !store.items.length) return;
    impPill = mk('button');
    impPill.type = 'button';
    impPill.textContent = '⇄ Import (' + store.items.length + ')';
    css(impPill, [
      'position:fixed', 'right:14px', 'bottom:14px', 'z-index:2147483645',
      'background:#1f6feb', 'color:#fff', 'border:0', 'border-radius:20px',
      'padding:9px 14px', 'font:13px system-ui,sans-serif',
      'box-shadow:0 4px 18px rgba(0,0,0,.45)', 'cursor:pointer',
    ].join(';'));
    impPill.addEventListener('click', () => openImpPanel(store));
    document.documentElement.appendChild(impPill);
    // content.js pins its own "⬇ Videos" pill at the same corner on pages
    // that show player links - stack ours above it instead of overlapping.
    const other = [...document.querySelectorAll('button')].some(
      (b) => b !== impPill && b.style.position === 'fixed' && /^⬇ Videos/.test(b.textContent || '')
    );
    if (other) impPill.style.bottom = '56px';
  }

  // ---------------------------------------------------------------------------
  // Role selection
  // ---------------------------------------------------------------------------

  if (IS_FILEDITCH) {
    setTimeout(() => { initFileditch().catch(() => {}); }, 600);
  } else if (IS_OUR_SITE) {
    setTimeout(() => { initImport().catch(() => {}); }, 900);
  }
})();
