// config.js - the single place where site-wide constants live.

/**
 * SITE_NAME - change the site name here and nowhere else.
 * It is shown in the header, the page titles, the rules modal and exports.
 */
export const SITE_NAME = 'Album Library';

// Five-level hierarchy. Never change the number of levels.
export const ROLE = {
  GUEST: 0,
  NEWBIE: 1,
  MEMBER: 2,
  MASTER: 3,
  SUPER_MASTER: 4,
};

export const ROLE_NAME = {
  0: 'Guest',
  1: 'Newbie',
  2: 'Member',
  3: 'Master',
  4: 'Super Master',
};

// Owner-renamed ranks (Settings → Ranks). The `rank_names` setting holds a
// JSON object like {"3":"Curator"}; empty/missing/corrupt = built-in names.
export function rankNameMap(settings) {
  const map = { ...ROLE_NAME };
  try {
    const raw = settings && settings.rank_names;
    if (raw) {
      const parsed = JSON.parse(raw);
      for (const lvl of [0, 1, 2, 3, 4]) {
        const name = parsed && parsed[lvl] != null ? String(parsed[lvl]).trim().slice(0, 24) : '';
        if (name) map[lvl] = name;
      }
    }
  } catch {
    /* corrupt override: keep built-in names */
  }
  return map;
}

// Which ranks may SEE the user directory (`directory_view_ranks`, e.g.
// "0,2,3,4" hides it from rank 1). Empty/broken = everyone.
export function directoryRankSet(settings) {
  const set = new Set(
    String((settings && settings.directory_view_ranks) || '')
      .split(',')
      .map((n) => n.trim())
      // drop empty pieces first: Number('') is 0, which would otherwise turn
      // an empty setting into "guests only" instead of "everyone".
      .filter((n) => n !== '')
      .map(Number)
      .filter((n) => Number.isInteger(n) && n >= 0 && n <= 4)
  );
  if (!set.size) [0, 1, 2, 3, 4].forEach((n) => set.add(n));
  return set;
}

// Per-rank DAILY upload budget (owner, 2026-10-31: "per hour different for
// each rank with option for infinite" - the hourly twin is upload_rate_*).
// 0 = unlimited, blank = the legacy guest/user daily number, nothing set at
// all = the built-in 20/day.
const UPLOAD_DAILY_KEYS = {
  4: 'upload_daily_super',
  3: 'upload_daily_master',
  2: 'upload_daily_member',
  1: 'upload_daily_newbie',
};

export function dailyUploadLimitFor(settings, role, isUser) {
  const s = settings || {};
  const toLimit = (raw) => {
    if (raw === null || raw === undefined || raw === '') return undefined;
    const n = Number(raw);
    if (!Number.isFinite(n) || n < 0) return undefined;
    return Math.floor(n); // 0 = unlimited
  };
  const perRank = isUser
    ? toLimit(s[UPLOAD_DAILY_KEYS[role]])
    : toLimit(s.upload_daily_guest);
  if (perRank !== undefined) return perRank;
  const legacy = isUser
    ? toLimit(s.user_daily_uploads)
    : toLimit(s.guest_daily_uploads);
  if (legacy !== undefined) return legacy;
  return 20;
}

// Provider defaults (Phase 0: docs VERIFIED, upload host configurable).
// VERIFIED 2026-10-27: https://anonmp4api.xyz/upload (the apex) REFUSES
// connections - that is what made uploads stall and fail halfway - while
// https://www.anonmp4api.xyz/upload answered and completed a real test upload.
// If uploads fail on the live site, change ONE line here (or the Pages var).
export const PROVIDER_DEFAULT_UPLOAD_URL = 'https://www.anonmp4api.xyz/upload';
export const PROVIDER_DEFAULT_DOCS_URL = 'https://anonmp4.to/api-docs';
export const PROVIDER_ALT_UPLOAD_URL = 'https://anonmp4api.xyz/upload';

// VERIFIED 2026-10-27: the direct /upload host sits behind Cloudflare's
// 100 MB request cap, so any file over ~100 MB is answered with a bare
// Cloudflare 413 HTML page (no CORS headers -> the browser can only report a
// network error at ~96%). The provider's own site avoids this with a chunked
// upload: POST /get-upload-node -> 2 MB chunks -> /get-video-node, all on
// this host. Those two endpoints exist ONLY on anonmp4.to.
export const PROVIDER_DEFAULT_NODE_URL = 'https://anonmp4.to';

// PBKDF2 iterations for ordinary accounts.
// Phase 0 measurement: 60000 ~= 7 ms of CPU, inside the 10 ms free-plan budget.
// Verification accepts ANY iteration count read from the stored string, so the
// owner's 100000-iteration Super Master hash still verifies.
export const PBKDF2_ITERATIONS = 60000;
export const PBKDF2_MAX_ITERATIONS = 100000; // workerd cap reported by the community

// Sessions (server-side, in D1).
export const SESSION_COOKIE = 'al_sid';
export const GUEST_COOKIE = 'al_guest';
export const CSRF_COOKIE = 'al_csrf';
export const SESSION_IDLE_SECONDS = 60 * 60 * 12; // 12 h idle
export const SESSION_ABSOLUTE_SECONDS = 60 * 60 * 24 * 30; // 30 days absolute
export const GUEST_IDLE_SECONDS = 60 * 60 * 24 * 30;

// Upload limits enforced on the server as well as in the browser.
export const LIMITS = {
  username: { min: 4, max: 12 },
  password: { min: 8, max: 12 },
  albumName: { min: 1, max: 60 },
  albumDescription: { max: 300 },
  title: { min: 1, max: 120 },
  note: { max: 300 },
  pageSize: 24,
  maxPageSize: 60,
  uploadsPerPage: 20,
};

// Abuse controls (free, no Turnstile, no dashboard step).
export const RATE = {
  login: { limit: 8, window: 300, block: 900 },
  loginStrict: { limit: 5, window: 300, block: 3600 }, // Super Master path
  register: { limit: 5, window: 3600, block: 3600 },
  reveal: { limit: 10, window: 3600, block: 3600 },
  revealBulk: { limit: 6, window: 3600, block: 3600 }, // "show all passwords" page
  search: { limit: 60, window: 60, block: 60 },
  uploadRecord: { limit: 60, window: 3600, block: 600 },
  remoteUpload: { limit: 10, window: 3600, block: 3600 }, // "paste a link" proxy
  // Chunked-upload node hand-out / info. This used to be 60/h shared by BOTH
  // the node call and node-info, i.e. only 30 finished files per hour - real
  // batch uploaders (TractorBoy80, 2026-10-30) burned it and got a silent 429
  // block mid-batch. The client now merges node-info into /uploads/record
  // (1 consume per file), so signed-in accounts get 200 files/hour. Guests are
  // per-IP and keep the tighter 60/h.
  uploadNode: { limit: 200, window: 3600, block: 600 },
  uploadNodeGuest: { limit: 60, window: 3600, block: 600 },
  report: { limit: 10, window: 3600, block: 3600 },
  // Owner rule (2026-10-29): one share link per upload batch, so the old 20/h
  // ceiling was in the way. Very big now (1000/hour per creator) - it only
  // exists to stop a runaway script from flooding D1 with rows.
  shareCreate: { limit: 1000, window: 3600, block: 300 },
  passwordRequest: { limit: 3, window: 3600, block: 3600 },
  changePassword: { limit: 5, window: 3600, block: 1800 },
  selfDelete: { limit: 3, window: 3600, block: 3600 }, // deleting your own account
  track: { limit: 60, window: 60, block: 60 }, // watch/download counters
  directory: { limit: 40, window: 60, block: 60 }, // user-directory paging (quota guard)
};

export function providerUploadUrl(env) {
  return (env && env.PROVIDER_UPLOAD_URL) || PROVIDER_DEFAULT_UPLOAD_URL;
}

export function providerDocsUrl(env) {
  return (env && env.PROVIDER_DOCS_URL) || PROVIDER_DEFAULT_DOCS_URL;
}

/** Base of the chunked-upload endpoints (/get-upload-node, /get-video-node). */
export function providerNodeUrl(env) {
  return (env && env.PROVIDER_NODE_URL) || PROVIDER_DEFAULT_NODE_URL;
}

/** Origin allow-list used for the Content-Security-Policy connect-src/media-src. */
export function providerOrigins(env) {
  const list = new Set([
    'https://anonmp4.to',
    'https://www.anonmp4.to',
    'https://anonmp4.art',
    'https://cdn.anonmp4.to',
    // chunk receivers are handed out per upload on random subdomains
    // (e.g. anonmp4-egde-9991.kristianson32d593.workers.dev)
    'https://*.workers.dev',
    // 2026-11-27: the chunk receivers moved to their own DNS zones and are
    // named per upload (node.kry0.space, edge-1.kry0.space, previously
    // node-est.fr0st.space). The browser POSTs 2 MB pieces straight to that
    // host, so every zone the provider has used must be allowed or the upload
    // dies with "Refused to connect" before a single byte is sent.
    'https://*.kry0.space',
    'https://*.fr0st.space',
    // Gofile: the browser uploads straight to upload.gofile.io and the video
    // page links to the file host Gofile names in `servers`. Without these two
    // entries the Content-Security-Policy silently blocks the only upload
    // server that still works, and every upload fails.
    'https://upload.gofile.io',
    'https://*.gofile.io',
    // Catbox: the file is streamed through our own Worker, so the browser can
    // still need the host for a playback fallback link.
    'https://catbox.moe',
    'https://files.catbox.moe',
    // Mixdrop: relay uploads pass through this Worker, but the embed iframe
    // (domain.co/e/<fileref>) needs to be reachable from the video page.
    'https://*.mixdrop.ag',
    'https://*.mixdrop.co',
    'https://domain.co',
    // Netu: relay uploads pass through this Worker, but the video_link targets
    // waaw.to / hqq.tv style hosts that the player must be allowed to reach.
    'https://*.netu.tv',
    'https://*.waaw.to',
    'https://*.hqq.tv',
  ]);
  for (const url of [providerUploadUrl(env), PROVIDER_ALT_UPLOAD_URL, providerDocsUrl(env)]) {
    try {
      list.add(new URL(url).origin);
    } catch {
      /* ignore malformed override */
    }
  }
  return [...list];
}