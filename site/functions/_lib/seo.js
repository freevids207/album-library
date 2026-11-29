// functions/_lib/seo.js - dynamic link previews (owner, 2026-10-30).
//
// "when sharing links for our albums on other sites it just shows
// albums - Album Library so work on that to show the folder name".
//
// The pages are static HTML with a generic <title>, and link-preview crawlers
// (WhatsApp, Discord, Telegram, X, Slack...) never run our JS - so the real
// name has to be injected SERVER-SIDE. Only the four shareable pages are
// touched, only for visible content: a private folder or a hidden/restricted
// video never leaks through a preview card.

import { getSettings } from './db.js';
import { sha256Hex } from './crypto.js';

// Both spellings are canonical: Pages serves /album.html and /album (dev
// even 308-redirects the first to the second), so the extension is stripped
// before matching.
const SHAREABLE = new Set(['/album', '/video', '/share', '/profile']);

// Only link-preview fetchers read og:description/og:image - a human never
// sees those tags. albumMeta()'s COUNT + poster queries scan the folder's
// whole video set (~900 rows for the biggest folders) and were burning
// ~1.4M rows of the D1 daily quota on ordinary page loads (2026-10-31), so
// they run for crawlers alone. Browsers below never match this pattern.
const CRAWLER_RE =
  /bot|crawl|spider|slurp|preview|whatsapp|facebookexternalhit|facebot|twitterbot|discord|telegram|slackbot|linkedinbot|pinterest|redditbot|vkshare|skypeuripreview|embed|monitor|headless|lighthouse|curl|wget|python|aiohttp|libwww|go-http-client|okhttp|java\/|node-fetch|archive|zoominfo|bitly/i;

const esc = (s) =>
  String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');

async function albumMeta(db, token, crawler = false) {
  // Hashed links (2026-10-30): the URL carries the folder's link token, never
  // its row number - previews resolve the token exactly like the pages do.
  const a = await db
    .prepare('SELECT id, name, description, visibility, is_batch FROM albums WHERE link_token = ?')
    .bind(token)
    .first();
  if (!a) return null;
  // Private folders and temporary batch folders never leak through a card.  if (a.visibility === 'private' || a.is_batch) return null;
  // D1 quota fix (2026-10-31): the COUNT and the poster below are only ever
  // read by link-preview crawlers (og:description / og:image). Humans still
  // get the real <title> from the album row above - one cheap query.
  let n = 0;
  let pic = null;
  if (crawler) {
    const cnt = await db
      .prepare("SELECT COUNT(*) AS n FROM videos WHERE album_id = ? AND status = 'active'")
      .bind(a.id)
      .first();
    n = cnt ? cnt.n : 0;
    pic = await db
      .prepare(
        `SELECT thumbnail_url FROM videos
         WHERE album_id = ? AND status = 'active'
           AND thumbnail_url IS NOT NULL AND thumbnail_url NOT LIKE '%processing%'
           ORDER BY id DESC LIMIT 1`
      )
      .bind(a.id)
      .first();
  }
  return {
    title: a.name,
    description:
      a.description ||
      (crawler
        ? `${n} video${n === 1 ? '' : 's'} in this folder - Album Library`
        : 'Folder on Album Library.'),
    image: pic ? pic.thumbnail_url : null,
  };
}

async function videoMeta(db, token) {
  const v = await db
    .prepare(
      `SELECT v.title, v.thumbnail_url, al.visibility AS album_visibility
       FROM videos v LEFT JOIN albums al ON al.id = v.album_id
       WHERE v.link_token = ? AND v.status = 'active'
         AND v.is_hidden = 0 AND v.pending_approval = 0 AND v.min_role_level = 0
         AND (al.visibility IN ('public','unlisted') OR al.visibility IS NULL)`
    )
    .bind(token)
    .first();
  if (!v) return null;
  const image =
    v.thumbnail_url && !/processing\.(png|jpe?g|webp)([?#]|$)/i.test(v.thumbnail_url)
      ? v.thumbnail_url
      : null;
  return {
    title: v.title,
    description: 'Watch this video on Album Library.',
    image,
  };
}

async function shareMeta(db, token) {
  if (!token) return null;
  const row = await db
    .prepare('SELECT name, expires_at, revoked_at FROM shares WHERE token_hash = ?')
    .bind(await sha256Hex(token))
    .first();
  if (!row) return null;
  const expired = Boolean(row.revoked_at) || Date.parse(row.expires_at) <= Date.now();
  return {
    title: row.name || 'Shared collection',
    description: expired
      ? 'This link has expired - the videos are still on Album Library.'
      : 'Shared collection - Album Library.',
    image: null,
  };
}

async function profileMeta(db, username) {
  if (!username) return null;
  const u = await db
    .prepare('SELECT username FROM users WHERE normalized_username = ? AND is_hidden = 0')
    .bind(String(username).toLowerCase())
    .first();
  if (!u) return null;
  // Only the name - and it is already in the URL, so nothing new leaks.
  return { title: u.username, description: 'Profile on Album Library.', image: null };
}

async function lookupMeta(url, env, crawler = false) {
  const page = url.pathname.replace(/\.html$/, '');
  if (page === '/album') {
    const token = url.searchParams.get('id') || '';
    return /^[0-9a-f]{20}$/.test(token) ? albumMeta(env.DB, token, crawler) : null;
  }
  if (page === '/video') {
    const token = url.searchParams.get('id') || '';
    return /^[0-9a-f]{20}$/.test(token) ? videoMeta(env.DB, token) : null;
  }
  if (page === '/share') {
    return shareMeta(env.DB, url.searchParams.get('t') || '');
  }
  if (page === '/profile') {
    return profileMeta(env.DB, url.searchParams.get('u') || '');
  }
  return null;
}

/** Rewrite the static head of a shareable page. Never throws: any problem
 *  returns the original response untouched. */
export async function injectShareMeta(response, url, env, request = null) {
  try {
    if (response.status !== 200) return response;
    const ct = response.headers.get('content-type') || '';
    if (!ct.includes('text/html')) return response;
    if (!SHAREABLE.has(url.pathname.replace(/\.html$/, ''))) return response;

    const ua = (request && request.headers.get('user-agent')) || '';
    const meta = await lookupMeta(url, env, CRAWLER_RE.test(ua));
    if (!meta || !meta.title) return response;

    const core = await getSettings(env.DB, ['site_name']);
    const siteName = core.site_name || 'Album Library';
    const fullTitle = `${meta.title} - ${siteName}`;
    const description = meta.description || siteName;

    const html = await response.text();
    const tags = [
      `<meta property="og:type" content="website">`,
      `<meta property="og:site_name" content="${esc(siteName)}">`,
      `<meta property="og:title" content="${esc(fullTitle)}">`,
      `<meta property="og:description" content="${esc(description)}">`,
      `<meta property="og:url" content="${esc(url.href)}">`,
      meta.image ? `<meta property="og:image" content="${esc(meta.image)}">` : null,
      `<meta name="twitter:card" content="${meta.image ? 'summary_large_image' : 'summary'}">`,
      `<meta name="twitter:title" content="${esc(fullTitle)}">`,
      `<meta name="twitter:description" content="${esc(description)}">`,
      meta.image ? `<meta name="twitter:image" content="${esc(meta.image)}">` : null,
    ]
      .filter(Boolean)
      .join('\n    ');

    let out = html.replace(/<title>[^<]*<\/title>/, `<title>${esc(fullTitle)}</title>`);
    if (out.includes('</head>')) out = out.replace('</head>', `    ${tags}\n</head>`);

    const headers = new Headers(response.headers);
    headers.delete('etag');
    headers.delete('content-length');
    headers.delete('content-encoding');
    return new Response(out, { status: response.status, statusText: response.statusText, headers });
  } catch {
    return response;
  }
}
