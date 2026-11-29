// page-public.js - Home, Browse, Album, Video, Profile, Share, Notices,
// Login and Register.

import { ready, currentUser, siteConfig, requireLogin, updateNoticeBadge, markNoticesSeen, showRules, clearBootCache } from './app.js';
import { get, post, del, patch, qs, ApiError } from './api.js';
import { h, $, clear, fmtBytes, fmtDate, fmtAgo, toast, modal, confirmModal, state, alertBox, pager, copyText, visibilitySelect, visibilityHelp, visibilityValue, searchableSelect } from './ui.js';
import { allServers, serverInfo } from './provider.js';

const page = document.body.dataset.page;

ready().then(() => {
  const map = {
    home: initHome,
    browse: initBrowse,
    album: initAlbum,
    video: initVideo,
    profile: initProfile,
    share: initShare,
    notices: initNotices,
    login: initLogin,
    register: initRegister,
  };
  const fn = map[page];
  if (fn) fn().catch((err) => showPageError(err));
});

function showPageError(err) {
  const host = $('#view');
  if (!host) return;
  clear(host).appendChild(state(err instanceof ApiError ? err.message : 'Something went wrong.', { big: '!' }));
}

function spinner() {
  return state('Loading...', { spinner: true });
}

/** Rank visibility label used in the file rows (0 = everybody). */
function rankLabel(level) {
  const n = Number(level) || 0;
  const names = {
    1: 'visible to Newbie and above',
    2: 'visible to Member and above',
    3: 'visible to Master and above',
    4: 'visible to the Super Master only',
  };
  return names[n] || 'visible to everybody';
}

/**
 * Count a watch or a download. Fire and forget: the number only feeds the
 * "most watched" sort, so a lost request never matters.
 */
function track(videoId, kind) {
  if (!videoId) return;
  post(`/videos/${videoId}/track`, { kind }).catch(() => {});
}

// Folder / username shown anywhere = a link to that folder or profile
// (owner, 2026-10-30). Both stay plain text when the target is unknown.
export function folderLink(albumId, name, link) {
  if (!name) return null;
  // Hashed URLs (owner, 2026-10-30): a folder link needs its opaque token;
  // without one it stays plain text - a row number opens nothing any more.
  return albumId && link
    ? h('a', { href: `/album.html?id=${link}` }, name)
    : h('span', {}, name);
}

export function userLink(username) {
  if (!username) return null;
  return h('a', { href: `/profile.html?u=${encodeURIComponent(username)}` }, username);
}

/**
 * A REAL thumbnail: the provider's generic `processing.png` poster does not
 * count (verified 2026-10-30 - GET /info/{id} returns the actual frame).
 * Squares are only used when every video in a list passes this check.
 */
export function hasThumb(v) {
  return Boolean(v && v.thumbnail_url) &&
    !/processing\.(png|jpe?g|webp)([?#]|$)/i.test(v.thumbnail_url);
}

/** Join parts with ' \u00B7 ' separators, skipping empty ones. */
function metaLine(parts) {
  const out = [];
  for (const p of parts) {
    if (p === null || p === undefined || p === '' || p === false) continue;
    if (out.length) out.push(' \u00B7 ');
    out.push(p);
  }
  return out;
}

// ---------------------------------------------------------------------------
// POPUP PLAYER - the working answer to the embedding problem (V2_DESIGN.md
// "Embedding diagnosis"). The provider's player cannot live in a cross-site
// iframe: its one-time playback ticket is bound to a first-party session
// cookie and browsers block third-party cookies inside iframes, so every
// embed answers "Forbidden: Playback ticket already used or invalid session".
// A POPUP is a top-level window - first-party session works, their player
// plays, and their ad layer can only redirect the popup, never our page.

/** Lightbox state for the popup: the dimmed "outside" area plus the timer
 *  that notices the popup closing on its own. Local only - no network. */
let lightbox = null;

/** The rest of the page dims while the popup plays, and clicking anywhere
 *  OUTSIDE the popup (or pressing Esc) CLOSES it - never minimises it
 *  (owner, 2026-10-31: "clicking anywhere outside the popup closes it not
 *  minimize it"). */
function armLightbox(win) {
  if (lightbox) {
    clearInterval(lightbox.timer);
    document.removeEventListener('keydown', lightbox.onKey);
    document.removeEventListener('visibilitychange', lightbox.onVis);
  }
  let el = document.getElementById('player-backdrop');
  if (!el) {
    el = document.createElement('div');
    el.id = 'player-backdrop';
    document.body.appendChild(el);
  }
  const closeAll = () => {
    try { win.close(); } catch (_) { /* already gone */ }
    if (el.parentNode) el.remove();
    clearInterval(timer);
    document.removeEventListener('keydown', onKey);
    document.removeEventListener('visibilitychange', onVis);
    lightbox = null;
  };
  const onKey = (e) => { if (e.key === 'Escape') closeAll(); };
  // Owner rule (2026-10-31): switching browser tabs must never leave the
  // player sitting around minimised/backgrounded - close it instead.
  const onVis = () => { if (document.hidden) closeAll(); };
  el.onclick = closeAll;
  document.addEventListener('keydown', onKey);
  document.addEventListener('visibilitychange', onVis);
  // The popup can also be closed from its own title bar - follow it so our
  // page is never left dimmed and blocked.
  const timer = setInterval(() => { if (win.closed) closeAll(); }, 800);
  lightbox = { timer, onKey, onVis };
}

/** Open a provider URL in one fixed, centered popup window with as little
 *  browser chrome as a browser allows (no tab strip, toolbars hidden - a
 *  website cannot fully remove a window's address bar, that is a browser
 *  security rule, so this is the closest legal approximation). Returns the
 *  window, or null when the URL is not an external page here / the browser
 *  blocked the popup - callers then let their normal link open a new tab. */
export function openPopup(url) {
  if (!url || !/^https?:\/\//i.test(url)) return null;
  const aw = (typeof screen !== 'undefined' && screen.availWidth) || 1280;
  const ah = (typeof screen !== 'undefined' && screen.availHeight) || 800;
  const w = Math.max(360, Math.min(1100, aw - 100));
  const hgt = Math.max(280, Math.min(680, ah - 120));
  const left = Math.max(0, Math.round((aw - w) / 2));
  const top = Math.max(0, Math.round((ah - hgt) / 2));
  // One fixed window name = one popup reused by every Play, never a stack.
  const win = window.open(
    url,
    'albumpopup',
    `popup=yes,toolbar=no,location=no,menubar=no,status=no,` +
    `width=${w},height=${hgt},left=${left},top=${top},resizable=yes,scrollbars=no`
  );
  if (!win) return null;
  // Their ad tech must never reach our page through window.opener.
  try { win.opener = null; } catch (_) { /* cross-origin: fine */ }
  armLightbox(win);
  return win;
}

/** The provider's player page for a video (preferred), else its watch page. */
export function playerUrl(v) {
  return (v && (v.embed_url || v.watch_url || v.download_url)) || null;
}

/** Anchor attributes that play `url` (or the video's player) in the popup,
 *  while keeping a real href for middle-click and blocked popups. `extra` is
 *  an optional onClick that runs first (e.g. the download counter). */
export function providerAttrs(v, url = null, extra = null) {
  const target = url || playerUrl(v);
  return {
    href: target || `/video.html?id=${v && v.link_id}`,
    target: '_blank',
    rel: 'noopener noreferrer',
    onclick: (e) => {
      if (extra) extra();
      if (openPopup(target)) e.preventDefault();
    },
  };
}

/** Save videos through the Album Library extension.
 *
 *  The site never touches video bytes: it hands the provider links to the
 *  extension's queue over the window bridge content.js listens on, and the
 *  EXTENSION saves them with a proper file name. This exists because the old
 *  "Watch/Download" control opened the provider page, whose own player saves a
 *  nameless blob (the owner's "random filename with no extension" files).
 *  Resolves { ok, count }: ok=false means no extension is active here. */
export async function downloadViaExtension(items) {
  const list = (items || [])
    .filter((it) => it && typeof it.url === 'string' && /anonmp4\.(art|to)\//.test(it.url))
    .map((it) => ({ url: it.url, title: String(it.title || '').slice(0, 160) }))
    .slice(0, 100);
  if (!list.length) {
    toast('This video has no player link yet - nothing to download.', 'error');
    return { ok: false, count: 0 };
  }
  const ack = new Promise((resolve) => {
    const onMsg = (e) => {
      if (e.source === window && e.data && e.data.alpAck === 'download-batch') {
        window.removeEventListener('message', onMsg);
        resolve(true);
      }
    };
    window.addEventListener('message', onMsg);
    // Generous window: a cold service worker can take >1s to wake.
    setTimeout(() => { window.removeEventListener('message', onMsg); resolve(false); }, 3000);
  });
  window.postMessage({ alpDownload: list }, '*');
  const ok = await ack;
  if (!ok) {
    toast('Saving needs the Album Library extension - it is not active in this browser. Use "Watch" to open the provider page instead.', 'warn', 8000);
  }
  return { ok, count: list.length };
}

export function videoCard(v) {
  const thumb = h('div', { class: 'thumb' });
  if (hasThumb(v)) {
    const img = h('img', { loading: 'lazy', alt: '', src: v.thumbnail_url });
    img.addEventListener('error', () => {
      clear(thumb).appendChild(h('div', { class: 'ph' }, '\u25B6'));
    });
    thumb.appendChild(img);
  } else {
    thumb.appendChild(h('div', { class: 'ph' }, '\u25B6'));
  }
  // Clicking a video opens that video's OWN page (owner, 2026-11-27), where it
  // plays embedded and the viewer can pick which server holds it.
  const openAttrs = { href: `/video.html?id=${v.link_id}` };
  const meta = metaLine([
    fmtBytes(v.file_size),
    v.upload_date ? fmtDate(v.upload_date) : null,
    v.album_name || null,
  ]);
  return h(
    'div',
    { class: 'video-card' },
    h('a', openAttrs, thumb),
    h(
      'div',
      { class: 'body' },
      h('a', openAttrs, h('div', { class: 'title' }, v.title)),
      h('div', { class: 'meta' }, ...meta),
      v.pending_approval ? h('span', { class: 'pill warn' }, 'awaiting approval') : null,
      v.is_hidden ? h('span', { class: 'pill danger' }, 'hidden') : null
    )
  );
}

export function albumCard(a) {
  // The word "personal" means nothing to a visitor: only the system folders
  // carry a type badge.
  const badge = a.type && a.type !== 'personal' ? a.type : null;
  return h(
    'a',
    { class: 'album-card', href: `/album.html?id=${a.link_id}` },
    h(
      'div',
      { class: 'row between' },
      h('div', { class: 'name' }, a.name),
      badge ? h('span', { class: 'type' }, badge) : null
    ),
    h('div', { class: 'muted', style: 'font-size:.85rem;margin-top:6px' }, `${a.video_count || 0} videos`),
    a.owner_username
      ? h('div', { class: 'muted', style: 'font-size:.8rem' }, 'by ', userLink(a.owner_username))
      : null,
    a.description ? h('div', { class: 'muted', style: 'font-size:.8rem;margin-top:4px' }, a.description) : null
  );
}

const ROLE_LABEL = ['', 'Newbie', 'Member', 'Master'];

export function userChip(u) {
  const me = currentUser();
  const staff = Boolean(me && me.role_level >= 3);
  const seen = u.online
    ? ''
    : u.last_seen_at ? ` \u00B7 last seen ${fmtAgo(u.last_seen_at)}` : '';

  // Promote / demote: staff only, and never to or above your own level.
  // The server re-checks every one of these rules on each click.
  const level = Number(u.role_level);
  const up = Number.isFinite(level) ? Math.min(level + 1, 3) : null;
  const down = Number.isFinite(level) ? Math.max(level - 1, 1) : null;
  const canPromote = staff && up !== null && up > level && up < me.role_level;
  const canDemote = staff && down !== null && down < level && down < me.role_level;
  async function setRole(roleLevel) {
    try {
      const res = await post(`/admin/users/${u.id}/role`, { role_level: roleLevel });
      toast(`${u.username} is now ${ROLE_LABEL[roleLevel] || 'a member'}. ${res.revoked_sessions} session(s) signed out.`, 'success');
    } catch (e) {
      toast(e.message, 'error');
    }
  }

  const actionItems = [
    u.default_album_id
      ? h('a', { class: 'btn secondary sm', href: `/album.html?id=${u.default_album_link}` }, 'View their folder')
      : null,
    canPromote
      ? h('button', { class: 'btn sm', type: 'button', onclick: () => setRole(up) }, `Promote to ${ROLE_LABEL[up]}`)
      : null,
    canDemote
      ? h('button', { class: 'btn ghost sm', type: 'button', onclick: () => setRole(down) }, `Demote to ${ROLE_LABEL[down]}`)
      : null,
  ].filter(Boolean);
  const actions = actionItems.length
    ? h('div', { class: 'row', style: 'gap:6px;margin-top:10px' }, ...actionItems)
    : null;

  return h(
    'div',
    { class: 'album-card' },
    h('div', { class: 'row between' },
      h('a', { class: 'name', style: 'color:inherit', href: `/profile.html?u=${encodeURIComponent(u.username)}` }, u.username,
        u.online ? h('span', { class: 'pill ok', style: 'margin-left:6px' }, 'online now') : null),
      h('span', { class: 'type' }, u.role_name || '')),
    h('div', { class: 'muted', style: 'font-size:.85rem;margin-top:6px' },
      `${u.video_count || 0} videos \u00B7 ${u.album_count || 0} albums${seen}`),
    actions
  );
}

// ---------------------------------------------------------------------------
// Report form (shared by album + video pages)
// ---------------------------------------------------------------------------
export function openReport(targetType, targetId, label) {
  const reasons = ['Expired or unavailable', 'Repetitive or duplicate', 'Wrong album', 'Other'];
  const select = h('select', {}, ...reasons.map((r) => h('option', { value: r }, r)));
  const note = h('textarea', { placeholder: 'Optional short note (max 300 characters)' });
  const err = h('div');
  const m = modal({
    title: `Report ${label || targetType}`,
    body: h('div', {}, h('label', {}, 'Reason'), select, h('label', {}, 'Note (optional)'), note, err),
    actions: [
      {
        label: 'Send report',
        class: 'danger',
        closeOnClick: false,
        onClick: async () => {
          clear(err);
          try {
            await post('/reports', { target_type: targetType, target_id: targetId, reason: select.value, note: note.value });
            m.close();
            toast('Report sent. A moderator will review it.', 'success');
          } catch (e) {
            err.appendChild(alertBox(e.message, 'error'));
          }
        },
      },
    ],
  });
}

// ---------------------------------------------------------------------------
// SHARE BUILDER - shared by the album and video pages (and the share list).
// The chosen files are listed as long rows, the folder gets a name, and the
// files may either start a NEW link or be dropped into a folder that already
// exists: that is how videos from SEVERAL albums end up behind one link.
// ---------------------------------------------------------------------------
export function openShareBuilder(videos) {
  const list = (videos || []).filter((v) => v && v.id != null);
  if (!list.length) {
    toast('Select some files first.', 'error');
    return;
  }

  const nameInput = h('input', { placeholder: 'e.g. Friday night picks', maxlength: 60 });
  const target = h('select', {}, h('option', { value: 'new' }, 'Start a new share folder'));
  const err = h('div');

  // one long row per file, so it is obvious exactly what is being shared
  const rows = h(
    'div',
    { class: 'share-rows' },
    ...list.map((v) =>
      h(
        'div',
        { class: 'share-row' },
        h('div', { class: 'grow' },
          h('div', { class: 'file-title' }, v.title || v.filename || `Video ${v.id}`),
          h('div', { class: 'file-meta muted' },
            ...metaLine([v.filename || v.title, folderLink(v.album_id, v.album_name, v.album_link_id)])))
      )
    )
  );

  // the folders this account already has - adding keeps their link working
  get('/shares')
    .then((res) => {
      for (const s of (res.shares || []).filter((x) => x.active)) {
        target.appendChild(
          h('option', { value: String(s.id) }, `Add into "${s.name || 'share link'}"`)
        );
      }
    })
    .catch(() => {});

  const items = list.map((v) => ({ type: 'video', id: Number(v.id) }));
  const m = modal({
    title: `Share ${list.length} file(s)`,
    body: h(
      'div',
      {},
      rows,
      h('label', {}, 'Folder name (optional)'),
      nameInput,
      h('div', { class: 'row' },
        h('label', { style: 'margin:0' }, 'Add into'), target),
      h('p', { class: 'muted', style: 'font-size:.85rem' },
        'One link opens all the files below, whatever album each one lives in. Every link works for 7 days.'),
      err
    ),
    actions: [
      {
        label: 'Create new link',
        class: 'primary',
        closeOnClick: false,
        onClick: async () => {
          clear(err);
          try {
            const res = await post('/shares', {
              name: nameInput.value.trim(),
              items,
            });
            m.close();
            showShareLink(res.share);
          } catch (e) {
            err.appendChild(alertBox(e.message, 'error'));
          }
        },
      },
      {
        label: 'Add to that folder',
        closeOnClick: false,
        onClick: async () => {
          clear(err);
          if (target.value === 'new') {
            err.appendChild(alertBox('Pick an existing folder, or use "Create new link".', 'warn'));
            return;
          }
          try {
            const res = await post(`/shares/${target.value}/items`, { items });
            m.close();
            toast(`Added ${res.added} file(s). The link for that folder still works.`, 'success');
          } catch (e) {
            err.appendChild(alertBox(e.message, 'error'));
          }
        },
      },
    ],
  });
}

/** The one-and-only display of a freshly created share link. */
export function showShareLink(share) {
  const url = `${location.origin}${share.url_path}`;
  const inp = h('input', { readonly: true, value: url });
  const m = modal({
    title: share.name ? `Share folder "${share.name}"` : 'Share link created',
    body: h(
      'div',
      {},
      h('p', { class: 'muted' },
        `Works until ${fmtDate(share.expires_at)}. This link is shown once - copy it now; you can add more files to the same folder later.`),
      h('div', { class: 'copyable' }, inp)
    ),
    actions: [
      {
        label: 'Copy link',
        class: 'primary',
        closeOnClick: false,
        onClick: async () => {
          const ok = await copyText(url);
          toast(ok ? 'Link copied.' : 'Could not copy - select the link manually.', ok ? 'success' : 'error');
          if (ok) m.close();
        },
      },
    ],
  });
}

/** Owner request (2026-10-30): "All albums" is a PAGE, not a dialog - every
 *  folder that belongs in the Public albums list, as square cards, with its
 *  OWN search bar and page-wise paging. Reached from Home and Browse through
 *  browse.html?albums=1; while you are here the header search searches
 *  albums too, so the query never leaks into video results. */
async function renderAllAlbumsPage(view) {
  const st = { q: qs('q') || '', page: 1 };
  const input = h('input', { type: 'search', autocomplete: 'off', value: st.q, placeholder: 'Search albums by name...' });
  const count = h('p', { class: 'muted', style: 'margin:8px 0 0;font-size:.85rem' });
  const grid = h('div', { class: 'grid wide mt' });
  const pagerHost = h('div');

  async function load() {
    clear(grid).appendChild(spinner());
    try {
      const params = new URLSearchParams({ scope: 'open', top: '1', page: String(st.page), size: '48' });
      if (st.q) params.set('q', st.q);
      const res = await get(`/albums?${params}`);
      // Belt and braces: batch folders are never public, but never render one.
      const list = (res.albums || []).filter((a) => a && !a.is_batch);
      clear(grid);
      if (!list.length) {
        grid.appendChild(state(st.q ? `No album matches "${st.q}".` : 'No public albums yet.', { big: '\uD83D\uDCDA' }));
      } else {
        list.forEach((a) => grid.appendChild(albumCard(a)));
      }
      clear(count).appendChild(h('span', {},
        `${res.total != null ? res.total : list.length} folder(s)${st.q ? ` matching "${st.q}"` : ''}`));
      clear(pagerHost).appendChild(pager({
        page: res.page || st.page,
        total: res.total != null ? res.total : list.length,
        pageSize: res.page_size || 48,
        onPage: (p) => { st.page = p; load().then(() => window.scrollTo({ top: 0, behavior: 'smooth' })); },
      }));
    } catch (e) {
      clear(grid).appendChild(state(e.message, { big: '!' }));
      clear(count);
      clear(pagerHost);
    }
  }

  clear(view).appendChild(
    h(
      'section',
      { class: 'card', style: 'padding:12px' },
      h(
        'div',
        { class: 'row between', style: 'align-items:center;gap:8px' },
        h('h1', { style: 'margin:0;font-size:1.1rem' }, 'All albums'),
        h('a', { class: 'btn ghost sm', href: '/browse.html' }, 'Back to Browse')
      ),
      // The page's own search bar (owner rule). It updates the URL too, so the
      // header box always shows the real query - no stale text anywhere.
      h(
        'form',
        {
          onsubmit: (e) => {
            e.preventDefault();
            st.q = input.value.trim();
            st.page = 1;
            history.replaceState(null, '', st.q
              ? `/browse.html?albums=1&q=${encodeURIComponent(st.q)}`
              : '/browse.html?albums=1');
            load();
          },
        },
        h('div', { class: 'row', style: 'gap:6px' }, input, h('button', { class: 'btn sm', type: 'submit' }, 'Search'))
      ),
      count
    )
  );
  view.appendChild(grid);
  view.appendChild(pagerHost);
  await load();
}

// ---------------------------------------------------------------------------
// HOME
// ---------------------------------------------------------------------------
async function initHome() {
  const view = $('#view');
  clear(view).appendChild(spinner());
  const [videos, albums] = await Promise.all([
    get('/videos?size=12&page=1'),
    get('/albums?scope=open&size=8'),
  ]);
  clear(view);

  // Owner rule (2026-10-30): the header holds the ONE search box - this hero
  // keeps only the title, the ℹ tip and the entry buttons, so the home page
  // never shows two search menus.
  view.appendChild(
    h(
      'section',
      { class: 'card', style: 'padding:12px' },
      h('h1', { style: 'font-size:1.2rem;margin:0' }, siteConfig().site_name || 'Album Library',
        h('span', { class: 'info-tip', tabindex: '0', 'aria-label': 'About this site',
          title: 'A shared video library: browse and watch freely, register to build your own albums, and upload straight to our video provider.' }, ' ℹ')),
      h(
        'div',
        { class: 'row mt', style: 'gap:6px;flex-wrap:wrap' },
        h('a', { class: 'btn sm', href: '/upload.html' }, 'Upload a video'),
        // Guest upload and "Create account" only make sense to a visitor:
        // a signed-in account gets its own entry points instead.
        currentUser() && currentUser().default_album_id
          ? h('a', { class: 'btn secondary sm', href: `/album.html?id=${currentUser().default_album_link}` }, 'My folder')
          : siteConfig().guest_uploads_enabled === false
            ? null
            : h('a', { class: 'btn secondary sm', href: '/guest.html' }, 'Guest upload'),
        currentUser() ? null : h('a', { class: 'btn ghost sm', href: '/register.html' }, 'Create account')
      )
    )
  );

  const latest = h('section', { class: 'card' }, h('h2', {}, 'Latest videos'));
  if (!videos.videos.length) {
    latest.appendChild(state('No public videos yet. Be the first to upload one.', { big: '\u25B6' }));
  } else {
    latest.appendChild(h('div', { class: 'grid' }, ...videos.videos.map(videoCard)));
    latest.appendChild(h('div', { class: 'mt' }, h('a', { class: 'btn secondary sm', href: '/browse.html' }, 'Browse everything')));
  }
  view.appendChild(latest);

  const albumsSection = h('section', { class: 'card' });
  albumsSection.appendChild(
    h('div', { class: 'row', style: 'justify-content:space-between;align-items:center;gap:8px' },
      h('h2', { style: 'margin:0' }, 'Public albums'),
      h('a', { class: 'btn secondary sm', href: '/browse.html?albums=1' }, 'All albums'))
  );
  // Owner rule: only MAIN folders are cards here - a folder that lives inside
  // another folder and the temporary batch folders stay out of this list.
  const publicAlbums = (albums.albums || []).filter((a) => a && !a.parent_id && !a.is_batch);
  if (!publicAlbums.length) {
    albumsSection.appendChild(state('No public albums yet.', { big: '\uD83D\uDCDA' }));
  } else {
    albumsSection.appendChild(h('div', { class: 'grid wide' }, ...publicAlbums.map(albumCard)));
  }
  view.appendChild(albumsSection);
}

// ---------------------------------------------------------------------------
// BROWSE / SEARCH
// ---------------------------------------------------------------------------
async function initBrowse() {
  const view = $('#view');
  // "All albums" has its own page with its own search bar (owner rule):
  // browse.html?albums=1 never mixes with the video-results state below.
  if (qs('albums') === '1') return renderAllAlbumsPage(view);
  const state_ = {
    q: qs('q') || '',
    type: 'all',
    sort: 'newest',
    where: '', // file filter: in a folder / unorganised
    nested: '', // folder filter: top level / inside a folder
    page: 1,
  };

  // Owner rule (2026-10-30): NO search box on this page - the header box is
  // the one search for the site. The active query shows as a small chip.
  const queryChip = state_.q
    ? h('div', { class: 'row', style: 'gap:6px;align-items:center' },
        h('span', { class: 'pill' }, `Search: ${state_.q}`),
        h('a', { class: 'btn ghost sm', href: '/browse.html' }, 'Clear search'))
    : null;
  const typeTabs = h(
    'div',
    { class: 'tabs' },
    ...[
      ['all', 'All results'],
      ['albums', 'Folders'],
      ['videos', 'Files'],
      ['users', 'People'],
    ].map(([value, label]) =>
      h('button', { type: 'button', class: value === state_.type ? 'active' : '', onclick: () => { state_.type = value; state_.page = 1; render(); } }, label)
    )
  );
  // Filters: files by where they sit, folders by how deeply they are nested.
  const whereSel = h(
    'select',
    { onchange: (e) => { state_.where = e.target.value; state_.page = 1; render(); } },
    h('option', { value: '' }, 'Files anywhere'),
    h('option', { value: 'foldered' }, 'Files in a folder'),
    h('option', { value: 'unorganised' }, 'Unorganised files')
  );
  const nestedSel = h(
    'select',
    { onchange: (e) => { state_.nested = e.target.value; state_.page = 1; render(); } },
    h('option', { value: '' }, 'Folders anywhere'),
    h('option', { value: 'top' }, 'Top-level folders'),
    h('option', { value: 'nested' }, 'Folders inside a folder')
  );
  // Owner rule (2026-10-29): the search block must stay SMALL - the two
  // filter selects are self-describing ("Files anywhere", "Folders inside a
  // folder"), so the labels are gone and everything sits on ONE row.
  const filtersRow = h('div', { class: 'row', style: 'gap:6px' }, whereSel, nestedSel);
  const sortSel = h(
    'select',
    { onchange: (e) => { state_.sort = e.target.value; state_.page = 1; render(); } },
    h('option', { value: 'newest' }, 'Newest'),
    h('option', { value: 'oldest' }, 'Oldest'),
    h('option', { value: 'popular' }, 'Most watched'),
    h('option', { value: 'filename' }, 'Filename'),
    h('option', { value: 'relevance' }, 'Relevance')
  );
  sortSel.value = state_.sort;

  // Folder creation from Browse: a signed-in power (Newbie and above). The
  // button is pure UX - the server re-checks the rank, `albums_revoked` and
  // the per-account folder limit on every create.
  const canCreate = Boolean(currentUser() && Number(currentUser().role_level) >= 1);
  const createBtn = canCreate
    ? h('button', { class: 'btn secondary sm', type: 'button', onclick: () => createAlbum() }, '+ New album')
    : null;
  // The owner wants "All albums" available from Browse as well as Home -
  // it opens the dedicated page now, not a dialog.
  const allAlbumsBtn = h('a', { class: 'btn ghost sm', href: '/browse.html?albums=1' }, 'All albums');

  async function createAlbum() {
    const who = currentUser();
    const roleLevel = who ? Number(who.role_level) || 0 : 0;
    const name = h('input', { placeholder: 'Album name (1-60 characters)', required: true, maxlength: 60 });
    const desc = h('textarea', { placeholder: 'Description (optional)' });
    const vis = visibilitySelect({ roleLevel, current: 'public' });
    const err = h('div');
    const m = modal({
      title: 'New album',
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
            const visValue = visibilityValue(vis);
            if (visValue !== undefined) payload.visibility = visValue;
            const res = await post('/albums', payload);
            m.close();
            toast(`Folder "${res.album.name}" created.`, 'success');
            state_.q = '';
            state_.page = 1;
            history.replaceState(null, '', '/browse.html');
            await render();
          } catch (e) {
            err.appendChild(alertBox(e.message, 'error'));
          }
        },
      }],
    });
    name.focus();
  }

  clear(view).appendChild(
    h(
      'section',
      { class: 'card', style: 'padding:12px' },
      // One compact row: tabs, sort, the two self-describing filters, then
      // the two actions. Wraps instead of stacking, no big margins.
      h('div', { class: 'row', style: 'gap:6px;flex-wrap:wrap' },
        typeTabs, sortSel, filtersRow, createBtn, allAlbumsBtn, queryChip)
    )
  );
  const results = h('div', { id: 'results' });
  view.appendChild(results);

  // The owner's rule (2026-10-29): an upload batch gets its own temporary
  // folder, which never appears in the public folder lists - it lives in this
  // section instead.
  const batchBox = h('section', { class: 'card hide' });
  view.appendChild(batchBox);
  if (currentUser()) {
    get('/albums?scope=mine&size=60')
      .then((res) => {
        const list = (res.albums || []).filter((a) => a && a.is_batch);
        if (!list.length) return;
        clear(batchBox);
        batchBox.appendChild(h('h2', {}, 'Temporary batch folders'));
        batchBox.appendChild(h('p', { class: 'muted' },
          'Made automatically for one upload batch, private to you - they never show up in the public folder lists.'));
        batchBox.appendChild(h('div', { class: 'grid wide' }, ...list.map(albumCard)));
        batchBox.classList.remove('hide');
      })
      .catch(() => {});
  }

  // Wrapper: the search box, the pager and the initial paint all call render(),
  // but only the initial paint sits inside initBrowse's catch - a failed
  // re-render used to leave the spinner spinning forever. Every call now
  // lands in the same error state.
  async function render() {
    clear(results).appendChild(spinner());
    try { await renderBody(); }
    catch (e) { clear(results).appendChild(state(e.message, { big: '!' })); }
  }

  async function renderBody() {
    clear(results).appendChild(spinner());
    // The two "nothing to search yet" views are answered from ONE request -
    // no empty /search call is spent on them (free-tier quota, AGENTS §6).
    if (!state_.q && state_.type === 'users') {
      // The member directory: everybody, whoever is online right now first.
      const people = await get(`/search?type=users&sort=online&page=${state_.page}&size=24`);
      clear(results);
      results.appendChild(
        h('p', { class: 'muted' }, `${people.user_total || 0} member(s) \u00B7 whoever is online or was here most recently comes first.`)
      );
      if (!(people.users || []).length) {
        results.appendChild(state('No members to show yet.', { big: '\uD83D\uDC65' }));
        return;
      }
      results.appendChild(h('div', { class: 'grid wide' }, ...people.users.map(userChip)));
      results.appendChild(
        pager({
          page: people.page,
          total: people.user_total || 0,
          pageSize: people.page_size,
          onPage: (p) => { state_.page = p; render(); window.scrollTo({ top: 0, behavior: 'smooth' }); },
        })
      );
      return;
    }
    if (!state_.q && state_.type !== 'users') {
      // clear FIRST: the spinner shown at the top of renderBody must never
      // survive into the idle view (this was the endless loading circle on
      // Browse - this branch appended without clearing).
      clear(results);
      results.appendChild(state('Use the search box above to find videos, folders or people - or just browse the albums below.', { big: '\uD83D\uDD0D' }));
      const albums = await get('/albums?scope=open&size=60');
      // Same rule as the home page: main folders only - no folders nested
      // inside other folders, no temporary batch folders.
      const tops = (albums.albums || []).filter((a) => a && !a.parent_id && !a.is_batch);
      results.appendChild(h('div', { class: 'grid wide' }, ...tops.map(albumCard)));
      return;
    }

    const params = new URLSearchParams({
      q: state_.q,
      type: state_.type,
      sort: state_.sort,
      page: String(state_.page),
      size: '24',
    });
    if (state_.where) params.set('where', state_.where);
    if (state_.nested) params.set('nested', state_.nested);
    const data = await get(`/search?${params.toString()}`);
    clear(results);
    results.appendChild(
      h('p', { class: 'muted' }, `${data.total || 0} results for "${state_.q}"`)
    );

    if (data.albums && data.albums.length) results.appendChild(h('div', { class: 'grid wide mb' }, ...data.albums.map(albumCard)));
    if (data.videos && data.videos.length) results.appendChild(h('div', { class: 'grid mb' }, ...data.videos.map(videoCard)));
    if (data.users && data.users.length) results.appendChild(h('div', { class: 'grid wide' }, ...data.users.map(userChip)));

    if (!(data.videos || []).length && !(data.albums || []).length && !(data.users || []).length) {
      results.appendChild(state('Nothing matched that search.', { big: '\uD83D\uDCED' }));
    }
    results.appendChild(
      pager({
        page: state_.page,
        total: data.total || 0,
        pageSize: 24,
        onPage: (p) => {
          state_.page = p;
          render();
          window.scrollTo({ top: 0, behavior: 'smooth' });
        },
      })
    );
  }
  await render();
}

// ---------------------------------------------------------------------------
// ALBUM
// ---------------------------------------------------------------------------
async function initAlbum() {
  const view = $('#view');
  const id = qs('id'); // hashed link token (old numeric links 404 server-side)
  clear(view).appendChild(spinner());
  const data = await get(`/albums/${id}`);
  const album = data.album;
  const perms = data.permissions || {};
  const listState = { q: '', sort: 'date', dir: 'desc', page: 1, selected: new Set() };

  clear(view);
  const head = h(
    'section',
    { class: 'card' },
    // title on the left, one wrapping group of actions on the right
    h(
      'div',
      { class: 'row between' },
      h('div', { class: 'grow' }, h('h1', {}, album.name), h('p', { class: 'muted' }, album.description || 'No description.')),
      h(
        'div',
        { class: 'row', style: 'gap:8px;justify-content:flex-end' },
        album.type && album.type !== 'personal' ? h('span', { class: 'type pill' }, album.type) : null,
        album.locked ? h('span', { class: 'pill danger' }, 'locked') : null,
        // "Share album" = copy the link of the album open in this browser
        // (owner rule: no server share needed, just the URL).
        h('button', { class: 'btn ghost sm', type: 'button', onclick: async () => {
          const ok = await copyText(location.href);
          toast(ok ? 'Album link copied - paste it anywhere.' : 'Copy failed - select the address bar and copy.', ok ? 'success' : 'error');
        } }, 'Share album'),
        perms.can_rename ? h('button', { class: 'btn ghost sm', type: 'button', onclick: () => renameAlbum(album.id, album.link_id) }, 'Rename') : null,
        perms.can_lock ? h('button', {
          class: album.locked ? 'btn secondary sm' : 'btn ghost sm',
          type: 'button',
          onclick: () => toggleLock(),
        }, album.locked ? 'Unlock folder' : 'Lock folder') : null
      )
    ),
    h('p', { class: 'muted' },
      `${album.video_count || 0} videos · visibility: ${album.visibility}${album.owner_username ? ` · owner: ${album.owner_username}` : ' · no owner'}` +
        `${album.parent_id ? ` \u00B7 inside "${album.parent_name}"` : ''}`),
    album.locked
      ? alertBox('This folder is locked: nobody can add files to it without an approval, and it has no owner while the lock is on.', 'warn')
      : null,
    data.library_locked ? alertBox('Shared library organization is temporarily locked by administration.', 'warn') : null,
    h('div', { class: 'row' },
      // "Upload here" - only for someone who may actually place a file in it
      // (the server decides exactly the same thing on the upload itself).
      perms.can_place_directly
        ? h('a', { class: 'btn', href: `/upload.html?album=${album.link_id}` }, 'Upload here')
        : null,
      perms.can_organize || perms.can_edit
        ? h('button', { class: 'btn secondary sm', type: 'button', onclick: () => moveThisAlbum() }, 'Move this folder')
        : null,
      perms.can_edit ? h('button', { class: 'btn secondary sm', type: 'button', onclick: () => editAlbum(album.id) }, 'Edit album') : null,
      perms.can_delete ? h('button', { class: 'btn danger sm', type: 'button', onclick: () => deleteAlbum(album.id, album.name) }, 'Delete album') : null,
      h('button', { class: 'btn ghost sm', type: 'button', onclick: () => openReport('album', album.id, 'album') }, 'Report')
    )
  );
  view.appendChild(head);

  const tools = h(
    'section',
    { class: 'card' },
    h(
      'form',
      { onsubmit: (e) => { e.preventDefault(); listState.q = tools.querySelector('input').value.trim(); listState.page = 1; listState.cursor = null; renderList(); } },
      h('div', { class: 'row' }, h('input', { type: 'search', placeholder: 'Search inside this album...' }), h('button', { class: 'btn secondary', type: 'submit' }, 'Search'))
    ),
    h(
      'div',
      { class: 'row mt' },
      (() => {
        const sel = h(
          'select',
          { onchange: (e) => { const [s, d] = e.target.value.split(':'); listState.sort = s; listState.dir = d; listState.cursor = null; renderList(); } },
          h('option', { value: 'date:desc' }, 'Newest first'),
          h('option', { value: 'date:asc' }, 'Oldest first'),
          h('option', { value: 'title:asc' }, 'Title A-Z'),
          h('option', { value: 'size:desc' }, 'Largest first')
          // "Filename A-Z" was removed in the 2026-10-29 audit: rows display
          // the title (which falls back to the filename), so the two sorts
          // ordered identically for every un-renamed file.
        );
        return h('label', { style: 'margin:0' }, 'Sort ', sel);
      })(),
      h('span', { id: 'sel-count', class: 'muted' }, ''),
      h('button', { class: 'btn ghost sm', type: 'button', id: 'btn-select-all', onclick: () => selectAllVisible() }, 'Select all'),
      h('button', { class: 'btn secondary sm', type: 'button', id: 'btn-move', onclick: () => bulkMove() }, 'Move selected'),
      h('button', { class: 'btn secondary sm', type: 'button', id: 'btn-share', onclick: () => bulkShare() }, 'Share selected'),
      h('button', { class: 'btn secondary sm', type: 'button', id: 'btn-download', onclick: () => bulkDownload() }, 'Download selected'),
      h('button', { class: 'btn danger sm', type: 'button', id: 'btn-remove', onclick: () => bulkRemove() }, 'Remove selected')
    )
  );
  view.appendChild(tools);

  const list = h('div', { id: 'list' });
  view.appendChild(list);
  view.appendChild(h('div', { id: 'pager-box' }));
  const childrenBox = h('div', { id: 'children' });
  view.appendChild(childrenBox);

  // ---- folders that live inside this folder ------------------------------
  async function loadChildren() {
    const data = await get(`/albums?scope=open&parent_id=${album.id}&size=60`).catch(() => ({ albums: [] }));
    const kids = data.albums || [];
    const signedIn = Boolean(currentUser());
    if (!kids.length && !signedIn) {
      clear(childrenBox);
      return;
    }
    clear(childrenBox).appendChild(
      h('section', { class: 'card' },
        h('div', { class: 'row between' },
          h('h2', {}, 'Folders inside'),
          signedIn
            ? h('button', { class: 'btn secondary sm', type: 'button', onclick: () => createChild() }, '+ New folder inside')
            : null),
        kids.length
          ? h('div', { class: 'grid wide' }, ...kids.map(albumCard))
          : state('No folders inside this one yet.', { big: '\uD83D\uDCC1' }))
    );
  }

  function createChild() {
    const me = currentUser();
    const roleLevel = me ? Number(me.role_level) || 0 : 0;
    const name = h('input', { placeholder: 'Folder name (1-60 characters)', required: true, maxlength: 60 });
    const desc = h('input', { placeholder: 'Description (optional)' });
    const vis = visibilitySelect({ roleLevel, current: album.visibility || 'public' });
    const err = h('div');
    const m = modal({
      title: `New folder inside "${album.name}"`,
      body: h('div', {}, h('label', {}, 'Name'), name, h('label', {}, 'Description'), desc, h('label', {}, 'Visibility'), vis,
        h('p', { class: 'muted', style: 'font-size:.85rem;margin:6px 0 0' },
          `This folder will live inside "${album.name}". ${visibilityHelp(roleLevel)}`), err),
      actions: [{
        label: 'Create',
        class: 'primary',
        closeOnClick: false,
        onClick: async () => {
          clear(err);
          try {
            const payload = { name: name.value, description: desc.value, parent_id: album.id };
            const visValue = visibilityValue(vis);
            if (visValue !== undefined) payload.visibility = visValue;
            const res = await post('/albums', payload);
            m.close();
            toast(`Folder "${res.album.name}" created inside.`, 'success');
            await initAlbum();
          } catch (e) {
            err.appendChild(alertBox(e.message, 'error'));
          }
        },
      }],
    });
  }

  // Wrapper: the search form and the pager call renderList() outside initAlbum's
  // catch, so a failed refresh must show its own error, never a stuck spinner.
  async function renderList() {
    clear(list).appendChild(spinner());
    try { await renderListBody(); }
    catch (e) { clear(list).appendChild(state(e.message, { big: '!' })); }
  }

  async function renderListBody() {
    clear(list).appendChild(spinner());
    const params = new URLSearchParams({
      page: String(listState.page),
      size: '24',
      sort: listState.sort,
      dir: listState.dir,
    });
    if (listState.q) params.set('q', listState.q);
    // Forward paging resumes from a keyset cursor (no OFFSET scan); the server
    // falls back to OFFSET for Prev/jumps or a stale cursor, so this is safe.
    if (listState.cursor) params.set('cursor', listState.cursor);
    const data2 = await get(`/albums/${id}/videos?${params.toString()}`);
    listState.nextCursor = data2.next_cursor || null;
    listState.nextCursorAfter = data2.page;
    // keep the rows at hand so the share builder can list what was selected
    listState.rows = new Map((data2.videos || []).map((v) => [v.id, v]));
    clear(list);
    if (!data2.videos.length) {
      list.appendChild(state('This album has no videos yet.', { big: '\uD83D\uDCBD' }));
    } else {
      // Uniform list: square only if we actually have a thumbnail for EVERY
      // video on this page, otherwise rows for all of them (owner rule).
      const vids = data2.videos;
      const allThumbed = vids.length > 0 && vids.every((v) => hasThumb(v));
      list.appendChild(h('div', { class: allThumbed ? 'file-list as-tiles' : 'file-list' },
        ...vids.map((v) => fileRow(v, allThumbed))));
    }
    clear($('#pager-box')).appendChild(
      pager({ page: data2.page, total: data2.total, pageSize: data2.page_size, onPage: (p) => {
        // Advance one page forward -> resume from the cursor; anything else
        // (Prev, a jump) uses the numbered OFFSET path.
        listState.cursor = (p === (listState.nextCursorAfter || 0) + 1 && listState.nextCursor) ? listState.nextCursor : null;
        listState.page = p;
        renderList();
      } })
    );
    updateSelCount();
  }

  /**
   * One file inside an album. `square` comes from the LIST, never from the
   * single video: the whole page is square when every video has a thumbnail,
   * and all rows otherwise - never a mix (owner rule, 2026-10-30).
   */
  function fileRow(v, square = false) {
    const box = h('input', { type: 'checkbox', 'aria-label': `Select ${v.title || v.filename}` });
    box.addEventListener('change', () => {
      if (box.checked) listState.selected.add(v.id);
      else listState.selected.delete(v.id);
      updateSelCount();
    });
    if (listState.selected.has(v.id)) box.checked = true;

    const me = currentUser();
    const canEdit = Boolean(v.mine) || Boolean(me && Number(me.role_level) >= 3);
    const dlUrl = v.download_url || v.watch_url;
    const meta = metaLine([
      fmtBytes(v.file_size),
      rankLabel(v.min_role_level),
      v.owner_username ? h('span', {}, 'by ', userLink(v.owner_username)) : 'guest',
      folderLink(v.album_id, v.album_name, v.album_link_id),
    ])

    const menuItems = [
      { label: 'Open on the hosting server', onClick: () => {
        if (dlUrl) window.open(dlUrl, '_blank', 'noopener');
        else location.href = `/video.html?id=${v.link_id}`;
      } },
      // No authority to rename/move it? The REQUEST option is always there
      // instead of a silently missing action (owner rule, 2026-10-29).
      canEdit ? { label: 'Rename', onClick: () => renameVideo(v) } : { label: 'Request rename', onClick: () => requestRename(v) },
      canEdit ? { label: 'Move', onClick: () => moveVideo(v) } : { label: 'Request move', onClick: () => requestMove(v) },
      canEdit ? { label: 'Visible to...', onClick: () => videoVisibleTo(v) } : null,
      canEdit ? { label: 'Remove', onClick: () => removeFile(v) } : null,
      { label: 'Report', onClick: () => openReport('video', v.id, 'this video') },
    ].filter(Boolean);

    const title = v.title || v.filename || `Video ${v.id}`;
    // WATCH and DOWNLOAD are separate intents (owner: "the download button is
    // direct download like what other browsers extract"). The old single
    // "Watch/Download" link just OPENED THE PROVIDER PAGE, and the provider's
    // own player saves a nameless blob - that is where the owner's "random
    // filename with no extension" files came from. Download now goes through
    // the extension, which names the file itself.
    // Watch opens the video's own page (owner, 2026-11-27): it plays there,
    // embedded, with a server chooser - never a popup window.
    const watchBtn = h('a', { class: 'btn secondary sm', href: `/video.html?id=${v.link_id}` }, 'Watch');
    const dlBtn = (v.embed_url || v.watch_url)
      ? h('button', {
          class: 'btn sm',
          type: 'button',
          title: 'Save this file (needs the Album Library extension)',
          onclick: () => {
            track(v.id, 'download');
            downloadViaExtension([{ url: v.embed_url || v.watch_url, title }]);
          },
        }, 'Download')
      : null;

    // Owner rule (2026-10-30, corrected): NO mixed list - the whole list is
    // square only when every video in it carries a thumbnail, otherwise the
    // whole list stays rows. The caller decides via `square`.
    if (square && hasThumb(v)) {
      const openAttrs = { href: `/video.html?id=${v.link_id}` };
      const pic = h('img', { loading: 'lazy', alt: '', src: v.thumbnail_url });
      pic.addEventListener('error', () => {
        // Picture refused to load: keep the square (no mixing) but show the
        // play placeholder instead of a broken image.
        clear(pic.parentNode).appendChild(h('div', { class: 'ph' }, '\u25B6'));
      });
      return h(
        'div',
        { class: 'file-item file-tile', dataset: { vid: String(v.id) } },
        h('div', { class: 'tile-thumb' },
          h('a', openAttrs, pic),
          h('label', { class: 'pick' }, box)),
        h(
          'div',
          { class: 'file-main' },
          h('a', { class: 'tile-link', ...openAttrs }, h('div', { class: 'file-title' }, title)),
          h('div', { class: 'file-meta muted' }, ...meta)
        ),
        h('div', { class: 'file-actions' }, watchBtn, dlBtn, dotMenu(menuItems))
      );
    }

    return h(
      'div',
      { class: 'file-item file-row', dataset: { vid: String(v.id) } },
      h('label', { class: 'pick' }, box),
      h(
        'div',
        { class: 'file-main' },
        // The title opens the video's own page, exactly like the tiles do.
        h('a', { class: 'file-title', style: 'color:inherit', href: `/video.html?id=${v.link_id}` }, title),
        h('div', { class: 'file-meta muted' }, ...meta)
      ),
      h('div', { class: 'file-actions' }, watchBtn, dlBtn, dotMenu(menuItems))
    );
  }

  /** The 3-dot button: a small dropdown that closes on any outside click. */
  function dotMenu(items) {
    const listEl = h(
      'div',
      { class: 'dot-menu hide', role: 'menu' },
      ...items.map((it) =>
        h('button', { class: 'dot-item', type: 'button', role: 'menuitem', onclick: () => { close(); it.onClick(); } }, it.label)
      )
    );
    const btn = h('button', { class: 'dots', type: 'button', 'aria-label': 'More actions' }, '\u22EE');
    const close = () => {
      listEl.classList.add('hide');
      document.removeEventListener('click', outside, true);
    };
    const outside = (e) => {
      if (!listEl.contains(e.target) && e.target !== btn) close();
    };
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const open = listEl.classList.toggle('hide');
      if (!open) document.addEventListener('click', outside, true);
      else document.removeEventListener('click', outside, true);
    });
    return h('div', { class: 'dot-wrap' }, btn, listEl);
  }

  async function renameVideo(v) {
    const title = h('input', { value: v.title || '', required: true, maxlength: 120 });
    const err = h('div');
    const m = modal({
      title: 'Rename file',
      body: h('div', {}, h('label', {}, 'Display title'), title, err),
      actions: [{
        label: 'Save',
        class: 'primary',
        closeOnClick: false,
        onClick: async () => {
          clear(err);
          try {
            await patch(`/videos/${v.id}`, { title: title.value });
            m.close();
            toast('Renamed.', 'success');
            renderList();
          } catch (e) {
            err.appendChild(alertBox(e.message, 'error'));
          }
        },
      }],
    });
  }

  /** No authority to rename it? Ask instead of hiding the action. */
  async function requestRename(v) {
    if (!(await requireLogin())) return;
    const title = h('input', { value: v.title || '', required: true, maxlength: 120 });
    const note = h('input', { placeholder: 'Why? (optional, for the owner)', maxlength: 300 });
    const err = h('div');
    const m = modal({
      title: 'Request a rename',
      body: h('div', {},
        h('p', { class: 'muted', style: 'font-size:.85rem' },
          "You cannot rename this file yourself - the file's owner (or staff) will see this request and decide."),
        h('label', {}, 'New title'), title, h('label', {}, 'Note'), note, err),
      actions: [
        { label: 'Cancel', onClick: () => m.close() },
        {
          label: 'Send request',
          class: 'primary',
          closeOnClick: false,
          onClick: async () => {
            clear(err);
            try {
              await post('/rename-requests', { video_id: v.id, title: title.value, note: note.value });
              m.close();
              toast('Rename request sent - the owner will decide.', 'success');
            } catch (e) {
              err.appendChild(alertBox(e.message, 'error'));
            }
          },
        },
      ],
    });
  }

  /** No authority to move it? Ask instead of hiding the action. */
  async function requestMove(v) {
    if (!(await requireLogin())) return;
    let options = [];
    try {
      const dest = await get('/albums?scope=move&size=60');
      options = (dest.albums || [])
        .filter((a) => a && a.id !== v.album_id)
        .map((a) => ({ value: a.id, label: `${a.name} (${a.type})` }));
    } catch {
      options = [];
    }
    if (!options.length) {
      toast('There is no other folder to move this file into.', 'warn');
      return;
    }
    const picker = searchableSelect({ options, placeholder: 'Type to filter folders...' });
    const note = h('input', { placeholder: 'Why? (optional, for the owner)', maxlength: 300 });
    const err = h('div');
    const m = modal({
      title: 'Request a move',
      body: h('div', {},
        h('p', { class: 'muted', style: 'font-size:.85rem' },
          "You cannot move this file yourself - the file's owner (or staff) will see this request and decide."),
        h('label', {}, 'Destination folder'), picker.root, h('label', {}, 'Note'), note, err),
      actions: [
        { label: 'Cancel', onClick: () => m.close() },
        {
          label: 'Send request',
          class: 'primary',
          closeOnClick: false,
          onClick: async () => {
            clear(err);
            const target = Number(picker.select.value);
            if (!target) {
              err.appendChild(alertBox('Pick a destination folder first.', 'error'));
              return;
            }
            try {
              await post('/move-requests', { video_ids: [v.id], album_id: target, note: note.value });
              m.close();
              toast('Move request sent - the owner will decide.', 'success');
            } catch (e) {
              err.appendChild(alertBox(e.message, 'error'));
            }
          },
        },
      ],
    });
  }

  async function moveVideo(v) {
    let options = [];
    try {
      const dest = await get('/albums?scope=move&size=60');
      options = (dest.albums || [])
        .filter((a) => a && a.id !== v.album_id)
        .map((a) => ({ value: a.id, label: `${a.name} (${a.type})` }));
    } catch {
      options = [];
    }
    if (!options.length) {
      toast('There is no other folder to move this file into.', 'warn');
      return;
    }
    const picker = searchableSelect({ options, placeholder: 'Type to filter folders...' });
    const err = h('div');
    const m = modal({
      title: 'Move file',
      body: h('div', {}, h('label', {}, 'Destination folder'), picker.root, err),
      actions: [{
        label: 'Move',
        class: 'primary',
        closeOnClick: false,
        onClick: async () => {
          clear(err);
          const albumId = Number(picker.select.value);
          try {
            await post('/videos/move', { video_ids: [v.id], album_id: albumId });
            m.close();
            toast('File moved.', 'success');
            renderList();
            return;
          } catch (e) {
            // A locked or private folder refuses a direct move: send the
            // approval request instead of failing silently.
            if (e && (e.code === 'approval_required' || e.status === 403)) {
              try {
                await post('/move-requests', { video_ids: [v.id], album_id: albumId });
                m.close();
                toast('Move request sent - it needs an approval for that folder.', 'success');
                return;
              } catch (e2) {
                err.appendChild(alertBox(e2.message, 'error'));
                return;
              }
            }
            err.appendChild(alertBox(e.message, 'error'));
          }
        },
      }],
    });
  }

  async function videoVisibleTo(v) {
    const sel = h(
      'select',
      {},
      h('option', { value: '0' }, 'Everybody (public)'),
      h('option', { value: '1' }, 'Newbie and above'),
      h('option', { value: '2' }, 'Member and above'),
      h('option', { value: '3' }, 'Master and above'),
      h('option', { value: '4' }, 'Super Master only')
    );
    sel.value = String(Number(v.min_role_level) || 0);
    const err = h('div');
    const m = modal({
      title: 'Who can see this file',
      body: h(
        'div',
        {},
        h('p', { class: 'muted' }, 'Everyone can still browse the album; this only controls which ranks may open the file itself.'),
        h('label', {}, 'Visible to'),
        sel,
        err
      ),
      actions: [{
        label: 'Save',
        class: 'primary',
        closeOnClick: false,
        onClick: async () => {
          clear(err);
          try {
            await patch(`/videos/${v.id}`, { min_role_level: Number(sel.value) });
            m.close();
            toast('Visibility updated.', 'success');
            renderList();
          } catch (e) {
            err.appendChild(alertBox(e.message, 'error'));
          }
        },
      }],
    });
  }

  /** One file: removed from the catalogue. The provider copy stays online. */
  async function removeFile(v) {
    const ok = await confirmModal(
      `Remove "${v.title || v.filename || 'this file'}" from the library? It disappears from listings here - the file itself stays on the provider.`,
      { label: 'Remove' }
    );
    if (!ok) return;
    try {
      await del(`/videos/${v.id}`);
      listState.selected.delete(v.id);
      toast('Removed from the library.', 'success');
      await renderList();
    } catch (e) {
      toast(e.message, 'error');
    }
  }

  /** Everything ticked: one confirm, then one request per file. */
  async function bulkRemove() {
    if (!listState.selected.size) return;
    const ids = [...listState.selected];
    const ok = await confirmModal(
      `Remove ${ids.length} file(s) from the library? They disappear from listings here - the files themselves stay on the provider.`,
      { label: `Remove ${ids.length}` }
    );
    if (!ok) return;
    const results = await Promise.allSettled(ids.map((id) => del(`/videos/${id}`)));
    const done = results.filter((r) => r.status === 'fulfilled').length;
    const failed = results.length - done;
    listState.selected.clear();
    toast(failed ? `Removed ${done} file(s), ${failed} could not be removed.` : `Removed ${done} file(s).`, failed ? 'error' : 'success');
    await renderList();
  }

  function updateSelCount() {
    const el = $('#sel-count');
    if (el) el.textContent = listState.selected.size ? `${listState.selected.size} selected` : '';
    const canOrg = perms.can_edit && !(data.library_locked && album.type === 'shared');
    // Select all only acts on the rows that are on screen right now.
    const allBtn = $('#btn-select-all');
    if (allBtn) {
      const boxes = [...list.querySelectorAll('.file-item input[type="checkbox"]')];
      allBtn.textContent = boxes.length && boxes.every((b) => b.checked) ? 'Clear selection' : 'Select all';
    }
    $('#btn-move').disabled = !listState.selected.size || !canOrg;
    $('#btn-share').disabled = !listState.selected.size;
    const dlb = $('#btn-download');
    if (dlb) dlb.disabled = !listState.selected.size;
    const rm = $('#btn-remove');
    if (rm) rm.disabled = !listState.selected.size || !perms.can_edit;
  }

  async function bulkMove() {
    if (!listState.selected.size) return;
    const dest = await get('/albums?scope=move&size=60').catch(() => ({ albums: [] }));
    const options = (dest.albums || [])
      .filter((a) => a && a.id !== id)
      .map((a) => ({ value: a.id, label: `${a.name} (${a.type})` }));
    if (!options.length) {
      toast('You have no other folder to move into.', 'error');
      return;
    }
    const picker = searchableSelect({ options, placeholder: 'Type to filter folders...' });
    const m = modal({
      title: `Move ${listState.selected.size} file(s)`,
      body: h('div', {},
        h('label', {}, 'Destination folder'),
        picker.root,
        h('p', { class: 'muted', style: 'font-size:.85rem' }, 'Files move one by one - nothing is re-uploaded.')),
      actions: [
        {
          label: 'Move',
          class: 'primary',
          closeOnClick: false,
          onClick: async () => {
            if (!picker.select.value) return toast('Pick a destination folder first.', 'warn');
            try {
              const res = await post('/videos/move', { video_ids: [...listState.selected], album_id: Number(picker.select.value) });
              m.close();
              listState.selected.clear();
              toast(`Moved ${res.moved} video(s).`, 'success');
              renderList();
            } catch (e) {
              toast(e.message, 'error');
            }
          },
        },
      ],
    });
  }

  /** Move THIS folder (album) into another folder - the whole subtree follows. */
  async function moveThisAlbum() {
    if (!(await requireLogin())) return;
    const dest = await get('/albums?scope=move&size=60').catch(() => ({ albums: [] }));
    const options = [
      { value: '', label: 'Top level (no parent folder)' },
      ...(dest.albums || [])
        .filter((a) => a && a.id !== id)
        .map((a) => ({ value: a.id, label: `${a.name} (${a.type})` })),
    ];
    const picker = searchableSelect({ options, value: album.parent_id || '', placeholder: 'Type to filter folders...' });
    const err = h('div');
    const m = modal({
      title: `Move the folder "${album.name}"`,
      body: h('div', {},
        h('p', { class: 'muted' }, 'Everything inside stays together: the folder keeps its videos, and only its place in the tree changes.'),
        h('label', {}, 'Destination folder'),
        picker.root,
        err),
      actions: [
        {
          label: 'Move folder',
          class: 'primary',
          closeOnClick: false,
          onClick: async () => {
            clear(err);
            try {
              const target = picker.select.value ? Number(picker.select.value) : null;
              await patch(`/albums/${id}`, { parent_id: target });
              m.close();
              toast('Folder moved.', 'success');
              await initAlbum();
            } catch (e) {
              err.appendChild(alertBox(e.message, 'error'));
            }
          },
        },
      ],
    });
  }

  async function bulkShare() {
    if (!(await requireLogin())) return;
    const rows = [...listState.selected]
      .map((vid) => (listState.rows && listState.rows.get ? listState.rows.get(vid) : null))
      .filter(Boolean);
    if (rows.length !== listState.selected.size) {
      // fall back to the ids we know, the builder only needs id + title
      for (const vid of listState.selected) {
        if (!rows.some((r) => r.id === vid)) rows.push({ id: vid });
      }
    }
    openShareBuilder(rows);
  }

  /** "Download selected" (owner: "one option would be of download all").
   *  Video bytes live on the provider, so the Album Library extension does
   *  the actual saving: we hand it {url,title} items over a window bridge
   *  (content.js listens) and it queues them first-come-first-served. With no
   *  extension active, the page says so instead of failing silently. */
  // The extension forwards real job failures here (content.js posts
  // {alpError}) so an error toast explains ITSELF instead of the user having
  // to open the popup.
  window.addEventListener('message', (e) => {
    if (e.source !== window || !e.data) return;
    if (e.data.alpError) {
      const t = e.data.title ? String(e.data.title).slice(0, 80) + ': ' : '';
      toast(`Download failed - ${t}${String(e.data.alpError).slice(0, 180)}`, 'error', 7000);
      return;
    }
    // Finished downloads report the name the browser actually used, so the
    // saved file is visibly named (and a surprise name is visible at once).
    if (e.data.alpSaved) {
      toast(`Saved as ${String(e.data.alpSaved).slice(0, 120)}`, 'info', 6000);
    }
  });

  async function bulkDownload() {
    if (!listState.selected.size) return;
    const rows = [...listState.selected]
      .map((vid) => (listState.rows && listState.rows.get ? listState.rows.get(vid) : null))
      .filter(Boolean);
    const items = rows.map((r) => ({
      url: r.embed_url || r.watch_url || r.download_url || null,
      title: String(r.title || r.filename || '').slice(0, 160),
    }));
    const queued = await downloadViaExtension(items);
    if (queued.ok) {
      listState.selected.clear();
      updateSelCount();
      toast(`Queued ${queued.count} download(s) - follow them in the \u2B07 pill or the extension popup.`, 'success');
    }
  }

  function editAlbum(albId) {
    const me = currentUser();
    const roleLevel = me ? Number(me.role_level) || 0 : 0;
    const name = h('input', { value: album.name, required: true, maxlength: 60 });
    const desc = h('input', { value: album.description || '', placeholder: 'Description (optional)' });
    const vis = visibilitySelect({ roleLevel, current: album.visibility || 'public' });
    const err = h('div');
    const m = modal({
      title: 'Edit album',
      body: h('div', {}, h('label', {}, 'Name'), name, h('label', {}, 'Description'), desc, h('label', {}, 'Visibility'), vis,
        h('p', { class: 'muted', style: 'font-size:.85rem;margin:6px 0 0' }, visibilityHelp(roleLevel)), err),
      actions: [
        {
          label: 'Save',
          class: 'primary',
          closeOnClick: false,
          onClick: async () => {
            clear(err);
            try {
              const payload = { name: name.value, description: desc.value };
              const visValue = visibilityValue(vis);
              if (visValue !== undefined) payload.visibility = visValue;
              await patch(`/albums/${albId}`, payload);
              m.close();
              toast('Album updated.', 'success');
              location.reload();
            } catch (e) {
              err.appendChild(alertBox(e.message, 'error'));
            }
          },
        },
      ],
    });
  }

  async function deleteAlbum(albId, albName) {
    const ok = await confirmModal(
      `Delete "${albName}"? The videos are NOT deleted - they move to Unorganised Files and stay on the video provider.`,
      { label: 'Delete album' }
    );
    if (!ok) return;
    try {
      await del(`/albums/${albId}`);
      toast('Album deleted - videos moved to Unorganised Files.', 'success');
      location.href = '/browse.html';
    } catch (e) {
      toast(e.message, 'error');
    }
  }

  /** Select every file currently listed (or clear the selection if all are). */
  function selectAllVisible() {
    const boxes = [...list.querySelectorAll('.file-item input[type="checkbox"]')];
    if (!boxes.length) {
      toast('There is nothing to select in this folder.', 'warn');
      return;
    }
    const allOn = boxes.every((b) => b.checked);
    for (const box of boxes) {
      const vid = Number(box.closest('.file-item').dataset.vid);
      box.checked = !allOn;
      if (allOn) listState.selected.delete(vid);
      else listState.selected.add(vid);
    }
    updateSelCount();
  }

  /** Lock or unlock this folder (staff or, while it still has one, its owner). */
  async function toggleLock() {
    const locking = !album.locked;
    if (locking) {
      const ok = await confirmModal(
        'Lock this folder? While it is locked nobody below Master can upload or move a file into it, and the folder has no owner until it is unlocked again.',
        { label: 'Lock folder' }
      );
      if (!ok) return;
    }
    try {
      await post(`/albums/${album.id}/${locking ? 'lock' : 'unlock'}`, {});
      toast(locking ? 'Folder locked.' : 'Folder unlocked - its owner is back.', 'success');
      await initAlbum();
    } catch (e) {
      toast(e.message, 'error');
    }
  }

  await renderList();
  await loadChildren();
}

  async function renameAlbum(albId, albLink) {
    // The detail endpoint only accepts the hashed link token (owner rule,
    // 2026-10-30); the row id below stays for the PATCH (internal API).
    const alb = await get(`/albums/${albLink || albId}`).catch(() => null);
    if (!alb || !alb.album) return;
    const name = h('input', { value: alb.album.name, required: true, maxlength: 60 });
    const desc = h('input', { value: alb.album.description || '', placeholder: 'Description (optional)' });
    const err = h('div');
    const m = modal({
      title: 'Rename folder',
      body: h('div', {}, h('label', {}, 'Name'), name, h('label', {}, 'Description'), desc, err),
      actions: [{
        label: 'Save',
        class: 'primary',
        closeOnClick: false,
        onClick: async () => {
          clear(err);
          try {
            await patch(`/albums/${albId}`, { name: name.value, description: desc.value });
            m.close();
            toast('Folder renamed.', 'success');
            await initAlbum();
          } catch (e) {
            err.appendChild(alertBox(e.message, 'error'));
          }
        },
      }],
    });
  }


// ---------------------------------------------------------------------------
// VIDEO
// ---------------------------------------------------------------------------
async function initVideo() {
  const view = $('#view');
  const id = qs('id'); // hashed link token (old numeric links 404 server-side)
  clear(view).appendChild(spinner());
  const data = await get(`/videos/${id}`);
  const v = data.video;
  const perms = data.permissions || {};

  clear(view);
  // The video plays ON THIS PAGE (owner, 2026-11-27: "when clicking on a video
  // let it have its own page where the video is embedded, not this new
  // window"). A video can live on several upload servers at once; the picker
  // switches between them. A server that hands out a real file link plays in
  // the browser's own player; a server that only has a player page is embedded
  // in an iframe, with a link out for browsers that refuse that.
  let sources = (Array.isArray(data.sources) && data.sources.length)
    ? data.sources
    : [{
        provider: v.provider || 'anonmp4',
        watch_url: v.watch_url,
        embed_url: v.embed_url,
        download_url: v.download_url,
        primary: true,
      }];
  const serverName = (id) => (serverInfo(id) || {}).name || String(id || 'server');
  /** A URL a <video> element can play directly (not a webpage). */
  const directSrc = (src) => {
    const providerId = String(src.provider || '');
    // A server marked playable:false has no file link (Gofile's "download"
    // answers with a web page that refuses to be embedded), so it can never be
    // a <video> source - it is handled as a link-out copy below.
    const info = serverInfo(providerId) || {};
    if (info.playable === false) return null;
    // File hosts (FileDitch, Catbox) hand out the video file itself; the site's
    // own provider uses a separate download link.
    const dl = src.download_url || src.watch_url || '';
    return /\.(mp4|m4v|webm|ogv|mov|mkv)([?#]|$)/i.test(dl) ? dl : null;
  };
  const playerBox = h('div', { class: 'player-box' });
  const pickRow = h('div', { class: 'source-pick' });
  const linkHost = h('div');
  const dead = new Set(); // copies whose file the browser could not load
  let picked = sources[0];

  /** Swap in the server list the API just returned (after adding/removing a
   *  link) without reloading the page - a reload would count as another view. */
  function applySources(next) {
    if (!Array.isArray(next) || !next.length) return;
    const keep = picked && picked.provider;
    sources = next;
    picked = sources.find((s) => s.provider === keep) || sources[0];
    paintPicker();
    paintPlayer();
    if (perms.can_edit) paintLinks();
  }

  function paintPlayer() {
    clear(playerBox);
    const src = picked;
    const file = directSrc(src);
    if (file) {
      const el = h('video', {
        class: 'player-video', controls: true, autoplay: true, playsinline: true,
        preload: 'metadata', src: file,
      });
      // A host can stop serving a file at any time: hop to the next copy that
      // has a real file link instead of leaving a dead player on the page.
      el.addEventListener('error', () => {
        dead.add(picked);
        const next = sources.find((s) => !dead.has(s) && directSrc(s));
        if (!next) return;
        picked = next;
        paintPicker();
        paintPlayer();
      }, { once: true });
      playerBox.appendChild(el);
      return;
    }
    const pageUrl = src.embed_url || src.watch_url;
    if (!pageUrl) {
      playerBox.appendChild(h('div', { class: 'state' }, 'This server has no playable link for this video yet.'));
      return;
    }
    // Some hosts refuse to be shown inside another site (Gofile sends
    // X-Frame-Options: DENY), so an iframe would stay blank. Say so and give
    // the one button that does work instead of a silent empty box.
    const server = serverInfo(src.provider) || {};
    if (server.playable === false) {
      playerBox.appendChild(state(
        `This copy is stored on ${serverName(src.provider)}, which plays only on its own site.`,
        { big: '\u25B6' }
      ));
      playerBox.appendChild(h('div', { class: 'row', style: 'justify-content:center;margin-top:10px' },
        h('a', { class: 'btn', href: src.watch_url || pageUrl, target: '_blank', rel: 'noopener noreferrer' },
          `Watch on ${serverName(src.provider)}`)));
      return;
    }
    // SANDBOX (owner, 2026-11-29: "the embedded players on these sites often
    // redirect to other sites can we stop that?"). A provider player carries
    // an ad layer that hijacks clicks, opens popups and sometimes sends the
    // WHOLE TAB to a random ad site with window.top.location. Inside a
    // sandboxed frame the browser refuses both unless the frame is granted
    // the tokens below, so we grant only what a player needs to play:
    //   allow-scripts      - the player is JavaScript
    //   allow-same-origin  - keeps its own cookies/session (the playback ticket)
    //   allow-forms        - its search/login boxes keep working
    // No allow-popups and no allow-top-navigation(-by-user-activation): the
    // ad layer can no longer navigate our page or spawn windows. Playing,
    // fullscreen and picture-in-picture still work through the allow="" list.
    playerBox.appendChild(h('iframe', {
      class: 'player-frame',
      src: pageUrl,
      sandbox: 'allow-scripts allow-same-origin allow-forms allow-presentation',
      allow: 'autoplay; fullscreen; encrypted-media; picture-in-picture',
      allowfullscreen: true,
      referrerpolicy: 'no-referrer',
      title: `${serverName(src.provider)} player`,
    }));
    playerBox.appendChild(h('p', { class: 'muted', style: 'font-size:.8rem;margin:8px 0 0' },
      `If ${serverName(src.provider)}'s own player shows an error inside this page, the same video opens normally on its own site: `,
      h('a', { href: src.watch_url || pageUrl, target: '_blank', rel: 'noopener noreferrer' }, 'open it on the provider')));
  }

  function paintPicker() {
    clear(pickRow);
    pickRow.classList.toggle('hide', sources.length < 2);
    if (sources.length < 2) return;
    pickRow.appendChild(h('span', { class: 'muted', style: 'font-size:.85rem' }, 'Watch from:'));
    for (const src of sources) {
      pickRow.appendChild(h('button', {
        class: `btn sm ${src === picked ? '' : 'secondary'}`,
        type: 'button',
        title: src.primary ? 'Where this video was uploaded' : 'A copy of this video on another server',
        onclick: () => { picked = src; paintPicker(); paintPlayer(); },
      }, serverName(src.provider)));
    }
  }

  /** Add / replace / remove this video's addresses (its owner and staff). */
  function paintLinks() {
    clear(linkHost);
    linkHost.appendChild(linkEditor());
  }

  function linkEditor() {
    const rows = sources.map((src) => h('div', { class: 'link-row' },
      h('strong', {}, serverName(src.provider)),
      h('span', { class: 'link-url muted' }, src.watch_url || ''),
      h('button', { class: 'btn ghost sm', type: 'button', onclick: () => editLink(src) }, 'Replace'),
      src.id ? h('button', { class: 'btn danger sm', type: 'button', onclick: () => removeLink(src) }, 'Remove') : null));
    return h('section', { class: 'card mt' },
      h('h2', {}, 'Server links'),
      h('p', { class: 'muted', style: 'font-size:.85rem' },
        'Add, replace or remove the addresses this video can be watched from. Only links on the chosen server are accepted.'),
      ...rows,
      h('div', { class: 'row mt' },
        h('button', { class: 'btn secondary sm', type: 'button', onclick: () => editLink(null) }, 'Add a link')));
  }

  function editLink(existing) {
    // Every known server, not only the switched-on ones: an old copy can sit
    // on a server the owner has since switched off for new uploads.
    const serverPick = h('select', {},
      ...allServers().map((s) => h('option', { value: s.id }, s.name)));
    if (existing) {
      serverPick.value = existing.provider;
      serverPick.disabled = true;
    }
    const url = h('input', { value: existing ? (existing.watch_url || '') : '', placeholder: 'https://...' });
    const err = h('div');
    const m = modal({
      title: existing ? `Replace the ${serverName(existing.provider)} link` : 'Add a server link',
      body: h('div', {},
        h('label', {}, 'Server'), serverPick,
        h('label', {}, 'Video link'), url,
        h('p', { class: 'muted', style: 'font-size:.8rem' },
          'Paste the watch, player or download address this server shows for the video.'),
        err),
      actions: [{
        label: 'Save',
        class: 'primary',
        closeOnClick: false,
        onClick: async () => {
          clear(err);
          try {
            const res = await post(`/videos/${v.id}/mirrors`, { server: serverPick.value, watch_url: url.value.trim() });
            m.close();
            toast('Link saved.', 'success');
            applySources(res && res.sources);
          } catch (e) {
            err.appendChild(alertBox(e.message, 'error'));
          }
        },
      }],
    });
  }

  async function removeLink(src) {
    if (!src.id) return;
    try {
      const res = await del(`/videos/${v.id}/mirrors/${src.id}`);
      toast('Link removed.', 'success');
      applySources(res && res.sources);
    } catch (e) {
      toast(e.message, 'error');
    }
  }

  paintPicker();
  paintPlayer();
  if (perms.can_edit) paintLinks();

  const actions = h(
    'div',
    { class: 'row mt' },
    (v.embed_url || v.watch_url)
      ? h('button', {
          class: 'btn',
          type: 'button',
          title: 'Save this file (needs the Album Library extension)',
          onclick: () => {
            track(v.id, 'download');
            // The server currently picked above, so the file and the player
            // never point at different copies.
            downloadViaExtension([{
              url: picked.download_url || picked.watch_url || picked.embed_url || v.watch_url,
              title: v.title || v.filename || '',
            }]);
          },
        }, 'Download')
      : null,
    perms.can_edit ? h('button', { class: 'btn secondary', type: 'button', onclick: () => editVideo() }, 'Edit') : null,
    perms.can_edit ? h('button', { class: 'btn danger', type: 'button', onclick: () => removeVideo() }, 'Remove from library') : null,
    h('button', { class: 'btn ghost', type: 'button', onclick: () => openReport('video', v.id, 'this video') }, 'Report')
  );

  const canShare = currentUser() || false;
  if (canShare) {
    actions.appendChild(h('button', { class: 'btn ghost', type: 'button', onclick: () => shareThis() }, 'Share'));
  }
  if (perms.can_delete_remote && data.admin && data.admin.has_delete_secret) {
    actions.appendChild(h('button', { class: 'btn danger', type: 'button', onclick: () => permanentDelete() }, 'Delete on provider'));
  }

  clear(view).appendChild(
          h(
        'section',
        { class: 'card' },
        playerBox,
        pickRow,
      h('h1', { style: 'margin-top:14px' }, v.title),
      h('p', { class: 'muted' },
        ...metaLine([
          `${fmtBytes(v.file_size)}${v.duration ? ` · ${v.duration}` : ''} · uploaded ${fmtAgo(v.created_at)}`,
          v.owner_username ? h('span', {}, 'by ', userLink(v.owner_username)) : 'guest upload',
          folderLink(v.album_id, v.album_name, v.album_link_id) || 'unorganised',
          `${v.view_count ? `watched ${v.view_count} time(s) ` : ''}${v.download_count ? `· downloaded ${v.download_count} time(s)` : ''}`.trim(),
        ])),
      data.library_locked && v.album_type === 'shared'
        ? alertBox('Shared library organization is temporarily locked by administration.', 'warn')
        : null,
      h('p', { class: 'muted', style: 'font-size:.85rem' },
        'The video plays on this page. If more than one server holds a copy, pick one above. Download saves the file with the Album Library extension.'),
      actions,
      perms.can_edit ? linkHost : null,
      data.admin && data.admin.remote_deleted_at
        ? alertBox('This video was deleted at the provider.', 'warn')
        : null
    )
  );

  // Count this visit: the counters drive the "most watched" sort in search.
  track(v.id, 'watch');

  async function editVideo() {
    const title = h('input', { value: v.title });
    const albums = await get('/albums?scope=mine&size=60');
    const shared = await get('/albums?scope=shared&size=30').catch(() => ({ albums: [] }));
    const options = [...albums.albums, ...shared.albums];
    const sel = h('select', {}, h('option', { value: '' }, 'Unorganised'), ...options.map((a) => h('option', { value: String(a.id) }, `${a.name} (${a.type})`)));
    sel.value = v.album_id ? String(v.album_id) : '';
    const err = h('div');
    const m = modal({
      title: 'Edit video',
      body: h('div', {}, h('label', {}, 'Display title'), title, h('label', {}, 'Album'), sel, err),
      actions: [
        {
          label: 'Save',
          class: 'primary',
          closeOnClick: false,
          onClick: async () => {
            clear(err);
            try {
              const payload = { title: title.value };
              payload.album_id = sel.value ? Number(sel.value) : null;
              await patch(`/videos/${v.id}`, payload);
              m.close();
              toast('Updated.', 'success');
              location.reload();
            } catch (e) {
              err.appendChild(alertBox(e.message, 'error'));
            }
          },
        },
      ],
    });
  }

  async function removeVideo() {
    const ok = await confirmModal(
      'Remove this video from the library? It disappears from listings here, but the file stays on the provider (we do not have permission to delete it for you).',
      { label: 'Remove' }
    );
    if (!ok) return;
    try {
      await del(`/videos/${v.id}`);
      toast('Removed from the library.', 'success');
      location.href = '/browse.html';
    } catch (e) {
      toast(e.message, 'error');
    }
  }

  async function shareThis() {
    if (!(await requireLogin())) return;
    openShareBuilder([{ id: v.id, title: v.title, filename: v.filename, album_name: v.album_name }]);
  }

  async function permanentDelete() {
    const confirmInput = h('input', { placeholder: 'Type DELETE to confirm' });
    const err = h('div');
    const m = modal({
      title: 'Permanently delete at the provider',
      body: h(
        'div',
        {},
        alertBox('This calls the provider deletion link stored for this video. It cannot be undone and the file cannot be recovered here.', 'error'),
        h('p', {}, `Video: ${v.title}`),
        h('label', {}, 'Type DELETE to confirm'),
        confirmInput,
        err
      ),
      actions: [
        {
          label: 'Delete permanently',
          class: 'danger',
          closeOnClick: false,
          onClick: async () => {
            clear(err);
            try {
              await post(`/videos/${v.id}/permanent-delete`, { confirm: confirmInput.value });
              m.close();
              toast('Provider confirmed the deletion.', 'success');
              location.reload();
            } catch (e) {
              err.appendChild(alertBox(e.message, 'error'));
            }
          },
        },
      ],
    });
  }
}

// ---------------------------------------------------------------------------
// PROFILE
// ---------------------------------------------------------------------------
async function initProfile() {
  const view = $('#view');
  const username = qs('u') || '';
  clear(view).appendChild(spinner());
  const data = await get(`/users/${encodeURIComponent(username)}`);
  clear(view);
  const s = data.stats || {};
  const stat = (label, value) => h('div', { class: 'stat-cell' },
    h('div', { class: 'stat-value' }, String(value == null ? 0 : value)),
    h('div', { class: 'stat-label' }, label));
  view.appendChild(
    h(
      'section',
      { class: 'card' },
      h('h1', {}, data.user.username,
        data.user.online ? h('span', { class: 'pill ok', style: 'margin-left:8px;font-size:.7rem' }, 'online now') : null),
      h('p', { class: 'muted' },
        // Guests get no rank and no presence - only signed-in members do.
        `${data.user.role_name ? `${data.user.role_name} \u00B7 ` : ''}joined ${fmtDate(data.user.created_at)}` +
          (data.user.last_seen_at && !data.user.online ? ` \u00B7 last seen ${fmtAgo(data.user.last_seen_at)}` : '')),
      data.user.bio ? h('p', {}, data.user.bio) : h('p', { class: 'muted' }, 'No bio yet.'),
      h('div', { class: 'stat-grid mt' },
        stat('Videos uploaded', s.videos),
        stat('Folders', s.folders),
        stat('Storage', fmtBytes(Number(s.bytes) || 0)),
        stat('Views', s.views),
        stat('Downloads', s.downloads))
    )
  );
  if (data.albums.length) {
    view.appendChild(h('section', { class: 'card' }, h('h2', {}, 'Public albums'), h('div', { class: 'grid wide' }, ...data.albums.map(albumCard))));
  }
  if (data.videos.length) {
    view.appendChild(h('section', { class: 'card' }, h('h2', {}, 'Public videos'), h('div', { class: 'grid' }, ...data.videos.map(videoCard))));
  }
  if (!data.albums.length && !data.videos.length) {
    view.appendChild(h('section', { class: 'card' }, state('Nothing public here yet.', { big: '\uD83D\uDCED' })));
  }
}

// ---------------------------------------------------------------------------
// SHARE PAGE
// ---------------------------------------------------------------------------
async function initShare() {
  const view = $('#view');
  const token = qs('t') || '';
  clear(view).appendChild(spinner());

  /** The owner's rule: a share looks like an album - one long row per file
   *  with the name, its meta and a Watch/Download button. Nothing moves; the
   *  files themselves stay wherever they were uploaded (e.g. the guest
   *  album) - this is a temporary album reachable only through the link. */
  function shareVideoRow(v, square = false) {
    const dlUrl = v.download_url || v.watch_url;
    const meta = [fmtBytes(v.file_size), v.upload_date ? fmtDate(v.upload_date) : null]
      .filter(Boolean)
      .join(' \u00B7 ');
    const title = v.title || v.filename || `Video ${v.id}`;
    // Watch opens the video's own page (owner, 2026-11-27).
    const watchBtn = h('a', { class: 'btn secondary sm', href: `/video.html?id=${v.link_id}` }, 'Watch');
    const dlBtn = (v.embed_url || v.watch_url)
      ? h('button', {
          class: 'btn sm',
          type: 'button',
          title: 'Save this file (needs the Album Library extension)',
          onclick: () => downloadViaExtension([{ url: v.embed_url || v.watch_url, title }]),
        }, 'Download')
      : null;

    // Same rule as the album list: the WHOLE list goes square only when every
    // video has a thumbnail - never a mix of rows and squares.
    if (square && hasThumb(v)) {
      const openAttrs = { href: `/video.html?id=${v.link_id}` };
      const pic = h('img', { loading: 'lazy', alt: '', src: v.thumbnail_url });
      pic.addEventListener('error', () => {
        // Keep the square (no mixing) - show the play placeholder instead.
        clear(pic.parentNode).appendChild(h('div', { class: 'ph' }, '\u25B6'));
      });
      return h(
        'div',
        { class: 'file-item file-tile' },
        h('div', { class: 'tile-thumb' },
          h('a', openAttrs, pic)),
        h('div', { class: 'file-main' },
          h('div', { class: 'file-title' }, title),
          h('div', { class: 'file-meta muted' }, meta)),
        h('div', { class: 'file-actions' }, watchBtn, dlBtn)
      );
    }
    return h(
      'div',
      { class: 'file-item file-row' },
      h(
        'div',
        { class: 'file-main' },
        // Same as the album list: the title opens the video's own page.
        h('a', { class: 'file-title', style: 'color:inherit', href: `/video.html?id=${v.link_id}` }, title),
        h('div', { class: 'file-meta muted' }, meta)
      ),
      h('div', { class: 'file-actions' }, watchBtn, dlBtn)
    );
  }

  async function load(unlockPassword) {
    clear(view).appendChild(spinner());
    try {
      if (unlockPassword !== undefined) {
        await post(`/public/shares/${encodeURIComponent(token)}/unlock`, { password: unlockPassword });
      }
      const data = await get(`/public/shares/${encodeURIComponent(token)}`);
      clear(view);
      view.appendChild(
        h(
          'section',
          { class: 'card' },
          h('h1', {}, 'Shared collection'),
          h('p', { class: 'muted' }, `Expires ${fmtDate(data.share.expires_at)} · ${data.videos.length} file(s)`),
          alertBox(data.note, 'info')
        )
      );
      if (data.albums.length) {
        view.appendChild(h('section', { class: 'card' }, h('h2', {}, 'Albums'), h('div', { class: 'grid wide' }, ...data.albums.map(albumCard))));
      }
      if (data.videos.length) {
        // Uniform: square only if EVERY file here carries a thumbnail.
        const vids = data.videos;
        const allThumbed = vids.length > 0 && vids.every((x) => hasThumb(x));
        view.appendChild(
          h('section', { class: 'card' },
            h('h2', {}, 'Files'),
            h('p', { class: 'muted' }, 'A temporary collection: the files below stay in their original folders and remain there after this link expires.'),
            h('div', { class: allThumbed ? 'file-list as-tiles' : 'file-list' }, ...vids.map((x) => shareVideoRow(x, allThumbed))))
        );
      }
      if (!data.videos.length && !data.albums.length) {
        view.appendChild(h('section', { class: 'card' }, state('This share has no visible files - they may have been removed or hidden.', { big: '\uD83D\uDCED' })));
      }
    } catch (e) {
      clear(view);
      if (e.code === 'password_required') {
        const input = h('input', { type: 'password', placeholder: 'Share password' });
        const err = h('div');
        view.appendChild(
          h(
            'section',
            { class: 'card' },
            h('h1', {}, 'Password protected share'),
            h('div', {}, h('label', {}, 'Password'), input, err),
            h(
              'form',
              { onsubmit: (ev) => { ev.preventDefault(); submit(); } },
              h('button', { class: 'btn mt', type: 'submit' }, 'Unlock')
            )
          )
        );
        const submit = async () => {
          clear(err);
          try {
            await load(input.value);
          } catch (e2) {
            err.appendChild(alertBox(e2.message, 'error'));
          }
        };
        return;
      }
      if (e.code === 'expired' || e.code === 'revoked') {
        // Owner rule (2026-10-30): an expired link gets a friendly page that
        // points back at the site - the videos may still be here, searchable.
        const input = h('input', { placeholder: 'Type part of the video name...', style: 'flex:1 1 auto' });
        const go = () => {
          const q = input.value.trim();
          location.href = q ? `/browse.html?q=${encodeURIComponent(q)}` : '/browse.html';
        };
        view.appendChild(
          h('section', { class: 'card' },
            h('h1', {}, 'This link has expired'),
            h('p', {},
              'This share link is no longer active - but the videos are still on the site. '
              + 'Search for them by name, or browse the folders:'),
            h('form',
              { class: 'row', style: 'gap:8px;align-items:center', onsubmit: (ev) => { ev.preventDefault(); go(); } },
              input,
              h('button', { class: 'btn', type: 'submit' }, 'Search')),
            h('div', { class: 'row mt' },
              h('a', { class: 'btn secondary', href: '/browse.html' }, 'Browse all folders'),
              h('a', { class: 'btn ghost', href: '/' }, 'Home')))
        );
        return;
      }
      view.appendChild(h('section', { class: 'card' }, alertBox(e.message, 'error')));
      view.appendChild(h('section', { class: 'card' }, state('This share link is no longer usable.', { big: '\u26D4' })));
    }
  }
  await load();
}

// ---------------------------------------------------------------------------
// NOTICES
// ---------------------------------------------------------------------------
async function initNotices() {
  const view = $('#view');
  clear(view).appendChild(spinner());
  const data = await get('/notices');
  clear(view);

  const head = h(
    'section',
    { class: 'card' },
    h('h1', {}, 'Notice centre'),
    h('p', { class: 'muted' }, 'Announcements and rules updates from the site administration.'),
    h('div', { class: 'row' },
      h('button', { class: 'btn secondary sm', type: 'button', onclick: () => showRules(true) }, 'Read the rules'),
      data.can_manage ? h('button', { class: 'btn sm', type: 'button', onclick: () => editNotice(null) }, 'New notice') : null
    )
  );
  view.appendChild(head);

  if (!data.notices.length) {
    view.appendChild(h('section', { class: 'card' }, state('There are no notices right now.', { big: '\uD83D\uDCE2' })));
    markNoticesSeen();
    return;
  }

  const listSection = h('section', { class: 'card' });
  for (const n of data.notices) {
    const item = h('div', { class: `notice-item${n.pinned ? ' pinned' : ''}` },
      h('div', { class: 'row between' },
        h('strong', {}, n.title),
        h('span', { class: 'muted', style: 'font-size:.8rem' }, fmtDate(n.published_at || n.created_at))
      ),
      h('p', { style: 'white-space:pre-wrap;margin:6px 0' }, n.body),
      h('div', { class: 'row' },
        n.pinned ? h('span', { class: 'pill warn' }, 'pinned') : null,
        n.visibility === 'members' ? h('span', { class: 'pill' }, 'members only') : null,
        data.can_manage ? h('button', { class: 'btn ghost sm', type: 'button', onclick: () => editNotice(n) }, 'Edit') : null,
        data.can_manage ? h('button', { class: 'btn danger sm', type: 'button', onclick: () => removeNotice(n) }, 'Remove') : null,
        !n.acked ? h('button', { class: 'btn secondary sm', type: 'button', onclick: () => dismiss(n) }, 'Dismiss') : null
      )
    );
    listSection.appendChild(item);
  }
  view.appendChild(listSection);
  if (!currentUser()) markNoticesSeen();

  async function dismiss(n) {
    if (currentUser()) {
      try {
        await post(`/notices/${n.id}/ack`);
      } catch (e) {
        toast(e.message, 'error');
        return;
      }
    } else {
      const seen = JSON.parse(localStorage.getItem('al_notices_seen') || '[]');
      seen.push(n.id);
      localStorage.setItem('al_notices_seen', JSON.stringify(seen));
    }
    updateNoticeBadge();
    toast('Notice dismissed.', 'success');
    initNotices();
  }

  async function removeNotice(n) {
    const ok = await confirmModal(`Remove the notice "${n.title}"?`, { label: 'Remove' });
    if (!ok) return;
    try {
      await del(`/notices/${n.id}`);
      toast('Notice removed.', 'success');
      initNotices();
    } catch (e) {
      toast(e.message, 'error');
    }
  }

  function editNotice(n) {
    const title = h('input', { placeholder: 'Title' });
    const body = h('textarea', { placeholder: 'Notice text' });
    const visibility = h('select', {}, h('option', { value: 'public' }, 'Public (everyone)'), h('option', { value: 'members' }, 'Logged-in members only'));
    const status = h('select', {}, h('option', { value: 'published' }, 'Published'), h('option', { value: 'draft' }, 'Draft'));
    const pinned = h('input', { type: 'checkbox' });
    const err = h('div');
    if (n) {
      title.value = n.title;
      body.value = n.body;
      visibility.value = n.visibility;
      status.value = n.status;
      pinned.checked = n.pinned;
    }
    const m = modal({
      title: n ? 'Edit notice' : 'New notice',
      body: h('div', {},
        h('label', {}, 'Title'), title,
        h('label', {}, 'Body'), body,
        h('label', {}, 'Visibility'), visibility,
        h('label', {}, 'Status'), status,
        h('label', { class: 'row' }, pinned, 'Pin to the top'),
        err),
      actions: [
        {
          label: n ? 'Save' : 'Publish',
          class: 'primary',
          closeOnClick: false,
          onClick: async () => {
            clear(err);
            try {
              const payload = { title: title.value, body: body.value, visibility: visibility.value, status: status.value, pinned: pinned.checked };
              if (n) await patch(`/notices/${n.id}`, payload);
              else await post('/notices', payload);
              m.close();
              toast('Saved.', 'success');
              initNotices();
            } catch (e) {
              err.appendChild(alertBox(e.message, 'error'));
            }
          },
        },
      ],
    });
  }
}

// ---------------------------------------------------------------------------
// LOGIN
// ---------------------------------------------------------------------------
async function initLogin() {
  const view = $('#view');
  const next = qs('next') || '/';
  const username = h('input', { name: 'username', autocomplete: 'username', required: true });
  const password = h('input', { type: 'password', name: 'password', autocomplete: 'current-password', required: true });
  const err = h('div');
  const submit = h('button', { class: 'btn block', type: 'submit' }, 'Sign in');

  clear(view).appendChild(
    h(
      'section',
      { class: 'card', style: 'max-width:440px;margin:0 auto' },
      h('h1', {}, 'Sign in'),
      h(
        'form',
        {
          onsubmit: async (e) => {
            e.preventDefault();
            clear(err);
            submit.disabled = true;
            submit.textContent = 'Signing in...';
            try {
              await post('/auth/login', { username: username.value.trim(), password: password.value });
              clearBootCache(); // identity changed: never show stale guest config
              location.href = next.startsWith('/') ? next : '/';
            } catch (e2) {
              err.appendChild(alertBox(e2.message, 'error'));
              submit.disabled = false;
              submit.textContent = 'Sign in';
            }
          },
        },
        h('label', {}, 'Username'),
        username,
        h('label', {}, 'Password'),
        password,
        err,
        h('div', { class: 'mt' }, submit)
      ),
      h('p', { class: 'mt muted' }, h('a', { href: '/register.html' }, 'Create an account'), ' · ', h('a', { href: '/login.html?recover=1' }, 'Forgot your password?'))
    )
  );

  if (qs('recover')) {
    view.appendChild(recoverCard());
  }
}

function recoverCard() {
  const username = h('input', { placeholder: 'Your username' });
  const message = h('textarea', { placeholder: 'Short message for the administrator (optional)' });
  const err = h('div');
  return h(
    'section',
    { class: 'card', style: 'max-width:440px;margin:16px auto 0' },
    h('h2', {}, 'Request a password reset'),
    h('p', { class: 'muted' }, 'Send a request to the site administrator. Requests are reviewed by a person; nothing is revealed automatically.'),
    h('div', {}, h('label', {}, 'Username'), username, h('label', {}, 'Message'), message, err),
    h('button', {
      class: 'btn block mt', type: 'button',
      onclick: async () => {
        clear(err);
        try {
          await post('/auth/password-request', { username: username.value.trim(), message: message.value, kind: 'reset' });
          toast('Request submitted. You can see its status after signing in.', 'success');
        } catch (e) {
          err.appendChild(alertBox(e.message, 'error'));
        }
      },
    }, 'Send request')
  );
}

// ---------------------------------------------------------------------------
// REGISTER
// ---------------------------------------------------------------------------
async function initRegister() {
  const view = $('#view');
  const cfg = siteConfig();
  const inviteFromUrl = qs('invite') || '';
  const mode = cfg.registration_mode === 'public' ? 'public' : 'invite';

  const username = h('input', { autocomplete: 'username', maxlength: 12 });
  const password = h('input', { type: 'password', autocomplete: 'new-password' });
  const confirm = h('input', { type: 'password', autocomplete: 'new-password' });
  const invite = h('input', { placeholder: 'Invitation code', value: inviteFromUrl });
  const err = h('div');
  const submit = h('button', { class: 'btn block', type: 'submit' }, 'Create account');

  clear(view).appendChild(
    h(
      'section',
      { class: 'card', style: 'max-width:460px;margin:0 auto' },
      h('h1', {}, 'Create an account'),
      mode === 'invite'
        ? alertBox('Registration is invite-only right now. You need a valid invitation code.', 'info')
        : alertBox('Registration is open. New accounts always start as Newbie.', 'info'),
      h(
        'form',
        {
          onsubmit: async (e) => {
            e.preventDefault();
            clear(err);
            submit.disabled = true;
            try {
              await post('/auth/register', {
                username: username.value.trim(),
                password: password.value,
                confirm: confirm.value,
                invite_code: invite.value.trim(),
              });
              clearBootCache(); // identity changed: never show stale guest config
              location.href = qs('next') || '/';
            } catch (e2) {
              err.appendChild(alertBox(e2.message, 'error'));
              submit.disabled = false;
            }
          },
        },
        h('label', {}, 'Username (4-12 letters or digits, no symbols)'),
        username,
        h('label', {}, 'Password (8-12 letters, digits, # or @)'),
        password,
        h('label', {}, 'Repeat password'),
        confirm,
        mode === 'invite' ? h('div', {}, h('label', {}, 'Invitation code'), invite) : null,
        h('p', { class: 'muted', style: 'font-size:.85rem' }, 'The site administrator can view your password. Do not reuse a password from any other website.'),
        err,
        h('div', { class: 'mt' }, submit)
      ),
      h('p', { class: 'mt muted' }, h('a', { href: '/login.html' }, 'I already have an account'))
    )
  );

  if (inviteFromUrl) {
    try {
      const check = await get(`/auth/invite/${encodeURIComponent(inviteFromUrl)}`);
      if (check.valid) toast('Invitation code looks valid.', 'success');
      else err.appendChild(alertBox('That invitation code is not valid or has expired.', 'error'));
    } catch {
      /* ignore */
    }
  }
}