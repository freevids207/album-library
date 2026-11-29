// app.js - site bootstrap: configuration, navigation, rules modal, notices.
// Every page calls `await ready()` before touching the DOM.

import { get, post, ApiError } from './api.js';
import { h, $, clear, toast, modal, state } from './ui.js';

let readyPromise = null;
const listeners = [];

// ---------------------------------------------------------------------------
// Request budget (AGENTS.md §6): config/notices/rules used to be re-fetched
// on EVERY page view, which is the biggest non-upload consumer of the free
// 100k/day Workers quota. They now live in localStorage with a short TTL and
// are invalidated on every auth change. This is a download cache only - the
// server still authorises every single request; nothing here grants access.
// ---------------------------------------------------------------------------
const CACHE_TTL = { config: 2 * 60_000, notices: 5 * 60_000 };

function cacheGet(base, ttl) {
  try {
    const raw = localStorage.getItem(`al_cache_${base}`);
    if (!raw) return null;
    const { t, data } = JSON.parse(raw);
    if (!t || !data || Date.now() - t > ttl) return null;
    return data;
  } catch {
    return null;
  }
}

function cachePut(base, data) {
  try {
    localStorage.setItem(`al_cache_${base}`, JSON.stringify({ t: Date.now(), data }));
  } catch {
    /* quota/private mode: just fetch normally next time */
  }
}

/** Call whenever the signed-in identity may have changed (login, logout,
 *  register, password change) so no stale viewer state is ever shown. */
export function clearBootCache() {
  try {
    Object.keys(localStorage)
      .filter((k) => k.startsWith('al_cache_'))
      .forEach((k) => localStorage.removeItem(k));
  } catch {
    /* ignore */
  }
}

export function ready() {
  if (!readyPromise) readyPromise = boot();
  return readyPromise;
}

export function onReady(fn) {
  listeners.push(fn);
  if (readyPromise) readyPromise.then((v) => fn(v));
}

async function boot() {
  let config = cacheGet('config', CACHE_TTL.config);
  if (!config) {
    try {
      config = await get('/config');
      if (config && config.ok !== false) cachePut('config', config);
    } catch (err) {
      config = { ok: false, site_name: 'Album Library', error: err.message };
    }
  }
  window.__AL = window.__AL || {};
  window.__AL.config = config;
  window.__AL.user = config.viewer || null;
  window.__AL.selectedAlbumId = Number(currentUser()?.default_album_id) || null;

  // Forced password change: the server answers 403 password_change_required
  // for everything else, so this screen is the only way forward (owner fix,
  // 2026-10-29 - the flag existed but nothing ever showed it).
  if (config.viewer && config.viewer.must_change_password) {
    showForcedPasswordChange(config.viewer);
  }

  const pageTitle = document.body.dataset.title;
  document.title = pageTitle ? `${pageTitle} - ${config.site_name || 'Album Library'}` : config.site_name || 'Album Library';

  renderNav(config);
  renderFooter(config);
  renderAnnouncement(config);

  if (!config.initialized) {
    renderMaintenance(config);
    return { config, user: null };
  }

  // Owner maintenance switch: visitors get the pause screen; the owner (and a
  // settings delegate on /admin) can still sign in and work.
  if (config.maintenance_mode) {
    const role = Number(config.viewer && config.viewer.role_level) || 0;
    if (role < 4) {
      renderMaintenance(
        config,
        config.maintenance_message ||
          'The site is briefly paused for maintenance. Please check back in a little while.'
      );
      return { config, user: config.viewer || null };
    }
  }

  // Super Master switch: visitors may be blocked from browsing while signed-in
  // accounts keep working. Login and registration stay reachable.
  if (config.guest_viewing_enabled === false && !config.viewer) {
    const path = location.pathname.replace(/\.html$/, '') || '/';
    if (path !== '/login' && path !== '/register') {
      renderGuestViewingOff(config);
      return { config, user: null };
    }
  }

  await maybeShowRules(config);
  updateNoticeBadge();
  maybeNoticePopup(); // fire-and-forget: one popup per unseen notice (owner rule)
  for (const fn of listeners) {
    try {
      fn({ config, user: window.__AL.user });
    } catch (e) {
      console.error('page init failed', e);
    }
  }
  return { config, user: window.__AL.user };
}

export function currentUser() {
  return (window.__AL && window.__AL.user) || null;
}

export function siteConfig() {
  return (window.__AL && window.__AL.config) || {};
}

export async function refreshSession() {
  try {
    const data = await get('/auth/me');
    window.__AL.user = data.user;
    clearBootCache(); // identity may have changed: drop cached config/notices
    return data.user;
  } catch {
    return null;
  }
}

export async function updateNoticeBadge() {
  const badge = $('#notice-badge');
  if (!badge) return;
  let data = cacheGet('notices', CACHE_TTL.notices);
  if (!data) {
    try {
      data = await get('/notices');
      cachePut('notices', data);
    } catch {
      return; /* badge is decorative */
    }
  }
  try {
    const items = data.notices || [];
    let unseen = 0;
    const seen = JSON.parse(localStorage.getItem('al_notices_seen') || '[]');
    for (const n of items) {
      if (n.acked) continue;
      if (!currentUser() && seen.includes(n.id)) continue;
      unseen += 1;
    }
    badge.textContent = String(unseen);
    badge.classList.toggle('hide', unseen === 0);
  } catch {
    /* badge is decorative */
  }
}

export function markNoticesSeen() {
  get('/notices')
    .then((data) => {
      localStorage.setItem('al_notices_seen', JSON.stringify((data.notices || []).map((n) => n.id)));
      updateNoticeBadge();
    })
    .catch(() => {});
}

// ---------------------------------------------------------------------------
// Notice popup (owner rule, 2026-10-30): "the notices section should popup
// once after a new notice is issued for all users and guests". One popup per
// notice - the moment it is SHOWN the notice is acknowledged (server-side for
// accounts, localStorage for guests), so it can never appear twice. It waits
// for the rules dialog and never stacks on top of another modal, and it costs
// no extra request: the notices cache is the same one the nav badge uses.
// ---------------------------------------------------------------------------
export async function maybeNoticePopup(attempt = 0) {
  try {
    window.__AL = window.__AL || {};
    if (window.__AL.noticePopupShown) return;
    // the notices centre shows them anyway; login/register are goal pages
    if (/\/(notices|login|register)(\/|\.html|$)/.test(location.pathname)) return;
    if (document.querySelector('.modal-backdrop')) {
      if (attempt < 30) setTimeout(() => maybeNoticePopup(attempt + 1), 800);
      return;
    }
    let data = cacheGet('notices', CACHE_TTL.notices);
    if (!data) {
      data = await get('/notices');
      cachePut('notices', data);
    }
    const items = data.notices || [];
    const seen = JSON.parse(localStorage.getItem('al_notices_seen') || '[]');
    const unseen = items.filter((n) => (currentUser() ? !n.acked : !seen.includes(n.id)));
    if (!unseen.length) return;
    window.__AL.noticePopupShown = true;

    // Acknowledge immediately: showing it once IS the acknowledgement.
    if (currentUser()) {
      for (const n of unseen) post(`/notices/${n.id}/ack`).catch(() => {});
      for (const n of unseen) n.acked = true;
      cachePut('notices', data);
    } else {
      const merged = Array.from(new Set([...seen, ...unseen.map((n) => n.id)]));
      localStorage.setItem('al_notices_seen', JSON.stringify(merged));
    }

    modal({
      title: unseen.length === 1 ? 'New notice' : `${unseen.length} new notices`,
      body: h('div', {}, ...unseen.map((n) =>
        h('div', { style: 'padding:6px 0' },
          h('strong', {}, n.title),
          h('p', { style: 'white-space:pre-wrap;margin:6px 0 0' }, n.body)))),
      actions: [
        { label: 'Open notices', onClick: () => { location.href = '/notices.html'; } },
        { label: 'Close', class: 'primary' },
      ],
    });
    updateNoticeBadge();
  } catch {
    /* a popup is never critical */
  }
}

function navLink(href, label, { badgeId = null, requires = null, hideWhenLoggedIn = false } = {}) {
  const a = h('a', { href }, label);
  if (badgeId) a.appendChild(h('span', { class: 'badge hide', id: badgeId }, '0'));
  if (requires) a.dataset.requires = requires;
  if (hideWhenLoggedIn) a.dataset.hideLoggedIn = '1';
  return a;
}

function renderNav(config) {
  const host = $('[data-nav]');
  if (!host) return;
  const user = currentUser();
  const name = config.site_name || 'Album Library';

  // ONE search for the whole site (owner rule, 2026-10-30): the header box is
  // the only search - Home and Browse no longer carry their own. The value is
  // read from THIS page's URL only, so a query can never bleed onto a page
  // that has none, and autocomplete is off so the browser never repaints an
  // old query over a fresh page.
  const urlQ = new URLSearchParams(location.search);
  const albumsMode = urlQ.get('albums') === '1';
  const tag = urlQ.get('tag');
  const searchForm = h(
    'form',
    {
      class: 'header-search',
      onsubmit: (e) => {
        e.preventDefault();
        const q = e.target.querySelector('input').value.trim();
        const tag = e.target.querySelector('[name=tag]')?.value.trim() || '';
        // On the All albums page the header searches ALBUMS, so the user
        // stays where they are instead of being thrown back to web results.
        location.href = albumsMode
          ? `/browse.html?albums=1${q ? `&q=${encodeURIComponent(q)}` : ''}${tag ? `&tag=${encodeURIComponent(tag)}` : ''}`
          : `/browse.html${q ? `?q=${encodeURIComponent(q)}` : ''}${tag ? `&tag=${encodeURIComponent(tag)}` : ''}`;
      },
    },
    h('div', { class: 'row', style: 'gap:4px' },
      h('input', { type: 'search', name: 'q', autocomplete: 'off', placeholder: 'Search videos, albums, people...', value: urlQ.get('q') || '' }),
      tag ? h('input', { type: 'search', name: 'tag', autocomplete: 'off', placeholder: 'Filter by tag', value: tag }) : null
    )
  );

  const nav = h(
    'nav',
    { class: 'nav', id: 'main-nav' },
    navLink('/', 'Home'),
    navLink('/browse.html', 'Browse'),
    navLink('/upload.html', 'Upload'),
    navLink('/notices.html', 'Notices', { badgeId: 'notice-badge' }),
    // No dashboard (owner, 2026-10-29): every account goes straight to its
    // own personal folder - the default folder all uploads land in.
    user && user.default_album_link ? navLink(`/album.html?id=${user.default_album_link}`, 'My folder') : null,
    user ? navLink(`/profile.html?u=${encodeURIComponent(user.username)}`, 'Profile') : null,
    user && user.role_level >= 3 ? navLink('/moderation.html', 'Moderation') : null,
    // The read-only user directory (username + rank + last seen) is for
    // everyone the Super Master's rank filter allows - guests included.
    (!user || user.role_level < 3) ? navLink('/moderation.html?tab=users', 'Users') : null,
    user && user.role_level >= 4 ? navLink('/admin.html', 'Admin') : null,
    navLink('/forum.html', 'Forum'),
    !user ? navLink('/login.html', 'Sign in') : null,
    !user ? navLink('/register.html', 'Register') : null
  );

  const menuBtn = h(
    'button',
    {
      class: 'menu-btn',
      type: 'button',
      'aria-label': 'Menu',
      onclick: () => nav.classList.toggle('open'),
    },
    '\u2630'
  );

  const actions = h(
    'div',
    { class: 'header-actions' },
    user
      ? h(
          'button',
          {
            class: 'btn ghost sm',
            type: 'button',
            onclick: async () => {
              try {
                await post('/auth/logout');
              } catch {
                /* ignore */
              }
              clearBootCache();
              location.href = '/';
            },
          },
          'Sign out'
        )
      : h('a', { class: 'btn sm', href: '/login.html' }, 'Sign in')
  );

  const bar = h(
    'div',
    { class: 'bar' },
    h('a', { class: 'brand', href: '/' }, name.split(' ')[0], h('span', {}, name.includes(' ') ? ` ${name.split(' ').slice(1).join(' ')}` : '')),
    searchForm,
    actions,
    menuBtn
  );

  clear(host).appendChild(h('header', { class: 'site-header' }, h('div', { class: 'wrap' }, bar), nav));

  const current = location.pathname.replace(/\.html$/, '') || '/';
  for (const link of nav.querySelectorAll('a')) {
    const href = link.getAttribute('href').replace(/\.html$/, '');
    if (href === current) link.classList.add('active');
  }
}

function renderFooter(config) {
  const host = $('[data-footer]');
  if (!host) return;
  clear(host).appendChild(
    h(
      'footer',
      { class: 'site-footer' },
      h(
        'div',
        { class: 'wrap row between' },
        h('span', {}, `${config.site_name || 'Album Library'} - videos are stored and streamed by the external provider AnonMP4.`),
        h(
          'span',
          {},
          h('a', { href: '/notices.html' }, 'Notices'),
          ' · ',
          h('a', { href: '/browse.html' }, 'Browse'),
          ' · ',
          h('a', { href: '/copyright.html' }, 'Copyright')
        )
      )
    )
  );
}

function renderMaintenance(config, message = null) {
  const box = h('div', { id: 'maintenance' });
  box.appendChild(
    h(
      'div',
      {},
      h('h1', {}, config.site_name || 'Album Library'),
      h('p', { class: 'muted' }, message || 'The site is being initialised. Registration, uploads and normal operation are disabled until setup finishes.'),
      h('div', { class: 'spinner mt' })
    )
  );
  document.body.appendChild(box);
}

// ---------------- owner announcement banner ----------------
function renderAnnouncement(config) {
  const text = String(config.announcement || '').trim();
  if (!text) return;
  const bar = h('div', { class: 'site-announcement' }, h('div', { class: 'wrap' }, text));
  const header = document.querySelector('.site-header');
  if (header && header.parentNode) header.parentNode.insertBefore(bar, header);
  else document.body.insertBefore(bar, document.body.firstChild);
}

// ---------------- guest viewing off ----------------
function renderGuestViewingOff(config) {
  const card = h(
    'section',
    { class: 'card' },
    h('h1', {}, 'Sign in to see this site'),
    h('p', { class: 'muted' },
      'Browsing is turned off for visitors right now. Accounts can still sign in - albums, uploads and sharing all keep working.'),
    h('div', { class: 'row mt' },
      h('a', { class: 'btn', href: `/login.html?next=${encodeURIComponent(location.pathname + location.search)}` }, 'Sign in'),
      h('a', { class: 'btn secondary', href: '/register.html' }, 'Create account'))
  );
  const view = document.getElementById('view');
  if (view) clear(view).appendChild(card);
  else document.body.appendChild(h('div', { class: 'wrap', style: 'padding:24px 0' }, card));
}

// ---------------- forced password change ----------------
/** Full-screen takeover: no page works until the password is changed. */
function showForcedPasswordChange(viewer) {
  if (document.getElementById('force-pw')) return;
  const cur = h('input', { type: 'password', autocomplete: 'current-password', required: true });
  const nw = h('input', { type: 'password', autocomplete: 'new-password', required: true });
  const cf = h('input', { type: 'password', autocomplete: 'new-password', required: true });
  const err = h('div');
  const form = h('form', {
    class: 'card',
    style: 'width:100%;max-width:430px',
    onsubmit: async (e) => {
      e.preventDefault();
      clear(err);
      try {
        await post('/auth/password', {
          current_password: cur.value,
          new_password: nw.value,
          confirm: cf.value,
        });
        clearBootCache();
        toast('Password changed - welcome in.', 'success');
        setTimeout(() => location.reload(), 600);
      } catch (ex) {
        err.appendChild(h('div', { class: 'alert error' }, ex && ex.message ? ex.message : 'Could not change the password.'));
      }
    },
  },
  h('h2', { style: 'margin-top:0' }, 'Change your password to continue'),
  h('p', { class: 'muted', style: 'font-size:.88rem' },
    `Hi ${viewer.username} - administration has required a password change for this account. Nothing else works until it is done.`),
  h('label', {}, 'Current password'), cur,
  h('label', {}, 'New password (8-12 letters/digits, with # or @)'), nw,
  h('label', {}, 'Repeat the new password'), cf,
  err,
  h('div', { class: 'row mt', style: 'gap:8px' },
    h('button', { class: 'btn', type: 'submit' }, 'Set new password'),
    h('button', {
      class: 'btn ghost', type: 'button',
      onclick: async () => {
        try { await post('/auth/logout', {}); } catch { /* already out */ }
        clearBootCache();
        location.href = '/login.html';
      },
    }, 'Sign out instead')));

  document.body.appendChild(
    h('div', {
      id: 'force-pw',
      style: 'position:fixed;inset:0;z-index:9999;background:#0a0e14;display:flex;align-items:center;justify-content:center;padding:16px;overflow:auto',
    }, form)
  );
}

// ---------------- rules modal ----------------
async function maybeShowRules(config) {
  const fab = h('button', { id: 'rules-fab', type: 'button' }, 'Rules');
  fab.addEventListener('click', () => showRules(true));
  document.body.appendChild(fab);

  // Quota saving: the ack state now travels inside GET /config
  // (rules_acked_version for accounts, localStorage for guests), so an
  // already-acknowledged visit costs ZERO extra requests. The rules text is
  // only downloaded when the modal actually has to open (or the fab is hit).
  const version = Number(config.rules_version || 1);
  const forGuest = !currentUser();
  const acked = forGuest
    ? localStorage.getItem(`al_rules_v${version}`) === '1'
    : Number(config.rules_acked_version || 0) >= version;
  window.__AL.rules = { version, body: '' };
  if (acked) return;
  try {
    const data = await get('/rules');
    window.__AL.rules = { version: data.version, body: data.body };
    const ackedNow = forGuest
      ? localStorage.getItem(`al_rules_v${data.version}`) === '1'
      : Boolean(data.acked);
    if (!ackedNow) showRules(false);
  } catch {
    /* the modal simply will not open; the fab still retries */
  }
}

export async function showRules(editable) {
  // Body arrives lazily now (see maybeShowRules): fetch it if we do not have it.
  if (!window.__AL.rules || !window.__AL.rules.body) {
    try {
      const data = await get('/rules');
      window.__AL.rules = { version: data.version, body: data.body };
    } catch {
      /* fall through with whatever we have */
    }
  }
  const rules = window.__AL.rules || { version: 1, body: '' };
  const agree = async () => {
    localStorage.setItem(`al_rules_v${rules.version}`, '1');
    if (currentUser()) {
      try {
        await post('/rules/ack', { version: rules.version });
      } catch {
        /* ignore */
      }
    }
    box.close();
    toast('Thank you - rules acknowledged.', 'success');
  };
  const box = modal({
    title: `Site rules (version ${rules.version})`,
    body: h(
      'div',
      {},
      h('p', { style: 'white-space:pre-wrap' }, rules.body || 'No rules text has been published yet.'),
      h('p', { class: 'muted' }, 'You must accept these rules before using the site. This is stored locally for guests and on the server for accounts - it is not a login.')
    ),
    actions: editable
      ? [{ label: 'I have read and agree', class: 'success', closeOnClick: false, onClick: agree }]
      : [{ label: 'I have read and agree', class: 'success', closeOnClick: false, onClick: agree }],
  });
}

// ---------------- shared page utilities ----------------
export async function requireLogin(path = '/login.html') {
  const user = currentUser();
  if (!user) {
    location.href = `${path}?next=${encodeURIComponent(location.pathname + location.search)}`;
    return false;
  }
  return true;
}

export function renderError(err, host) {
  const message = err instanceof ApiError ? err.message : 'Something went wrong.';
  clear(host).appendChild(state(message, { big: '!' }));
}

export { modal, toast };