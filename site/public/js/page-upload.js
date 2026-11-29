// page-upload.js - the real multi-file upload manager (Upload + Guest upload).
// Files go straight from the browser to the provider; only the catalogue
// metadata comes back to our API.

import { ready, currentUser, siteConfig } from './app.js';
import { get, post, patch, qs, ApiError } from './api.js';
import { h, $, clear, fmtBytes, toast, alertBox, state, modal, copyText, visibilitySelect, visibilityHelp, visibilityValue } from './ui.js';
import {
  validateFile, uploadEverywhere, newIdempotencyKey,
  recordSingleUpload, listServers,
} from './provider.js';

const page = document.body.dataset.page;
const isGuestPage = page === 'guest';

let concurrency = 2; // set from the Super Master's setting at init
if (!Number.isFinite(concurrency) || concurrency < 1 || concurrency > 8) concurrency = 2;

const queue = [];
// Dropped/picked FOLDERS (owner, 2026-10-30): every folder becomes its own
// album inside the destination, appears in the queue as a collapsible group
// with combined progress, and keeps its files together. Nested folders become
// nested groups (depth). Unsupported files inside a folder are dropped
// silently - a folder with no supported files creates nothing at all.
const groups = [];
let running = 0;
let albumId = null;
// Every file is uploaded to EVERY server at once (owner, 2026-11-27), so there
// is no "which server" choice any more: the first success becomes the primary
// copy and the rest are stored as mirrors of the same video.
// The folder the destination picker is currently SHOWING (null = root). A
// dropped folder becomes an album at that level: at the root that means a NEW
// public album at the top level (owner rule, 2026-10-31), inside a folder it
// means a folder inside THAT. Plain files keep following `albumId`.
let destParentFn = () => null;

// Destination picker - built in init(), read by the batch logic further down.
let destPicker = null;

// ONE share link per upload batch - but ONLY on request (owner rule,
// 2026-10-29, revised): starting a batch creates nothing. The panel just
// offers a "Generate link" button; the share is created when the uploader
// actually asks for it, and every file that already finished joins it in one
// round trip. Files never move - they land in the chosen destination and the
// link simply lists them.
let shareHost = null;
const batch = {
  name: null,
  active: false, // a batch is open (queue has files) but may have no link yet
  shareId: null,
  token: null, // guests need the link's own token to add their files to it
  url: null,
  expiresAt: null,
  mode: null, // always 'items' now: the link lists the finished videos one by one
  busy: false,
  error: null,
  added: new Set(), // video ids already in the link
  finished: [], // ids finished in THIS batch, link or no link yet
};

/** Info line above the uploader - kept in step with the queue selector. */
function uploadInfoText(n) {
  return `Every file is sent to all the upload servers at once (up to ${n} files at a time, chosen in Queue - the site sets the maximum), so the same video can be watched from any of them. Our server only records the catalogue entry afterwards, so an interrupted catalogue write never re-uploads the file.`;
}

ready().then(init);

async function init() {
  const view = $('#view');
  const user = currentUser();
  const cfg = siteConfig();
  // Nobody is forced to sign in to upload: guests upload into the Guest album
  // unless the Super Master turned guest uploads off.
  const guestMode = !user;

  if (isGuestPage && user) {
    location.href = '/upload.html';
    return;
  }
  if (guestMode && cfg.guest_uploads_enabled === false) {
    clear(view).appendChild(
      h('section', { class: 'card' },
        state('Uploading needs an account now.', { big: '\uD83D\uDD12' }),
        h('p', { class: 'muted' }, 'Guest uploads are turned off, so please sign in (or create an account) to upload. Browsing, watching and downloading stay open to everyone.'),
        h('div', { class: 'row mt' },
          h('a', { class: 'btn', href: '/login.html?next=/upload.html' }, 'Sign in'),
          h('a', { class: 'btn secondary', href: '/register.html' }, 'Create account'),
          h('a', { class: 'btn ghost', href: '/browse.html' }, 'Just browse')))
    );
    return;
  }

  // Every upload server can be switched off in Settings (owner, 2026-11-27).
  // With none on there is nowhere to put a file, so say so plainly.
  if (!listServers().length) {
    clear(view).appendChild(
      h('section', { class: 'card' },
        state('Uploads are paused.', { big: '\u23F8' }),
        h('p', { class: 'muted' }, 'The site owner has switched every upload server off for now. Browsing and watching still work - please try again later.'),
        h('div', { class: 'row mt' }, h('a', { class: 'btn', href: '/browse.html' }, 'Browse videos')))
    );
    return;
  }

  // The Super Master sets the CEILING (upload_concurrency, 1-8). Everybody
  // else may pick a smaller queue size for themselves, kept in this browser.
  const maxConc = (() => {
    const n = Number(cfg.upload_concurrency);
    return Number.isFinite(n) ? Math.min(8, Math.max(1, Math.round(n))) : 2;
  })();
  const saved = Number(localStorage.getItem('al_queue_size'));
  concurrency = Number.isFinite(saved) && saved >= 1 && saved <= maxConc ? Math.round(saved) : Math.min(2, maxConc);

  // --- DESTINATION FILE MANAGER (owner rule, 2026-10-30) -------------------
  // "make it user friendly ... like our file manager": the root lists ONLY
  // the outermost folders, clicking a folder steps inside it, the view offers
  // "Upload here" (aim the queue at the folder on screen) and "+ New folder"
  // creates one right there - like Windows. At the root, "Upload here" means
  // the account's default folder (signed-in) or the Guest album (guests).
  // There is NO "Unorganised" entry, and other people's default folders never
  // appear (the server filters them out of scope=destinations).
  // "Upload here" on a folder page hands over the folder's LINK TOKEN (hashed
  // URLs, 2026-10-30): a plain number is ignored, so old ?album=12 links just
  // fall back to the default folder.
  const albumParam = qs('album') || '';
  const wantedAlbum = albumParam && !/^\d+$/.test(albumParam) ? albumParam : null;

  // One flat fetch at start (same cost as the old picker) feeds a tree cache:
  // navigation inside it is free. If the account has more folders than fit on
  // that page, each level is fetched on demand and cached from then on.
  const destCache = { flat: [], byParent: new Map(), known: new Set(), complete: false };
  const destById = new Map();
  let defaultAlbum = null;

  function absorbDestPage(list, total) {
    for (const a of list) {
      const key = a.parent_id != null && Number(a.parent_id) ? String(Number(a.parent_id)) : 'root';
      if (!destCache.byParent.has(key)) destCache.byParent.set(key, []);
      destCache.byParent.get(key).push(a);
      destCache.flat.push(a);
      destById.set(Number(a.id), a);
    }
    destCache.known.add('root');
    for (const a of destCache.flat) destCache.known.add(String(Number(a.id)));
    destCache.complete = Number(total || 0) <= destCache.flat.length;
    if (!defaultAlbum) defaultAlbum = destCache.flat.find((a) => a && a.is_default) || null;
  }

  if (user) {
    try {
      const res = await get('/albums?scope=destinations&size=60');
      absorbDestPage((res.albums || []).filter(Boolean), res.total);
    } catch {
      /* the widget falls back to per-level fetches */
    }
    // The queue starts out aimed at the folder the hint names (the account's
    // default folder): plain uploads and dropped FOLDERS both land there
    // without anyone pressing "Upload here" first.
    if (albumId == null && defaultAlbum) albumId = Number(defaultAlbum.id);
  }

  // Guests live inside the Guest album: its folders are their whole tree.
  let guestRoot = null;
  if (!user) {
    try {
      const res = await get('/albums?scope=guest&size=10');
      guestRoot = (res.albums || []).filter(Boolean)[0] || null;
    } catch {
      guestRoot = null;
    }
  }

  const destState = { parent: null, path: [], folders: [], loading: false, error: null, search: '', results: [] };
  // Where a dropped FOLDER becomes an album: the level the picker is showing
  // (root = a new top-level public album - owner rule, 2026-10-31).
  destParentFn = () => destState.parent;
  const crumbEl = h('div', { class: 'dest-crumb' });
  // Folder search (owner, 2026-10-30: "there is no option for searching
  // folders in upload page"): filters every folder this picker can offer.
  const searchEl = h('input', {
    class: 'dest-search', type: 'search', placeholder: 'Search folders...',
    'aria-label': 'Search folders', autocomplete: 'off',
  });
  let searchTimer = null;
  searchEl.addEventListener('input', () => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => runSearch(searchEl.value.trim()), 250);
  });
  const rowsEl = h('div', { class: 'dest-rows' });
  const destHint = h('div', { class: 'dest-hint muted' });
  let destName = defaultAlbum ? defaultAlbum.name : (guestRoot ? guestRoot.name : 'Guest album');
  // True only while the destination IS the account's default folder - the
  // hint must never label some other folder "your default folder".
  let destIsDefault = Boolean(defaultAlbum);

  /** Where "Upload here" points when the picker sits at the ROOT. */
  async function rootTarget() {
    if (!user) return { id: null, name: 'Guest album' };
    if (!defaultAlbum) {
      // Not in the first page - look once more, then leave it null (the
      // server rehomes an unfiled upload into the default folder anyway).
      try {
        const res = await get('/albums?scope=destinations&size=60');
        const list = (res.albums || []).filter(Boolean);
        defaultAlbum = list.find((a) => a && a.is_default) || null;
        if (!defaultAlbum) absorbDestPage(list, res.total);
      } catch { /* fall through */ }
    }
    return defaultAlbum
      ? { id: Number(defaultAlbum.id), name: defaultAlbum.name }
      : { id: null, name: 'your default folder' };
  }

  function levelKey() {
    if (destState.parent != null) return String(destState.parent);
    return user ? 'root' : (guestRoot ? String(Number(guestRoot.id)) : 'root');
  }

  async function loadLevel() {
    const key = levelKey();
    if (destCache.complete && destCache.known.has(key)) {
      destState.folders = destCache.byParent.get(key) || [];
      destState.loading = false;
      destState.error = null;
      paintLevel();
      return;
    }
    destState.loading = true;
    destState.error = null;
    paintLevel();
    try {
      let res;
      if (user) {
        res = destState.parent == null
          ? await get('/albums?scope=destinations&top=1&size=60')
          : await get(`/albums?scope=destinations&parent_id=${destState.parent}&size=60`);
      } else if (!guestRoot) {
        res = { albums: [] };
      } else {
        const pid = destState.parent == null ? guestRoot.id : destState.parent;
        res = await get(`/albums?parent_id=${pid}&size=60`);
      }
      const list = (res.albums || []).filter(Boolean);
      destCache.byParent.set(key, list);
      destCache.known.add(key);
      for (const a of list) destById.set(Number(a.id), a);
      destState.folders = list;
      destState.loading = false;
      paintLevel();
    } catch (e) {
      destState.loading = false;
      destState.folders = [];
      destState.error = e && e.message ? e.message : 'Could not list folders.';
      paintLevel();
    }
  }

  /** Crumb click: step back to that level (-1 = the root). */
  function gotoPath(index) {
    destState.path = index < 0 ? [] : destState.path.slice(0, index + 1);
    destState.parent = index < 0 ? null : destState.path[destState.path.length - 1].id;
    destState.search = '';
    searchEl.value = '';
    destState.results = [];
    loadLevel();
  }

  /** Full path of a folder for search results: "main / sub / deep". */
  const pathOf = (a) => {
    const parts = [a.name];
    let cur = a;
    for (let guard = 0; guard < 8 && cur && cur.parent_id != null; guard++) {
      cur = destById.get(Number(cur.parent_id));
      if (!cur) break;
      parts.unshift(cur.name);
    }
    return parts.join(' / ');
  };

  /**
   * Folder search (owner, 2026-10-30). When the account's whole folder tree
   * fits in the start cache the filter runs in the browser (zero requests);
   * otherwise one server-side q= search per (debounced) query. Guests filter
   * the folder level currently open.
   */
  async function runSearch(q) {
    destState.search = q;
    if (!q) {
      destState.results = [];
      loadLevel();
      return;
    }
    destState.loading = true;
    destState.error = null;
    paintLevel();
    try {
      let list;
      const lq = q.toLowerCase();
      if (!user) {
        list = destState.folders.filter((a) => String(a.name || '').toLowerCase().includes(lq));
      } else if (destCache.complete) {
        list = destCache.flat.filter((a) => String(a.name || '').toLowerCase().includes(lq));
      } else {
        const res = await get(`/albums?scope=destinations&q=${encodeURIComponent(q)}&size=30`);
        list = (res.albums || []).filter(Boolean);
        for (const a of list) destById.set(Number(a.id), a);
      }
      destState.results = list.slice(0, 30);
      destState.loading = false;
      paintLevel();
    } catch (e) {
      destState.loading = false;
      destState.results = [];
      destState.error = e && e.message ? e.message : 'Folder search failed.';
      paintLevel();
    }
  }

  /** Search result click: rebuild the breadcrumb, then open that folder. */
  async function jumpTo(folder) {
    // Walk UP through link tokens (hashed URLs): every level is fetched by
    // its opaque token, never by a row number. A missing parent just stops
    // the breadcrumb early - navigation itself never depends on it.
    const chain = [];
    let node = folder;
    for (let guard = 0; guard < 8 && node; guard++) {
      chain.unshift({ id: Number(node.id), name: node.name, link: node.link_id || null });
      const parentId = node.parent_id ? Number(node.parent_id) : 0;
      if (!parentId) break;
      let parent = destById.get(parentId) || null;
      if (!parent && node.parent_link) {
        try {
          parent = (await get(`/albums/${node.parent_link}`)).album;
        } catch {
          parent = null;
        }
      }
      if (!parent) break;
      node = parent;
    }
    if (!chain.length) return;
    destState.path = chain;
    destState.parent = chain[chain.length - 1].id;
    destState.search = '';
    destState.results = [];
    searchEl.value = '';
    loadLevel();
  }

  /** Clicking a folder takes you INTO that folder (owner rule). */
  function enterFolder(folder) {
    destState.path.push({ id: Number(folder.id), name: folder.name, link: folder.link_id || null });
    destState.parent = Number(folder.id);
    loadLevel();
  }

  /** The view's "Upload here": aim the queue at the folder on screen. */
  async function uploadHere() {
    if (destState.parent != null) {
      const cur = destState.path[destState.path.length - 1];
      albumId = cur ? cur.id : null;
      destName = cur ? cur.name : 'this folder';
      destIsDefault = false;
    } else {
      const root = await rootTarget();
      albumId = root.id;
      destName = root.name;
      destIsDefault = Boolean(defaultAlbum) && root.id != null;
    }
    paintHint();
    toast(`Uploads will go to "${destName}".`, 'success');
  }

  function paintHint() {
    clear(destHint);
    const where = destIsDefault && user ? `${destName} (your default folder)` : destName;
    destHint.appendChild(h('span', {}, `Files go to: ${where}`));
  }

  function paintLevel() {
    // "Copy link" only makes sense for a real folder on screen
    if (copyLinkBtn) copyLinkBtn.classList.toggle('hide', destState.parent == null);
    // breadcrumb: ROOT / folder / subfolder, each step clickable
    clear(crumbEl);
    const rootLabel = user ? 'Folders' : (guestRoot ? guestRoot.name : 'Guest album');
    const crumbs = [h('button', {
      class: destState.parent == null ? 'crumb here' : 'crumb',
      type: 'button', onclick: () => gotoPath(-1),
    }, rootLabel)];
    destState.path.forEach((seg, i) => {
      crumbs.push(h('span', { class: 'crumb-sep' }, ' \u203A '));
      crumbs.push(h('button', {
        class: i === destState.path.length - 1 ? 'crumb here' : 'crumb',
        type: 'button', onclick: () => gotoPath(i),
      }, seg.name));
    });
    crumbEl.append(...crumbs);

    clear(rowsEl);
    if (destState.search) {
      if (destState.loading) {
        rowsEl.appendChild(state('Searching folders...', { spinner: true }));
      } else if (destState.error) {
        rowsEl.appendChild(h('div', { class: 'muted', style: 'font-size:.8rem' }, destState.error));
      } else if (!destState.results.length) {
        rowsEl.appendChild(h('div', { class: 'muted', style: 'font-size:.8rem' },
          `No folder matches "${destState.search}".`));
      } else {
        for (const folder of destState.results) {
          rowsEl.appendChild(
            h('div', { class: 'dest-row' },
              h('button', { class: 'dest-name', type: 'button', title: pathOf(folder), onclick: () => jumpTo(folder) },
                h('span', { class: 'dest-ico' }, '\uD83D\uDCC1'),
                h('span', { class: 'dest-label' }, pathOf(folder))),
              h('span', { class: 'dest-count muted' }, String(folder.video_count || 0)))
          );
        }
      }
      paintHint();
      return;
    }
    if (destState.loading) {
      rowsEl.appendChild(state('Loading folders...', { spinner: true }));
    } else if (destState.error) {
      rowsEl.appendChild(h('div', { class: 'muted', style: 'font-size:.8rem' }, destState.error));
    } else if (!destState.folders.length) {
      rowsEl.appendChild(h('div', { class: 'muted', style: 'font-size:.8rem' },
        user ? 'No folders inside this one.' : 'No folders in the Guest album yet.'));
    } else {
      for (const folder of destState.folders) {
        rowsEl.appendChild(
          h('div', { class: 'dest-row' },
            h('button', { class: 'dest-name', type: 'button', title: `Open "${folder.name}"`, onclick: () => enterFolder(folder) },
              h('span', { class: 'dest-ico' }, '\uD83D\uDCC1'),
              h('span', { class: 'dest-label' }, folder.name)),
            h('span', { class: 'dest-count muted' }, String(folder.video_count || 0)))
        );
      }
    }
    paintHint();
  }

  /** "+ New folder" - creates one inside the folder on screen (Windows-style). */
  function newFolder() {
    const roleLevel = Number(currentUser()?.role_level) || 0;
    const parent = destState.parent;
    const name = h('input', { placeholder: 'Folder name (1-60 characters)' });
    const desc = h('input', { placeholder: 'Description (optional)' });
    const vis = visibilitySelect({ roleLevel, current: 'public' });
    const err = h('div');
    const m = modal({
      title: parent ? 'New folder inside this one' : 'New folder',
      body: h('div', {}, h('label', {}, 'Name'), name, h('label', {}, 'Description'), desc, h('label', {}, 'Visibility'), vis,
        h('p', { class: 'muted', style: 'font-size:.85rem;margin:6px 0 0' }, visibilityHelp(roleLevel)), err),
      actions: [{
        label: 'Create',
        class: 'primary',
        closeOnClick: false,
        onClick: async () => {
          clear(err);
          try {
            const payload = { name: name.value, description: desc.value };
            if (parent) payload.parent_id = parent;
            const visValue = visibilityValue(vis);
            if (visValue !== undefined) payload.visibility = visValue;
            const res = await post('/albums', payload);
            // show it right away and make it the destination
            const key = levelKey();
            if (!destCache.byParent.has(key)) destCache.byParent.set(key, []);
            destCache.byParent.get(key).push(res.album);
            destCache.known.add(key);
            destState.folders = destCache.byParent.get(key);
            albumId = res.album.id;
            destName = res.album.name;
            destIsDefault = false;
            paintLevel();
            toast(`Folder "${res.album.name}" created and selected.`, 'success');
            m.close();
          } catch (e) {
            err.appendChild(alertBox(e.message, 'error'));
          }
        },
      }],
    });
  }

  // "Upload here" on a folder page drops you INSIDE that folder, aiming the
  // queue at it (locked folders included - the server re-checks the lock).
  if (wantedAlbum && user) {
    try {
      const chain = [];
      let cur = wantedAlbum; // link token from the URL
      for (let guard = 0; guard < 8 && cur; guard++) {
        const a = (await get(`/albums/${cur}`)).album;
        if (!a) break;
        chain.unshift({ id: Number(a.id), name: a.name, link: a.link_id || null });
        cur = a.parent_link || null;
      }
      if (chain.length) {
        destState.path = chain;
        destState.parent = chain[chain.length - 1].id;
        albumId = destState.parent;
        destName = chain[chain.length - 1].name;
        destIsDefault = false;
      }
    } catch {
      /* gone or not visible here - fall back to the default folder */
    }
  }

  /** Windows-style "copy link": the URL of the folder on screen (owner,
   *  2026-10-30). Only meaningful inside a folder - the root is not one. */
  async function copyFolderLink() {
    const cur = destState.path[destState.path.length - 1];
    if (!cur || !cur.link) {
      toast('Open the folder first, then copy the link from the address bar.', 'warn');
      return;
    }
    const ok = await copyText(`${location.origin}/album.html?id=${cur.link}`);
    toast(ok ? 'Folder link copied.' : 'Copy failed - copy it from the address bar instead.', ok ? 'success' : 'error');
  }

  // the widget itself: breadcrumb, the folder list, Upload here / New folder
  // ("Copy link" exists only INSIDE a folder and is toggled on every paint)
  const copyLinkBtn = h('button', { class: 'btn ghost sm hide', type: 'button', onclick: () => copyFolderLink() }, 'Copy link');
  destPicker = {
    root: h('div', { class: 'dest-fm' },
      crumbEl,
      h('div', { class: 'dest-search-row' }, searchEl),
      rowsEl,
      h('div', { class: 'dest-toolbar' },
        h('button', { class: 'btn sm', type: 'button', onclick: () => uploadHere() }, 'Upload here'),
        copyLinkBtn,
        user
          ? h('button', { class: 'btn secondary sm', type: 'button', onclick: () => newFolder() }, '+ New folder')
          : null),
      destHint),
    refresh: loadLevel,
  };

  paintLevel();
  loadLevel();

  /** Make the chosen folder the account's default: uploads land there until
   *  it is changed again (exactly one default folder per account). */
  async function setDefaultAlbum() {
    if (!user) return;
    if (!albumId) return toast('Pick a folder first.', 'warn');
    try {
      await patch(`/albums/${albumId}`, { set_default: true });
      toast('Default folder updated - uploads land there from now on.', 'success');
    } catch (e) {
      toast(e.message, 'error');
    }
  }

  const extList = (cfg.allowed_extensions || '').split(',').filter(Boolean);
  const shownExts = extList.slice(0, 8).join(', ').toUpperCase();
  const extraExts = extList.length > 8 ? ` +${extList.length - 8} more` : '';
  // --- FIX: create the hidden file input so "Choose videos" works ---
  const fileInput = h('input', { type: 'file', accept: 'video/*', multiple: true, style: 'display:none' });
  fileInput.addEventListener('change', () => {
    addFiles(fileInput.files);
    fileInput.value = '';
  });
  // ------------------------------------------------------------
  // CENTER of the owner's reference layout (2026-10-30): one big dashed drop
  // zone filling the middle column - click it or drop files onto it.
  const dropZone = h(
    'section',
    {
      class: 'card drop-card',
      onclick: () => fileInput.click(),
      ondragover: (e) => { e.preventDefault(); },
      ondrop: (e) => {
        e.preventDefault();
        handleDrop(e.dataTransfer);
      },
    },
    h('div', { style: 'font-size:2rem;line-height:1' }, '☁️'),
    h('h2', { style: 'margin:10px 0 4px' }, 'Upload Files'),
    h('p', { class: 'muted', style: 'margin:0' }, 'Drag and drop files or a whole folder here, or click to select files'),
          h('p', { class: 'muted', style: 'margin:4px 0 0;font-size:.82rem' },
      `Up to ${fmtBytes(cfg.max_file_bytes || 0)} each · ${shownExts}${extraExts}`),
    h('div', { class: 'row', style: 'justify-content:center;gap:8px;margin-top:10px' },
      h('span', { class: 'info-tip', tabindex: '0', 'aria-label': 'File limits',
        title: `Up to ${fmtBytes(cfg.max_file_bytes || 0)} each · ${shownExts}${extraExts} · drop a FOLDER and it becomes a folder of that name · uploaded directly to the video provider` }, 'ℹ'))
  );

  const queueSel = h(
    'select',
    {
      onchange: (e) => {
        concurrency = Number(e.target.value);
        localStorage.setItem('al_queue_size', String(concurrency));
        const queueInfo = $('#upload-info');
  if (queueInfo) queueInfo.title = uploadInfoText(concurrency);
        startAll();
      },
    },
    ...Array.from({ length: maxConc }, (_, i) => i + 1).map((n) => h('option', { value: String(n) }, `${n} at a time`))
  );
  queueSel.value = String(concurrency);

  const listEl = h('div', { id: 'queue' });

  // --- UPLOAD SERVERS (owner, 2026-11-27) ---------------------------------
  // Every file now goes to EVERY server at the same time, so there is nothing
  // to choose: the list only says where the copies are made and which sizes
  // each server accepts (a bigger file simply skips the smaller server).
  const serverNote = h('p', { class: 'muted', style: 'font-size:.75rem;margin:4px 0 0' },
    'Each file is uploaded to all of these at once. A server whose own size limit is smaller than the file is skipped for that file.');
  const serverSel = h('div', { class: 'server-list' },
    ...listServers().map((s) => {
      const limit = Number(s.max_file_bytes) || 0;
      return h('div', { class: 'server-item' },
        h('span', { class: 'server-name' }, s.name),
        h('span', { class: 'muted', style: 'font-size:.75rem' },
          limit ? `up to ${fmtBytes(limit)}` : 'no fixed limit'));
    }));

  // (Folder creation lives in the destination file-manager above - the
  //  "+ New folder" button of the picker itself.)

  // LEFT of the owner's reference layout: the upload controls card.
  const controlsCard = h(
    'section',
    { class: 'card upload-controls' },
    h('h1', {}, isGuestPage ? 'Guest upload' : 'Upload controls'),
      // Long explanations became a hoverable info tip (owner rule, 2026-10-29):
      // the upload page must fit the viewport without scrolling.
      h('div', { class: 'row', style: 'gap:8px;align-items:center;margin-top:2px' },
        h('span', {
          class: 'info-tip', id: 'upload-info', tabindex: '0', 'aria-label': 'About uploads',
          title: guestMode
            ? 'No account needed. Files are uploaded straight to the video provider and land in the Guest album - or in the folder you pick below - tied to this browser only; they never appear on your profile. Sign in any time to organise your own albums.'
            : uploadInfoText(concurrency),
        }, '\u2139')),
      h('div', { class: 'dest-field' },
        h('label', {}, 'Upload servers'),
        serverSel,
        serverNote),
      h('div', { class: 'dest-field' },
        h('label', {}, user ? 'Destination folder' : 'Destination folder (Guest album)'),
        destPicker.root),
      wantedAlbum
        ? h('span', { class: 'info-tip', tabindex: '0', 'aria-label': 'Destination note',
            title: 'Uploading into the folder you came from. Change it here if you like.' }, '\u2139')
        : null,
      h('div', { class: 'row', style: 'gap:8px;margin-top:8px' },
        h('button', { class: 'btn', type: 'button', style: 'flex:1 1 0', onclick: () => fileInput.click() }, 'Choose videos'),
        h('button', { class: 'btn secondary', type: 'button', style: 'flex:1 1 0', onclick: () => clearFinished() }, 'Clear finished')
      ),
      h('div', { class: 'row', style: 'gap:8px;flex-wrap:wrap;align-items:center;margin-top:8px' },
        user ? h('button', { class: 'btn ghost sm', type: 'button', onclick: () => setDefaultAlbum() }, 'Set as default') : null,
        h('label', { style: 'margin:0 0 0 auto' }, 'Queue ', queueSel)
      ),
      h('div', { class: 'row', style: 'gap:6px;align-items:center;margin-top:8px' },
        h('span', { class: 'info-tip', tabindex: '0', 'aria-label': 'Queue tips',
          title: 'Use the arrows next to a waiting file to change its order. Reordering happens in your browser only - it never costs a request, so it is free for the site.' }, 'ℹ'))
  );

  // --- ADD FILES FROM FILEDITCH LINKS (owner, 2026-11-29) ------------------
  // Somebody who already has files on FileDitch can paste their links - one
  // link or a whole list - and each becomes a catalogue entry. Nothing is
  // uploaded: the file stays on FileDitch and plays from there. ONE request
  // per batch keeps the free API budget untouched, and the server does the
  // parsing/validating so a junk link can never enter the catalogue.
  const linkBox = h('textarea', {
    rows: '3',
    style: 'width:100%;resize:vertical;font-family:inherit',
    placeholder: 'https://fileditchvids.st/.../clip.mp4\nOne link per line - or paste a whole list',
    'aria-label': 'FileDitch links',
    oninput: () => {
      const n = parseLinkBox(linkBox.value).length;
      linkCount.textContent = n ? `${n} link${n === 1 ? '' : 's'} found` : '';
    },
  });
  const linkCount = h('span', { class: 'muted', style: 'font-size:.78rem' });
  const linkOutcome = h('div', { class: 'muted', style: 'font-size:.82rem;margin-top:6px' });
  const addLinksBtn = h('button', {
    class: 'btn secondary', type: 'button', style: 'flex:1 1 0',
    onclick: () => addFromLinks(),
  }, 'Add links');

  const linksCard = h('section', { class: 'card' },
    h('h2', { style: 'margin:0 0 4px;font-size:1rem' }, 'Add files from FileDitch links'),
    h('p', { class: 'muted', style: 'margin:0 0 6px;font-size:.8rem' },
      'Already on FileDitch? Paste the file links (one per line) and they are added to the catalogue - the files stay on FileDitch.'),
    linkBox,
    h('div', { class: 'row', style: 'gap:8px;align-items:center;margin-top:6px' }, addLinksBtn, linkCount),
    linkOutcome
  );

  /** Split pasted text into unique link strings (same rule as the server). */
  function parseLinkBox(text) {
    const seen = new Set();
    const out = [];
    for (const raw of String(text || '').split(/[\s,]+/)) {
      const link = raw.trim().replace(/[<>()\[\]"',;]+$/g, '');
      if (!link || seen.has(link)) continue;
      seen.add(link);
      out.push(link);
    }
    return out;
  }

  async function addFromLinks() {
    const links = parseLinkBox(linkBox.value);
    if (!links.length) {
      toast('Paste at least one FileDitch link first.', 'warn');
      return;
    }
    addLinksBtn.disabled = true;
    linkOutcome.textContent = `Adding ${links.length} link(s)...`;
    try {
      const res = await post('/uploads/fileditch-links', { links, album_id: albumId || undefined });
      const results = res.results || [];
      const added = results.filter((r) => r.ok && !r.duplicate);
      const dup = results.filter((r) => r.ok && r.duplicate);
      const bad = results.filter((r) => !r.ok);
      clear(linkOutcome);
      linkOutcome.appendChild(h('div', {},
        `${added.length} added \u00B7 ${dup.length} already there \u00B7 ${bad.length} skipped`));
      for (const r of results) {
        if (r.ok && r.video) {
          linkOutcome.appendChild(h('div', { class: 'row', style: 'gap:6px;align-items:center;font-size:.8rem' },
            h('span', { class: 'grow' }, r.video.title || r.url),
            h('a', { class: 'btn ghost sm', href: `/video.html?id=${r.video.link_id}` }, 'View')));
        } else if (!r.ok) {
          linkOutcome.appendChild(h('div', { style: 'font-size:.8rem' }, `${r.url} - ${r.message}`));
        }
      }
      if (added.length) {
        linkBox.value = '';
        linkCount.textContent = '';
        if (queue.length === 0) maybeStartBatch();
        for (const r of added) if (r.video) await includeInBatch({ video: r.video });
        renderQueue();
        toast(`${added.length} link(s) added.`, 'success');
      } else if (!bad.length) {
        toast('Every link was already in the catalogue.', 'warn');
      }
    } catch (e) {
      linkOutcome.textContent = e && e.message ? e.message : 'Could not add those links.';
    } finally {
      addLinksBtn.disabled = false;
    }
  }

  // Owner's reference layout (2026-10-30): THREE columns - controls on the
  // left, the big drop zone in the middle, the three status cards on the
  // right. Each card scrolls inside itself; the PAGE never scrolls.
  shareHost = h('section', { id: 'share-panel', class: 'card hide' });
  const recoveryCard = user
    ? h('section', { id: 'recovery-section', class: 'card hide' }, h('h2', {}, 'Upload recovery'))
    : null;

  const leftCol = h('div', { class: 'upload-col upload-left' }, controlsCard, shareHost, recoveryCard);
  const centerCol = h('div', { class: 'upload-col' }, dropZone, linksCard);
  const statusCol = h('div', { class: 'upload-col status-col' }, listEl);

  clear(view).appendChild(h('div', { class: 'upload-grid' }, leftCol, centerCol, statusCol));

  if (user) renderRecovery();
  // Paint the three status cards immediately - the layout exists even when
  // the queue is empty (owner rule: Uploading / Completed / Errors, always there).
  renderQueue();
}

function addFiles(entries) {
  const list = Array.from(entries || []);
  if (!list.length) return;
  const fresh = queue.length === 0; // first file of a batch
  let added = 0;
  let skipped = 0;
  const touched = [];
  for (const entry of list) {
    if (entry && entry.tree) {
      // A folder pick/drop: unsupported files vanish without an error row,
      // and a folder with nothing supported is never created (owner rule).
      const kept = entry.tree.filter((t) => validateFile(t.file).ok);
      skipped += entry.tree.length - kept.length;
      if (!kept.length) continue;
      // The folder lands at the level the picker is SHOWING: at the root that
      // is a new public album at the top level, inside a folder it nests there.
      const dest = entry.destAlbumId != null ? entry.destAlbumId : destParentFn();
      const top = makeGroup(entry.folderName, null, dest);
      if (!top) {
        // Guests cannot create folders - their files still upload, one by one.
        for (const t of kept) addFile(t.file);
        added += kept.length;
        continue;
      }
      materialiseTree(top, kept);
      touched.push(top);
      added += kept.length;
    } else {
      const file = entry && entry.tree ? entry.tree[0].file : entry;
      if (addFile(file)) added += 1;
    }
  }
  renderQueue();
  if (added) {
    const folderNote = touched.length ? ` in ${touched.length} folder(s)` : '';
    toast(`${added} file(s) added${folderNote}${skipped ? `, ${skipped} unsupported skipped` : ''}.`, 'success');
  }
  if (fresh && added) maybeStartBatch();
  if (added) startAll();
}

function addFile(file) {
  const check = validateFile(file);
  queue.push({
    key: newIdempotencyKey(),
    file,
    group: null,
    status: check.ok ? 'queued' : 'error',
    progress: 0,
    error: check.ok ? null : check.message,
    server: 'anonmp4', // replaced by whichever server wins the transfer
    provider: null,
    video: null,
    abort: null,
    stalled: false,
  });
  return check.ok;
}

// --- FOLDER DROPS & PICKS (owner rule, 2026-10-31) -------------------------
// Dropping a folder uploads it AS a folder of that name at the destination,
// structure intact. Unsupported files inside are skipped without an error
// row, and a folder with nothing supported creates nothing at all.

/** readEntries() hands back at most 100 entries per call - keep reading. */
function readAllEntries(reader) {
  return new Promise((resolve, reject) => {
    const all = [];
    const step = () => reader.readEntries((batch) => {
      if (!batch || !batch.length) return resolve(all);
      all.push(...batch);
      step();
    }, reject);
    step();
  });
}

const fileOf = (entry) => new Promise((resolve, reject) => entry.file(resolve, reject));

/** Collect one directory subtree as { file, path } pairs. `prefix` is the
 *  path of the entry's PARENT relative to the dropped folder - so the
 *  dropped folder's own name never appears inside its own paths. */
async function walkEntry(entry, prefix, out) {
  if (entry.isFile) {
    let f = null;
    try { f = await fileOf(entry); } catch { return; }
    if (f) out.push({ file: f, path: prefix ? `${prefix}/${f.name}` : f.name });
    return;
  }
  if (!entry.isDirectory) return;
  let kids = [];
  try { kids = await readAllEntries(entry.createReader()); } catch { return; }
  const next = prefix ? `${prefix}/${entry.name}` : entry.name;
  for (const kid of kids) await walkEntry(kid, next, out);
}

/** A plain multi-file drop stays a plain multi-file drop; a drop that contains
 *  at least one folder splits into one entry per folder plus loose files. */
async function handleDrop(dt) {
  if (!dt) return;
  const raw = dt.items ? Array.from(dt.items) : [];
  const entries = raw.map((it) => (typeof it.webkitGetAsEntry === 'function' ? it.webkitGetAsEntry() : null));
  if (!entries.some((en) => en && en.isDirectory)) {
    addFiles(dt.files);
    return;
  }
  const folders = [];
  const loose = [];
  for (const en of entries) {
    if (!en) continue;
    if (en.isDirectory) {
      let kids = [];
      try { kids = await readAllEntries(en.createReader()); } catch { kids = []; }
      const tree = [];
      for (const kid of kids) await walkEntry(kid, '', tree);
      if (tree.length) folders.push({ folderName: en.name, tree }); // empty folder = nothing
    } else if (en.isFile) {
      try { loose.push(await fileOf(en)); } catch { /* unreadable - skipped */ }
    }
  }
  if (!folders.length && !loose.length) {
    addFiles(dt.files);
    return;
  }
  addFiles([...loose.filter(Boolean), ...folders]);
}

/** The album for a folder group: parents are created first, and a folder that
 *  already has that name in that exact place is REUSED (dropping the same
 *  folder twice merges into it instead of failing). */
function ensureAlbum(group) {
  if (group.albumId) return Promise.resolve(group.albumId);
  if (group.creating) return group.creating;
  group.creating = (async () => {
    const parentId = group.parent ? await ensureAlbum(group.parent) : group.destAlbumId;
    const payload = { name: group.name };
    if (parentId) payload.parent_id = parentId;
    try {
      const res = await post('/albums', payload);
      group.albumId = res.album.id;
    } catch (e) {
      if (!e || e.code !== 'duplicate') throw e;
      const q = parentId ? `parent_id=${parentId}` : 'top=1';
      const res = await get(`/albums?scope=destinations&${q}&size=100`);
      const found = (res.albums || []).find((a) => a && a.name === group.name);
      if (!found) throw e;
      group.albumId = found.id;
    }
    return group.albumId;
  })();
  group.creating.catch(() => { group.creating = null; }); // a retry may try again
  return group.creating;
}

/** A folder group (queue + album). `destAlbumId` is the destination AT DROP
 *  TIME so the folder always lands where the uploader saw it. */
function makeGroup(name, parent, destAlbumId) {
  const clean = String(name || '').replace(/[\\/]+/g, ' ').trim().slice(0, 60) || 'Folder';
  const existing = groups.find((g) => g.name === clean && g.parent === parent && !g.albumId && !g.error);
  if (existing) return existing;
  if (!currentUser()) {
    toast(`Folders need an account - "${clean}" was skipped; its files upload individually.`, 'warn');
    return null;
  }
  const g = {
    id: `g${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`,
    name: clean,
    parent,
    depth: parent ? parent.depth + 1 : 0,
    destAlbumId,
    albumId: null,
    creating: null,
    error: null,
    collapsed: false,
  };
  groups.push(g);
  return g;
}

/** Turn kept files (with paths like "A/B/clip.mp4") into nested groups. */
function materialiseTree(top, kept) {
  const buckets = new Map(); // parentGroup -> Map(name -> files)
  const put = (grp, name, file) => {
    if (!buckets.has(grp)) buckets.set(grp, new Map());
    const m = buckets.get(grp);
    if (!m.has(name)) m.set(name, []);
    m.get(name).push(file);
  };
  for (const t of kept) {
    const parts = String(t.path || t.file.name).split('/').filter(Boolean);
    let grp = top;
    let prefix = top.name;
    // create a nested group for every level ABOVE the file itself
    for (let i = 0; i < parts.length - 1; i++) {
      const subName = parts[i];
      prefix = `${prefix}/${subName}`;
      let child = groups.find((g) => g.parent === grp && g.name === subName);
      if (!child) child = makeGroup(subName, grp, grp.destAlbumId);
      if (!child) { grp = null; break; }
      grp = child;
    }
    if (!grp) continue;
    put(grp, parts[parts.length - 1] || t.file.name, t.file);
  }
  // every group with at least one direct file becomes an item list
  for (const [grp, files] of buckets) {
    for (const [fname, list] of files) {
      void fname;
      for (const file of list) {
        queue.push({
          key: newIdempotencyKey(),
          file,
          group: grp,
          status: 'queued',
          progress: 0,
          error: null,
          provider: null,
          video: null,
          abort: null,
          stalled: false,
        });
      }
    }
  }
  // folders that held ONLY unsupported files never come into existence
  pruneEmptyGroups();
}

/** Drop groups that ended up with no files at all. */
function pruneEmptyGroups() {
  for (let i = groups.length - 1; i >= 0; i--) {
    const g = groups[i];
    const hasFiles = queue.some((it) => it.group === g);
    const hasChild = groups.some((c) => c.parent === g);
    if (!hasFiles && !hasChild) groups.splice(i, 1);
  }
}

function startAll() {
  for (const item of queue) if (item.status === 'queued') pump();
  pump();
}

function pump() {
  while (running < concurrency) {
    const next = queue.find((i) => i.status === 'queued');
    if (!next) return;
    running += 1;
    runItem(next).finally(() => {
      running -= 1;
      pump();
    });
  }
}

async function runItem(item) {
  item.status = 'uploading';
  item.progress = 0;
  item.error = null;
  // A file inside a dropped/picked FOLDER records into that folder's album,
  // created here (parents first) so the structure survives the upload.
  let targetAlbum = albumId;
  if (item.group) {
    try {
      targetAlbum = await ensureAlbum(item.group);
      item.group.error = null;
    } catch (e) {
      item.status = 'error';
      item.error = `Folder "${item.group.name}" could not be created: ${e && e.message ? e.message : 'please try again.'}`;
      item.group.error = item.error;
      renderQueue();
      return;
    }
  }
  renderQueue();

  try {
    if (!item.provider) {
      let lastAt = Date.now();
      let lastLoaded = 0;
      item.stalled = false;
      const watchdog = setInterval(() => {
        if (Date.now() - lastAt > 20000) {
          item.stalled = true;
          updateItem(item);
        }
      }, 5000);
      try {
        // Every server at once: one success becomes the primary copy, the
        // rest are stored as mirrors of the same video.
        const sent = await uploadEverywhere(item.file, {
          onProgress: (p) => {
            const now = Date.now();
            const loaded = p * item.file.size;
            if (now - lastAt > 800 && loaded > lastLoaded) {
              item.speed = (loaded - lastLoaded) / ((now - lastAt) / 1000);
              lastLoaded = loaded;
            }
            lastAt = now;
            item.stalled = false;
            item.eta = item.speed > 0 ? (item.file.size - loaded) / item.speed : null;
            item.progress = p;
            updateItem(item);
          },
          onAbort: (register) => {
            item.abort = register;
          },
        });
        item.provider = sent.primary.provider;
        item.server = sent.primary.server;
        // A copy on a server that cannot be embedded (Gofile today) is still
        // recorded, but the video page links out to it instead of showing a
        // player - say that on the finished row so nobody is surprised.
        if (sent.primary.playable === false) {
          item.note = `Stored on ${sent.primary.name} - it plays on ${sent.primary.name}'s own site (the video page links there).`;
        }
        item.mirrors = sent.results
          .filter((r) => r.ok && r.server !== sent.primary.server)
          .map((r) => ({ server: r.server, provider: r.provider }));
        const done = sent.results.filter((r) => r.ok).map((r) => r.name);
        const missed = sent.results.filter((r) => !r.ok).map((r) => r.name);
        item.serversNote = `${done.join(' + ')}${missed.length ? ` (not ${missed.join(', ')})` : ''}`;
      } finally {
        clearInterval(watchdog);
      }
    }

    // Cancelled while the transfer was starting up: stop before we record it.
    if (item.status === 'cancelled') {
      renderQueue();
      return;
    }

    item.progress = 0.99;
    if (item.status === 'cancelled') {
      renderQueue();
      return;
    }
    item.status = 'recording';
    renderQueue();

    const res = await recordSingleUpload({
      provider: item.provider,
      server: item.server,
      mirrors: item.mirrors || [],
      file: item.file,
      idempotencyKey: item.key,
      albumId: targetAlbum,
    });
    // { video } on success (also for a duplicate, which carries the existing
    // row), null when the catalogue call itself failed.
    if (res && res.video) {
      item.status = 'done';
      item.video = res.video;
      if (res.duplicate) item.note = 'Already in the catalogue (duplicate ignored).';
    } else {
      item.status = 'error';
      item.error = 'Upload failed.';
    }
    renderQueue();
    if (item.video) includeInBatch(item);
  } catch (err) {
    if (err && err.cancelled) {
      item.status = 'cancelled';
      renderQueue();
      return;
    }
    if (err && err.code === 'pending_listing') {
      item.status = 'pending';
      item.error = err.message;
      item.recoveryId = err.data && err.data.error && err.data.error.recovery_id;
      renderQueue();
      if (currentUser()) renderRecovery();
      return;
    }
    item.status = 'error';
    item.error = err && err.message ? err.message : 'Upload failed.';
    // A rate-limited row says HOW LONG to wait instead of leaving the user
    // guessing (the 429 that locked TractorBoy80 out, 2026-10-30).
    if (err && err.code === 'rate_limited') {
      const waitSec = err.data && err.data.error && err.data.error.retry_after;
      if (waitSec) {
        const mins = Math.max(1, Math.ceil(Number(waitSec) / 60));
        item.error += ` Try again in about ${mins} minute${mins === 1 ? '' : 's'}.`;
      }
    }
    renderQueue();
  }
}

// Owner's layout (2026-10-30): the status sidebar splits into TWO halves.
// LEFT half = the live Uploading queue only, always expanded (it is given its
// space solely for that). RIGHT half = Completed + Errors, each collapsible.
// Every row is one long name+size line: plain while queued, light green once
// uploading, a dark green fill grows from the left with the bytes, fully green
// = completed, fully red = failed. No speed / ETA / percent text anywhere.
// The folded state survives every repaint - progress ticks re-render often.
const queueFold = { done: false, errors: false };
// Which folder groups are folded away in the queue (owner rule: every folder
// in the queue is a collapsible group with its own combined progress).
const collapsedGroups = new Set();
const ACTIVE = ['queued', 'uploading', 'recording'];

const QUEUE_TONE = { active: 'is-uploading', done: 'is-done', errors: 'is-errors' };

function queueSection(key, title, items, extra = null, emptyText = '') {
  const folded = Boolean(queueFold[key]);
  // The Uploading half never folds - it owns its half of the sidebar.
  const titleEl = key === 'active'
    ? h('div', { class: 'queue-title' }, `${title} (${items.length})`)
    : h(
        'button',
        {
          class: 'btn ghost sm',
          type: 'button',
          'aria-expanded': String(!folded),
          onclick: () => { queueFold[key] = !queueFold[key]; renderQueue(); },
        },
        `${folded ? '\u25B8' : '\u25BE'} ${title} (${items.length})`
      );
  const head = h(
    'div',
    { class: 'row between', style: 'align-items:center' },
    titleEl,
    extra
  );
  const body = h(
    'div',
    { class: folded ? 'hide' : 'queue-body', dataset: { sec: key } },
    items.length
      ? rowsFor(items)
      : h('div', { class: 'muted', style: 'font-size:.82rem' }, emptyText)
  );
  return h('div', { class: `${folded ? 'queue-section folded' : 'queue-section'} ${QUEUE_TONE[key] || ''}` }, head, body);
}

/** Queue rows: plain files first, then every folder as a COLLAPSIBLE group
 *  (owner rule, 2026-10-31) - the header carries the combined progress of
 *  everything under it, each video keeps its own row underneath. */
function rowsFor(items) {
  const hasGroups = items.some((i) => i.group);
  if (!hasGroups) return items.map((it) => queueRow(it));

  const inSet = new Set(items.map((i) => i.group).filter(Boolean));
  const under = (g, root) => {
    for (let c = g; c; c = c.parent) if (c === root) return true;
    return false;
  };
  const rootOf = (g) => {
    let c = g;
    while (c.parent && inSet.has(c.parent)) c = c.parent;
    return c;
  };

  const clusters = new Map();
  const out = [];
  for (const it of items) {
    if (!it.group) { out.push(queueRow(it)); continue; }
    const root = rootOf(it.group);
    if (!clusters.has(root)) clusters.set(root, []);
    clusters.get(root).push(it);
  }

  for (const [root, members] of clusters) {
    const visit = (grp, depth) => {
      const mine = members.filter((i) => i.group === grp);
      const kids = groups.filter((g) => g.parent === grp && members.some((i) => under(i.group, g)));
      if (!mine.length && !kids.length) return;
      const all = members.filter((i) => under(i.group, grp));
      const pct = all.length
        ? Math.round((all.reduce((s, i) => s + (i.status === 'done' ? 1 : Number(i.progress) || 0), 0) / all.length) * 100)
        : 0;
      const open = !collapsedGroups.has(grp.id);
      out.push(
        h('div', { class: 'qgroup', style: depth ? `margin-left:${depth * 10}px` : '' },
          h('button', {
            class: 'qgroup-head', type: 'button', 'aria-expanded': String(open),
            title: `${pct}% of this folder uploaded`,
            onclick: () => {
              if (open) collapsedGroups.add(grp.id); else collapsedGroups.delete(grp.id);
              renderQueue();
            },
          },
            // the NAME ROW IS THE BAR (owner, 2026-10-31): it fills from the
            // left with the combined progress of every file in the folder.
            h('i', { class: 'qfill', style: `width:${pct}%` }),
            h('span', { class: 'qgroup-caret' }, open ? '\u25BE' : '\u25B8'),
            h('span', { class: 'qgroup-name' }, grp.name),
            h('span', { class: 'qgroup-count muted' }, String(all.length)),
            h('span', { class: 'qgroup-pct muted' }, `${pct}%`)))
      );
      if (!open) return;
      for (const it of mine) out.push(queueRow(it));
      for (const k of kids) visit(k, depth + 1);
    };
    visit(root, 0);
  }
  return out;
}

function queueRow(item) {
  const pct = Math.round(item.progress * 100);
  const waiting = item.status === 'queued';
  const running = item.status === 'uploading' || item.status === 'recording';
  const done = item.status === 'done';
  const failed = item.status === 'error' || item.status === 'cancelled';
  const cls = ['upload-item', running ? 'filling' : '', done ? 'done' : '', failed ? 'failed' : '']
    .filter(Boolean).join(' ');
  const waitingList = queue.filter((i) => i.status === 'queued');
  const pos = waitingList.indexOf(item);
  // Arrows for every waiting file as long as another one is waiting - the
  // order of the waiting files is what they control.
  const canUp = waiting && pos > 0;
  const canDown = waiting && pos >= 0 && pos < waitingList.length - 1;
  // One long row: name + size only. The row itself is the bar - a dark green
  // fill grows from the left while it uploads (no speed / time / percent).
  const indent = item.group ? item.group.depth * 10 : 0;
  return h(
    'div',
    {
      class: cls,
      style: indent ? `margin-left:${indent}px` : null,
      dataset: { key: item.key },
      // full status text stays on hover so the row itself stays clean
      title: [item.file.name, `${fmtBytes(item.file.size)}`, item.error, item.note]
        .filter(Boolean).join(' \u00B7 '),
    },
    running ? h('i', { class: 'fill', style: `width:${pct}%` }) : null,
    h('div', { class: 'row', style: 'gap:8px;align-items:center;flex-wrap:nowrap' },
      h('span', { class: 'name grow' }, item.file.name),
      h('span', { class: 'size' }, fmtBytes(item.file.size)),
      canUp ? h('button', { class: 'btn ghost sm', type: 'button', 'aria-label': 'Move up', onclick: () => moveInQueue(item, -1) }, '\u2191') : null,
      canDown ? h('button', { class: 'btn ghost sm', type: 'button', 'aria-label': 'Move down', onclick: () => moveInQueue(item, 1) }, '\u2193') : null,
      ACTIVE.includes(item.status)
        ? h('button', { class: 'btn ghost sm', type: 'button', onclick: () => cancelItem(item) }, 'Cancel')
        : null,
      failed
        ? h('button', { class: 'btn secondary sm', type: 'button', onclick: () => retryItem(item) }, 'Retry')
        : null,
      item.status === 'pending' ? h('button', { class: 'btn secondary sm', type: 'button', onclick: () => retryListing(item) }, 'Retry listing') : null,
      item.video ? h('a', { class: 'btn success sm', href: item.video.watch_url || item.video.download_url || `/video.html?id=${item.video.link_id}`, target: '_blank', rel: 'noopener noreferrer' }, 'View') : null
    ),
    // The failure reason used to live ONLY in the row's hover `title`, so
    // nobody on a phone ever saw WHY an upload failed (owner, 2026-10-30:
    // "the user didn't see any message"). Print it on the row itself.
    item.error ? h('div', { class: 'upload-error' }, item.error) : null
  );
}

function renderQueue() {
  const host = $('#queue');
  renderShare();
  if (!host) return;
  // Keep every box where the user scrolled it: the queue repaints on EVERY
  // status change, and without this each box snapped back to the top in the
  // middle of a batch - the boxes looked like they "jump" and nothing stayed
  // slidable while uploads ran (owner, 2026-10-31).
  // Keyed per section (not by index): folding a section changes how many
  // elements exist, so a plain index list misaligns and resets the wrong box.
  const keepScroll = {};
  [...host.querySelectorAll('[data-sec]')].forEach((el) => { keepScroll[el.dataset.sec] = el.scrollTop; });
  clear(host);
  const done = queue.filter((i) => i.status === 'done');
  const broken = queue.filter((i) => ['error', 'cancelled', 'pending'].includes(i.status));
  const live = queue.filter((i) => ACTIVE.includes(i.status));
  const retryable = broken.filter((i) => i.status === 'error' || i.status === 'cancelled');

  // Owner's layout (2026-10-30): the sidebar breaks into TWO parts - the left
  // half is solely the Uploading queue (never collapsible), the right half is
  // shared by Completed and Errors, each collapsible on its own.
  host.appendChild(queueSection('active', 'Uploading', live, null, 'Nothing uploading.'));
  host.appendChild(
    h('div', { class: 'queue-side', dataset: { sec: 'side' } },
      queueSection('done', 'Completed', done, null, 'Nothing uploaded yet.'),
      queueSection('errors', 'Errors', broken,
        h('span', { class: 'row', style: 'gap:6px' },
          retryable.length
            ? h('button', { class: 'btn secondary sm', type: 'button', onclick: () => retryAll() }, `Retry all (${retryable.length})`)
            : null,
          broken.some((i) => i.status === 'error' || i.status === 'cancelled')
            ? h('button', { class: 'btn ghost sm', type: 'button', onclick: () => clearBroken() }, 'Clear')
            : null),
        'No errors.'))
  );

  // Restore each box where the user had it (per section key). Covers the
  // phone layout too, where the whole .queue-side scrolls as one.
  [...host.querySelectorAll('[data-sec]')].forEach((el) => {
    const v = keepScroll[el.dataset.sec];
    if (v) el.scrollTop = v;
  });
}

/** Drop failed/cancelled rows from the list (they are never "finished"). */
function clearBroken() {
  for (let i = queue.length - 1; i >= 0; i--) {
    if (['error', 'cancelled'].includes(queue[i].status)) queue.splice(i, 1);
  }
  if (!queue.length && !batch.url) resetBatch();
  renderQueue();
}

function updateItem(item) {
  const row = document.querySelector(`[data-key="${item.key}"]`);
  if (!row) return;
  // the row itself is the bar: the dark green fill grows from the left
  const fill = row.querySelector('.fill');
  if (fill) fill.style.width = `${Math.round(item.progress * 100)}%`;
}

function cancelItem(item) {
  if (item.abort) {
    item.abort(); // in-flight transfer: the provider call is aborted
    return;
  }
  // still waiting its turn (or between steps): drop it from the queue
  if (item.status === 'queued' || item.status === 'uploading' || item.status === 'recording') {
    item.status = 'cancelled';
    item.note = null;
    renderQueue();
  }
}

/** Swap a waiting file with another waiting file: pure browser work, free. */
function moveInQueue(item, delta) {
  const waiting = queue.filter((i) => i.status === 'queued');
  const pos = waiting.indexOf(item);
  const other = waiting[pos + delta];
  if (pos < 0 || !other) return;
  const i = queue.indexOf(item);
  const j = queue.indexOf(other);
  [queue[i], queue[j]] = [queue[j], queue[i]];
  renderQueue();
}

/** Retries go to the BACK of the queue (owner rule), never ahead of new files. */
function retryItem(item) {
  item.status = 'queued';
  item.error = null;
  item.note = null;
  item.progress = 0;
  const i = queue.indexOf(item);
  if (i >= 0) {
    queue.splice(i, 1);
    queue.push(item);
  }
  renderQueue();
  startAll();
}

/** "Retry all": every failed file goes back into the queue, at the back. */
function retryAll() {
  const failed = queue.filter((i) => i.status === 'error' || i.status === 'cancelled');
  if (!failed.length) return;
  for (const item of failed) {
    item.status = 'queued';
    item.error = null;
    item.note = null;
    item.progress = 0;
    const i = queue.indexOf(item);
    if (i >= 0) queue.splice(i, 1);
    queue.push(item);
  }
  renderQueue();
  startAll();
  toast(`${failed.length} file(s) queued again.`, 'success');
}

/** Retry ONLY the catalogue write: the file is never uploaded twice. */
async function retryListing(item) {
  if (!item.recoveryId) {
    toast('No recovery record for this item - use Retry listing.', 'error');
    return;
  }
  try {
    const res = await post(`/uploads/recovery/${item.recoveryId}/retry`);
    item.status = 'done';
    item.error = null;
    item.video = res.video;
    renderQueue();
    toast('Listed successfully.', 'success');
    renderRecovery();
  } catch (e) {
    item.error = e.message;
    renderQueue();
  }
}

function clearFinished() {
  for (let i = queue.length - 1; i >= 0; i--) {
    if (['done', 'cancelled'].includes(queue[i].status)) queue.splice(i, 1);
  }
  // An empty queue without a generated link closes the batch; if a link was
  // already generated it stays on screen until a new batch begins.
  if (!queue.length && !batch.url) resetBatch();
  renderQueue();
}

/**
 * Owner rule (2026-10-29, revised): NO link is created automatically. Opening
 * a batch only shows the panel with a "Generate link" button - the share is
 * created when the uploader actually asks for it, and files finished before
 * the click join it retroactively (batch.finished).
 */
function maybeStartBatch() {
  if (!shareHost || batch.busy) return;
  if (batch.url || batch.error) resetBatch(); // a finished or failed batch makes way
  if (batch.active) return;
  batch.active = true;
  batch.name = batchName();
  renderShare();
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** Folder name for a batch, e.g. "Upload batch 29 Oct, 06:42:31" - seconds
 *  keep two batches started inside the same minute from clashing. */
function batchName() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `Upload batch ${d.getDate()} ${MONTHS[d.getMonth()]}, ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

/** Create the batch's share link ON DEMAND (the "Generate link" button). */
async function generateShare() {
  if (batch.busy || batch.url) return;
  batch.busy = true;
  batch.error = null;
  batch.active = true;
  if (!batch.name) batch.name = batchName();
  renderShare();

  try {
    // The lifetime is a SITE rule (share_expiry_days, default 60 days), so the
    // browser no longer sends its own expires_in - the server ignores it.
    const res = await post('/shares', { name: batch.name });
    batch.shareId = res.share.id;
    batch.token = res.share.token || null;
    batch.url = `${location.origin}${res.share.url_path}`;
    batch.expiresAt = res.share.expires_at;
    batch.mode = 'items';
    // Everything that finished BEFORE the click joins in the same round trip.
    const backlog = batch.finished.filter((n) => !batch.added.has(n)).slice(0, 500);
    if (backlog.length) {
      await post(`/shares/${batch.shareId}/items`, {
        ...(batch.token ? { token: batch.token } : {}),
        items: backlog.map((n) => ({ type: 'video', id: n })),
      });
      for (const n of backlog) batch.added.add(n);
    }
  } catch (e) {
    batch.error = e && e.message ? e.message : 'Could not create the share link for this batch.';
  }
  batch.busy = false;
  renderShare();
}

/** An empty queue without a generated link ends the batch. */
function resetBatch() {
  batch.name = null;
  batch.active = false;
  batch.shareId = null;
  batch.token = null;
  batch.url = null;
  batch.expiresAt = null;
  batch.mode = null;
  batch.busy = false;
  batch.error = null;
  batch.added = new Set();
  batch.finished = [];
  if (shareHost) shareHost.classList.add('hide');
}

/**
 * Put a finished file into the batch's link. The id is always remembered
 * (so a link generated later still picks it up); once the link exists the
 * file is added in one call. This never creates a second link.
 */
async function includeInBatch(item) {
  const video = item.video;
  if (!video || !video.id) return;
  if (!batch.active && !batch.shareId) return;
  const vid = Number(video.id);
  if (!batch.finished.includes(vid)) batch.finished.push(vid);
  if (!batch.shareId) return; // no link yet - it joins when one is generated
  if (batch.added.has(vid)) return;
  batch.added.add(vid);
  try {
    await post(`/shares/${batch.shareId}/items`, {
      ...(batch.token ? { token: batch.token } : {}),
      items: [{ type: 'video', id: vid }],
    });
  } catch (e) {
    batch.added.delete(vid); // allow one more attempt later
    if (e && e.message) toast(`Could not add a file to the batch link: ${e.message}`, 'error');
  }
}

function renderShare() {
  if (!shareHost) return;
  if (!batch.active && !batch.busy && !batch.url && !batch.error) {
    clear(shareHost);
    shareHost.classList.add('hide');
    return;
  }
  clear(shareHost);
  shareHost.classList.remove('hide');

  if (batch.busy && !batch.url) {
    shareHost.appendChild(state('Creating the share link for this batch...', { spinner: true }));
    return;
  }
  if (!batch.url && !batch.error) {
    // Idle batch: ONE compact row (the page must fit without scrolling).
    shareHost.appendChild(h('div', { class: 'row', style: 'gap:8px;align-items:center;flex-wrap:wrap' },
      h('span', { class: 'muted', style: 'font-size:.85rem' },
        'Share this batch? No link exists yet - uploads continue either way.'),
      h('button', { class: 'btn sm', type: 'button', onclick: () => generateShare() }, 'Generate link')));
    return;
  }
  shareHost.appendChild(h('h2', { style: 'margin:0 0 6px' }, 'Share link for this batch'));

  if (batch.error) {
    shareHost.appendChild(alertBox(batch.error, 'error'));
    shareHost.appendChild(h('button', { class: 'btn secondary sm', type: 'button', onclick: () => generateShare() }, 'Try again'));
    return;
  }
  if (batch.url) {
    const inp = h('input', { readonly: true, value: batch.url, 'aria-label': 'Share link for this batch' });
    shareHost.appendChild(
      h('div', { class: 'copyable' }, inp,
        h('button', { class: 'btn secondary', type: 'button', onclick: async () => {
          const ok = await copyText(batch.url);
          toast(ok ? 'Link copied.' : 'Copy failed - select it and copy manually.', ok ? 'success' : 'error');
        } }, 'Copy'))
    );
    shareHost.appendChild(h('p', {}, 'Files in this queue appear in this link as they finish - including the ones already uploaded.'));
    const done = queue.filter((i) => i.status === 'done').length;
    if (queue.length) {
      // Expiry is the site's window now (owner, 2026-10-30): show the date.
      const until = batch.expiresAt ? new Date(batch.expiresAt).toLocaleDateString() : '';
      shareHost.appendChild(
        h('p', { class: 'muted', style: 'font-size:.82rem' },
          `${done} of ${queue.length} file(s) ready \u00B7 expires ${until} \u00B7 one link per batch, so copy it now.`)
      );
    }
    shareHost.appendChild(
      h('p', { class: 'muted', style: 'font-size:.82rem' },
        'Expiry only controls access through this site: the videos stay on the provider while their direct links work.')
    );
    return;
  }
}

async function renderRecovery() {
  const host = $('#recovery-section');
  if (!host) return;
  let data;
  try {
    data = await get('/uploads/recovery');
  } catch {
    return;
  }
  clear(host);
  const pending = (data.items || []).filter((i) => i.status === 'pending');
  if (!pending.length) {
    // Nothing stuck: the whole card steps aside so the upload page fits the
    // viewport without scrolling (owner rule).
    host.classList.add('hide');
    return;
  }
  host.classList.remove('hide');
  host.appendChild(h('h2', {}, 'Upload recovery'));
  host.appendChild(
    alertBox('These files reached the video provider but are not listed yet. Retrying only writes the catalogue entry.', 'warn')
  );
  for (const item of pending) {
    host.appendChild(
      h(
        'div',
        { class: 'upload-item' },
        h('div', { class: 'row between' },
          h('div', { class: 'name grow' }, item.filename || 'unknown file'),
          h('button', {
            class: 'btn sm', type: 'button',
            onclick: async () => {
              try {
                await post(`/uploads/recovery/${item.id}/retry`);
                toast('Listed.', 'success');
                renderRecovery();
              } catch (e) {
                toast(e.message, 'error');
              }
            },
          }, 'Retry listing')
        ),
        h('div', { class: 'muted', style: 'font-size:.82rem' }, `${item.attempts} attempt(s) · last error: ${item.last_error || 'none'}`)
      )
    );
  }
}