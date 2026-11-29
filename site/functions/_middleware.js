// functions/_middleware.js - runs before every request (static assets and API).
// Responsibilities: security headers, request context, the initialisation gate
// (maintenance mode), the daily-usage guard (D1 free-tier read quota), a tiny
// public-response cache, lazy housekeeping and the CSRF cookie.

import { parseCookies, clientIp, apiError } from './_lib/http.js';
import { ipHash } from './_lib/crypto.js';
import { ensureCsrfCookie } from './_lib/auth.js';
import { getSettings } from './_lib/db.js';
import { maybeCleanup } from './_lib/ratelimit.js';
import { securityHeaders, withHeaders } from './_lib/security.js';
import { injectShareMeta } from './_lib/seo.js';
import { SESSION_COOKIE, GUEST_COOKIE } from './_lib/config.js';

// ---------------------------------------------------------------------------
// Daily-usage guard (owner, 2026-10-31: "if a D1 error says the daily limit
// was reached, return a clear 'temporarily over capacity' page instead of a
// raw error"). The free plan hard-stops ALL D1 reads at midnight UTC; before
// this guard the API answered a bare Cloudflare 1101 page.
const QUOTA_RE = /daily row read limit|exceeded D1/i;

function isDailyQuotaError(err) {
  const msg = err && err.message ? String(err.message) : '';
  return msg.includes('D1_ERROR') && QUOTA_RE.test(msg);
}

function secondsUntilUtcMidnight() {
  const now = Date.now();
  const d = new Date(now);
  const next = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1);
  return Math.max(60, Math.ceil((next - now) / 1000));
}

const CAPACITY_HTML = (retry) =>
  '<!doctype html><html lang="en"><head><meta charset="utf-8">' +
  '<meta name="viewport" content="width=device-width, initial-scale=1">' +
  '<title>Over capacity - Album Library</title>' +
  '<style>body{font-family:system-ui,sans-serif;background:#12141c;color:#e7e9f0;' +
  'display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0}' +
  'main{max-width:32rem;padding:2rem;text-align:center}a{color:#8ab4ff}</style></head>' +
  '<body><main><h1>Temporarily over capacity</h1>' +
  "<p>Today's free-database allowance has been used up. Everything comes back " +
  'automatically at <b>midnight UTC (05:30 India time)</b>.</p>' +
  `<p><a href="/">Try again</a> in about ${Math.ceil(retry / 60)} minute(s).</p>` +
  '</main></body></html>';

function overCapacityResponse(html = false) {
  const retry = secondsUntilUtcMidnight();
  if (html) {
    return new Response(CAPACITY_HTML(retry), {
      status: 503,
      headers: {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store',
        'retry-after': String(retry),
      },
    });
  }
  return new Response(
    JSON.stringify({
      ok: false,
      error: {
        code: 'over_capacity',
        message:
          "The site is temporarily over capacity - today's free-database allowance has been used up. Please try again after midnight UTC (05:30 India time).",
      },
      retry_after: retry,
    }),
    {
      status: 503,
      headers: {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
        'retry-after': String(retry),
      },
    }
  );
}

// ---------------------------------------------------------------------------
// Public response cache (owner, 2026-10-31: "cache public pages for 30 to 120
// seconds, keyed per URL, never for logged-in or permission-dependent
// responses"). Anonymous GETs are answered from a per-URL snapshot for 60 s.
// A request carrying a session or guest cookie is NEVER cached and never
// reads the cache, so a logged-in answer can never leak into another viewer's
// page. The test harness clears this before every request.
const publicCache = new Map(); // url -> { at, status, ct, body }
const PUBLIC_CACHE_TTL_MS = 60000;
const PUBLIC_CACHE_MAX = 400;

// Lazy housekeeping used to cost one D1 row read on EVERY uncached API
// request (the cleanup marker). An isolate now asks at most once every five
// minutes; the hourly check itself still lives in ratelimit.maybeCleanup.
const CLEANUP_CHECK_MS = 5 * 60 * 1000;
let lastCleanupTick = 0;

export function clearPublicResponseCache() {
  publicCache.clear();
}

function publicCacheKey(request, url, cookies) {
  if (request.method !== 'GET') return null;
  if (!url.pathname.startsWith('/api/')) return null;
  if (cookies[SESSION_COOKIE] || cookies[GUEST_COOKIE]) return null;
  return url.pathname + url.search;
}

export async function onRequest(context) {
  const { request, env } = context;
  const url = new URL(request.url);

  context.data = context.data || {};
  const data = context.data;
  data.env = env;
  data.db = env.DB;
  data.url = url;
  data.ip = clientIp(request);
  data.ipHash = await ipHash(data.ip, env.SESSION_SECRET);
  data.cookies = parseCookies(request);

  let response;

  if (url.pathname.startsWith('/api/')) {
    const cacheKey = publicCacheKey(request, url, data.cookies);
    let cached = null;
    if (cacheKey) {
      const hit = publicCache.get(cacheKey);
      if (hit && Date.now() - hit.at < PUBLIC_CACHE_TTL_MS) cached = hit;
      else if (hit) publicCache.delete(cacheKey);
    }
    if (cached) {
      response = new Response(cached.body, {
        status: cached.status,
        headers: { 'content-type': cached.ct, 'x-public-cache': 'hit' },
      });
    } else {
      try {
        // One cached multi-key read instead of a separate query per request.
        const core = await getSettings(env.DB, ['initialized', 'maintenance_message']);
        const initialized = core.initialized === '1';
        const allowedWhileMaintenance =
          url.pathname === '/api/config' || url.pathname === '/api/health';

        if (!initialized && !allowedWhileMaintenance) {
          const message = core.maintenance_message ||
            'The site is being initialised. Please try again shortly.';
          response = apiError(503, 'maintenance', message);
          response.headers.set('retry-after', '300');
        } else {
          response = await context.next();
          // lazy housekeeping: hourly inside D1, once every 5 minutes per isolate
          const tick = Date.now();
          if (tick - lastCleanupTick > CLEANUP_CHECK_MS) {
            lastCleanupTick = tick;
            context.waitUntil(maybeCleanup(env.DB));
          }
        }
      } catch (err) {
        if (!isDailyQuotaError(err)) throw err;
        response = overCapacityResponse(false);
      }
      // Remember an anonymous 200 JSON answer for a minute (owner rule above).
      if (cacheKey && response.status === 200 && !response.headers.get('set-cookie')) {
        const ct = response.headers.get('content-type') || '';
        if (ct.includes('application/json')) {
          const body = await response.clone().text();
          if (publicCache.size >= PUBLIC_CACHE_MAX) publicCache.clear();
          publicCache.set(cacheKey, { at: Date.now(), status: response.status, ct, body });
        }
      }
    }
  } else {
    try {
      response = await context.next();
    } catch (err) {
      if (!isDailyQuotaError(err)) throw err;
      response = overCapacityResponse(true);
    }
    // Link previews: crawlers never run our JS, so the folder/video name is
    // injected server-side into the static head (owner rule, 2026-10-30).
    response = await injectShareMeta(response, url, env, context.request);
  }

  response = securityHeaders(response, env);

  const csrfLine = ensureCsrfCookie(data.cookies);
  if (csrfLine) {
    response = withHeaders(response, (h) => h.append('set-cookie', csrfLine));
  }
  return response;
}
