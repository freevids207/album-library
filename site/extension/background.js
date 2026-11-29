// background.js - Album Library Player (LOCAL TEST BUILD - never publish).
//
// Three jobs:
//   1. COOKIE BRIDGE (the "invalid token" fix): Anon's embed player POSTs
//      /video-api with credentials:'same-origin', but inside a cross-site
//      iframe the session cookie is third-party and blocked by the browser
//      -> "Forbidden: Playback ticket already used or invalid session."
//      We read the anonmp4.art cookies with chrome.cookies (allowed) and
//      inject them into every request to anonmp4.art via a declarativeNetRequest
//      modifyHeaders rule - the browser never gets to block a header we set.
//      Re-synced on every cookie change.
//   2. RESOLVE (v2): resolution runs INSIDE A TOP-LEVEL PROVIDER TAB
//      (chrome.scripting.executeScript), NOT in the service worker. The old
//      SW-context resolve is the ROOT CAUSE of both "download forbidden" and
//      dead hover-thumbs: a service-worker fetch to anonmp4.art carries no
//      first-party session (DNR header injection governs page requests, not
//      the SW's own fetches), and the playback ticket is ONE-SHOT, so the
//      /video-api exchange always failed. A real first-party tab has a real
//      session cookie, so the exchange succeeds there and returns genuine
//      MP4/HLS URLs + sprite + duration, which we cache here.
//   3. DOWNLOAD QUEUE: first-come-first-served, one at a time (owner rule:
//      "resolve all the requests like in a queue first come first serve").
//      Direct URLs -> chrome.downloads with the provider Referer (no blob
//      crosses the extension's pipes). HLS -> stitch.js assembles segments,
//      then save through an INVISIBLE offscreen document (Chromium) or the
//      window event page (Firefox) - never a visible tab (v7).
//   4. NOTHING VISIBLE (v7, owner: "it is opening a tab in the background and
//      then closing it"): resolving and saving both run in containers that
//      never reach the tab strip - a minimized unfocused window for the one
//      provider page the ticket exchange needs, an offscreen document for the
//      blob: URL - so a download never rearranges the owner's tabs.

/* global chrome, browser, ALBStitch */

const api = typeof browser !== 'undefined' && browser.runtime ? browser : chrome;

// stitch.js powers the HLS download path. The Firefox manifest loads it via
// background.scripts; Chromium's MV3 background is a SINGLE service worker, so
// pull it in here (guarded: never double-load, skipped where importScripts
// does not exist - Firefox's event page is a window context, not a worker).
// Without this line every download failed with "ALBStitch is not defined"
// because download:[] is usually empty and the HLS branch is the only path.
try {
  if (typeof ALBStitch === 'undefined' && typeof importScripts === 'function') importScripts('stitch.js');
} catch (_) { /* runJob surfaces the missing-global error if this fails */ }

const ANON_DOMAIN = 'anonmp4.art';
const DNR_RULE_ID = 9001;
const REDIR_RULE_ID = 9002;
const REDIR_MAIN_ID = 9003;
const SEG_RULE_ID = 9005; // headers for the third-party segment CDNs

/**
 * HLS segments are served by third-party CDNs (e.g. node-11.v01d.lol) that
 * answer 403 to a bare request - that killed whole downloads with
 * "segment HTTP 403". Header injection DOES reach the extension's own fetches
 * (measured with an echo endpoint), so this rule adds the provider Referer (and
 * the session cookie) for the domains a download actually touches. Scoped by
 * `requestDomains`, never browser-wide, and `tabIds` is deliberately NOT used:
 * Chromium rejects that condition for dynamic rules (see syncCookieRule).
 */
async function syncSegmentRule(hosts) {
  const domains = [];
  for (const h of hosts || []) {
    const parts = String(h || '').split('.').filter(Boolean);
    const reg = parts.length > 2 ? parts.slice(-2).join('.') : parts.join('.');
    if (!reg || reg.endsWith(ANON_DOMAIN)) continue;
    if (!domains.includes(reg)) domains.push(reg);
  }
  if (!domains.length) return;
  const value = await cookieHeader();
  const headers = [{ header: 'Referer', operation: 'set', value: 'https://' + ANON_DOMAIN + '/' }];
  if (value) headers.push({ header: 'Cookie', operation: 'set', value });
  try {
    await api.declarativeNetRequest.updateDynamicRules({
      removeRuleIds: [SEG_RULE_ID],
      addRules: [{
        id: SEG_RULE_ID,
        priority: 40,
        action: { type: 'modifyHeaders', requestHeaders: headers },
        condition: { requestDomains: domains.slice(0, 20), resourceTypes: ['xmlhttprequest', 'other', 'media'] },
      }],
    });
  } catch (e) {
    console.warn('[ALP] segment header rule failed', e);
  }
}

/** Host of a URL ('' when it does not parse). */
function hostOf(url) {
  try { return new URL(url).host; } catch (_) { return ''; }
}
const HAS_WINDOW = typeof window !== 'undefined' && typeof document !== 'undefined'; // Firefox event page

// ---------------------------------------------------------------------------
// 1. Cookie bridge (DNR)
// ---------------------------------------------------------------------------

/** Build "a=1; b=2" from all cookies we can see for the provider domain. */
async function cookieHeader() {
  try {
    const cookies = await api.cookies.getAll({ domain: ANON_DOMAIN });
    if (!cookies.length) return '';
    return cookies.map((c) => `${c.name}=${c.value}`).join('; ');
  } catch (_) {
    return '';
  }
}

let syncTimer = 0;
async function syncCookieRule() {
  const value = await cookieHeader();
  const rule = {
    id: DNR_RULE_ID,
    priority: 1,
    action: {
      type: 'modifyHeaders',
      requestHeaders: [{ header: 'Cookie', operation: 'set', value }],
    },
    condition: {
      requestDomains: [ANON_DOMAIN],
      resourceTypes: ['main_frame', 'sub_frame', 'xmlhttprequest', 'other', 'media', 'script', 'stylesheet', 'image', 'font', 'websocket', 'ping'],
    },
  };
  // Rule 2+3 (redirect guard, owner rule "do not let the popup redirect me at
  // all"): requests that would LEAVE the provider while browsing it never go
  // through. AD FRAMES are blocked outright (they only exist to hijack).
  // TOP-LEVEL hops (window.open, location jumps by the ad stack) are
  // REDIRECTED back to the provider instead of blocked: blocking replaces the
  // page with an error page (killing playback), a redirect keeps the tab on
  // the provider and Back returns to the video. Same-site navigation stays
  // free; pages that merely EMBED the provider (our site) are unaffected
  // because the initiator is our own origin.
  const guardSub = {
    id: REDIR_RULE_ID,
    priority: 100,
    action: { type: 'block' },
    condition: {
      initiatorDomains: [ANON_DOMAIN],
      excludedRequestDomains: [ANON_DOMAIN],
      resourceTypes: ['sub_frame'],
    },
  };
  const guardMain = {
    id: REDIR_MAIN_ID,
    priority: 100,
    action: { type: 'redirect', redirect: { url: 'https://' + ANON_DOMAIN + '/' } },
    condition: {
      initiatorDomains: [ANON_DOMAIN],
      excludedRequestDomains: [ANON_DOMAIN],
      resourceTypes: ['main_frame'],
    },
  };
  // ONLY these three rules here. Anything the browser rejects in this batch
  // invalidates ALL of it - a rule carrying `tabIds` made updateDynamicRules
  // throw, which silently killed the cookie bridge and every embed then
  // answered "Forbidden: invalid session" (regression found 2026-11-03 and
  // reverted). Segment CDN headers live in their own rule (syncSegmentRule).
  try {
    await api.declarativeNetRequest.updateDynamicRules({
      removeRuleIds: [DNR_RULE_ID, REDIR_RULE_ID, REDIR_MAIN_ID],
      addRules: [guardSub, guardMain].concat(value ? [rule] : []),
    });
    console.log('[ALP] cookie rule synced, bytes=' + value.length);
  } catch (e) {
    console.warn('[ALP] DNR sync failed', e);
  }
}

function scheduleSync(delay = 400) {
  clearTimeout(syncTimer);
  syncTimer = setTimeout(syncCookieRule, delay);
}

if (api.cookies && api.cookies.onChanged) {
  api.cookies.onChanged.addListener((info) => {
    if (!info || !info.cookie) return;
    const d = info.cookie.domain || '';
    if (d === ANON_DOMAIN || d.endsWith('.' + ANON_DOMAIN)) scheduleSync();
  });
}

/**
 * PRIME: if the browser has never seen an anonmp4.art cookie (fresh profile),
 * open the provider once TOP-LEVEL (first-party context always stores
 * cookies) so rule 1 has something to inject. Silent no-op when a session
 * already exists.
 */
async function primeSession() {
  const existing = await cookieHeader();
  if (existing) return { primed: false, had: true };
  let ctx = null;
  try {
    ctx = await openHiddenTab('https://' + ANON_DOMAIN + '/');
    await new Promise((r) => {
      const done = () => { clearTimeout(t); api.tabs.onUpdated.removeListener(onUp); r(); };
      const onUp = (id, info) => { if (id === ctx.tab.id && info.status === 'complete') done(); };
      const t = setTimeout(done, 6000);
      try { api.tabs.onUpdated.addListener(onUp); } catch (_) { /* no tabs events: timeout covers it */ }
    });
    await closeProvider({ tab: ctx.tab, created: true, winId: ctx.winId });
  } catch (e) {
    await closeProvider({ tab: ctx && ctx.tab, created: true, winId: ctx && ctx.winId });
    return { primed: false, had: false, error: String(e && e.message || e) };
  }
  await syncCookieRule();
  return { primed: true, had: (await cookieHeader()) !== '' };
}

// ---------------------------------------------------------------------------
// 2. Resolve: embed HTML -> ticket -> /video-api -> { hls, direct, sprite, ... }
// ---------------------------------------------------------------------------

const RESOLVE_CACHE = new Map(); // url -> { at, data }
const RESOLVE_TTL = 10 * 60 * 1000;

function pickEmbedUrl(raw) {
  // watch page or embed page or bare id -> canonical embed URL
  let s = String(raw || '').trim();
  if (!s) return null;
  if (/^[A-Za-z0-9_-]{6,64}$/.test(s)) s = 'https://' + ANON_DOMAIN + '/embed/' + s;
  try {
    const u = new URL(s);
    if (u.protocol !== 'https:') return null;
    if (u.hostname !== ANON_DOMAIN && !u.hostname.endsWith('.' + ANON_DOMAIN)) return null;
    const id = (u.pathname.match(/\/(?:embed|watch|e)\/([A-Za-z0-9_-]+)/) || [])[1];
    if (!id) return null;
    return 'https://' + ANON_DOMAIN + '/embed/' + id;
  } catch (_) {
    return null;
  }
}

// Runs inside a top-level provider tab (injected via chrome.scripting).
// First-party context: the session cookie is real, so the one-shot ticket
// exchange works. Returns the provider's /video-api JSON plus the page's own
// title. Defined here (not imported) because it is injected as source text.
async function __alpResolveInPage() {
  try {
    const ticketIn = (html) => {
      const seed = /PLAY_SEED\s*=\s*'([^']+)'/.exec(html || '');
      const sig = /PLAY_SIG\s*=\s*'([^']+)'/.exec(html || '');
      return seed && sig ? { ticket: seed[1], sig: sig[1] } : null;
    };
    // The ticket normally sits in the served HTML. Read the DOM first (a
    // rendered page keeps it), then fall back to asking for the HTML again -
    // a JS-rendered shell has no seed in its DOM, which used to surface as
    // "no playback ticket in page" even though the ticket existed.
    let t = ticketIn(document.documentElement.innerHTML);
    if (!t) {
      const r = await fetch(location.href, { credentials: 'same-origin' });
      if (r.ok) t = ticketIn(await r.text());
    }
    if (!t) {
      return {
        __err: 'the provider sent a page without a playback ticket - open anonmp4.art once (popup: "Prime session") and retry',
      };
    }
    const res = await fetch('/video-api', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'XMLHttpRequest' },
      credentials: 'same-origin',
      body: JSON.stringify({ ticket: t.ticket, sig: t.sig }),
    });
    const j = await res.json().catch(() => null);
    if (!j) return { __err: 'video-api returned no JSON' };
    if (j.status === 'error') return { __err: j.error || 'provider refused the ticket exchange' };
    return { json: j, title: document.title || '' };
  } catch (e) {
    return { __err: String((e && e.message) || e) };
  }
}

// Read the recording resolve-sniff.js (MAIN world, document_start) left in
// this tab: the player's OWN successful /video-api response. Injected with
// world:'MAIN', so it must be defined here as source text. The player always
// wins the one-shot-ticket race; its answer IS the correct URL source.
function __alpReadStash() {
  try {
    const s = window.__alpVideoApiJson;
    if (s && s.json && Date.now() - s.at < 10 * 60 * 1000) {
      return { json: s.json, title: document.title || '' };
    }
  } catch (_) { /* frame torn down */ }
  return null;
}

/** Wait until the tab reports load complete (bounded). */
function waitForComplete(tabId, ms) {
  return new Promise((res) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(t);
      try { api.tabs.onUpdated.removeListener(l); } catch (_) { /* no listener */ }
      res();
    };
    const l = (id, info) => { if (id === tabId && info.status === 'complete') finish(); };
    try { api.tabs.onUpdated.addListener(l); } catch (_) { /* no events: timeout covers */ }
    const t = setTimeout(finish, ms);
  });
}

/** Bound any await so a dying ad-heavy provider tab can never stall the queue
 *  (unbounded executeScript hangs showed up as raw "No tab with id" errors). */
function withTimeout(promise, ms, label) {
  let t = 0;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      t = setTimeout(() => reject(new Error((label || 'operation') + ' timed out')), ms);
    }),
  ]).finally(() => clearTimeout(t));
}

/** Poll a tab's MAIN-world stash: the player's exchange lands a few seconds
 *  after load. Throws when the tab itself is gone/dead (attempt must abort),
 *  returns null when there simply is nothing yet. */
async function pollStash(tabId, tries) {
  for (let i = 0; i < tries; i++) {
    const s = await readStash(tabId);
    if (s) return s;
    await new Promise((r) => setTimeout(r, 500));
  }
  return null;
}

function friendlyResolveError(msg) {
  const m = String(msg || '');
  if (/No tab|No frame|target.*(gone|closed)|timed out|Execution context was destroyed/i.test(m)) {
    return 'the provider page closed unexpectedly before its video links could be read - please try again';
  }
  return m || 'no playback data from the provider';
}

// A provider page that never appears in the user's tab strip: its own
// minimized, never-focused window. Chromium keeps running a minimized window's
// page scripts (timers are throttled, but the player's ticket exchange is
// fetch-driven), so the one-shot exchange still works with nothing visible in
// the tab bar. Falls back to an ordinary background tab where windows cannot
// be created.
async function openHiddenTab(url) {
  try {
    const win = await api.windows.create({ url, focused: false, state: 'minimized', type: 'normal' });
    const tab = win && win.tabs && win.tabs[0];
    if (tab && tab.id != null) return { tab, winId: win.id != null ? win.id : null };
    if (win && win.id != null) { try { await api.windows.remove(win.id); } catch (_) { /* gone */ } }
  } catch (_) { /* fall through to a normal background tab */ }
  const tab = await api.tabs.create({ url, active: false });
  return { tab, winId: null };
}

/** Close only what we opened - the hidden window it lived in, else the tab. */
async function closeProvider(ctx) {
  if (!ctx || !ctx.created) return;
  if (ctx.winId != null) {
    try { await api.windows.remove(ctx.winId); return; } catch (_) { /* window already gone */ }
  }
  try { await api.tabs.remove(ctx.tab.id); } catch (_) { /* tab already gone */ }
}

// Find an existing ready tab already showing this provider URL, else open a
// new invisible one. Returns {tab, created, winId}; the caller must close only
// what it created (closeProvider).
async function acquireTab(embedUrl, forceNew, plain) {
  let created = false;
  let winId = null;
  let tab = null;
  try {
    const all = await api.tabs.query({});
    tab = forceNew ? null : (all.find((t) => t.url && t.url.includes(embedUrl) && t.status === 'complete') || null);
  } catch (_) { tab = null; }
  if (!tab) {
    created = true;
    if (plain) {
      tab = await api.tabs.create({ url: embedUrl, active: false });
    } else {
      const ctx = await openHiddenTab(embedUrl);
      tab = ctx.tab;
      winId = ctx.winId;
    }
  }
  // Wait for load (a reused tab is already complete; a new one needs a beat).
  await new Promise((res) => {
    let done = false;
    const finish = () => { if (done) return; done = true; clearTimeout(t); try { api.tabs.onUpdated.removeListener(l); } catch (_) {} res(); };
    const l = (id, info) => { if (id === tab.id && info.status === 'complete') finish(); };
    try { api.tabs.onUpdated.addListener(l); } catch (_) { /* no events: timeout covers */ }
    // A cold provider page can take a while (ads, blocked fonts); the old 5 s
    // cap let the exchange run against a document that was still loading.
    const t = setTimeout(finish, 12000);
  });
  return { tab, created, winId };
}

async function resolveVideo(rawUrl) {
  const embedUrl = pickEmbedUrl(rawUrl);
  if (!embedUrl) throw new Error('not a provider URL');
  const hit = RESOLVE_CACHE.get(embedUrl);
  // Only a cached result that actually plays may be served: URL-less entries
  // (pending/processing at the provider) must be re-checked every attempt, or
  // one early try poisons the cache for the whole TTL.
  if (hit && Date.now() - hit.at < RESOLVE_TTL && (hit.data.direct.length || hit.data.hls)) {
    return ensureGrid(hit.data);
  }

  // No provider session at all (a fresh browser profile) means the provider
  // serves a shell with no playback ticket, which surfaced as "no playback
  // ticket in page" on a download that would otherwise work. One silent visit
  // creates the session first; the cookie bridge then carries it everywhere.
  if (!(await cookieHeader())) {
    try { await primeSession(); } catch (_) { /* the attempt below reports the real problem */ }
  }

  const id = embedUrl.split('/').pop();
  if (!api.scripting || !api.scripting.executeScript) {
    throw new Error('scripting API unavailable - enable the scripting permission');
  }

  let json = null;
  let title = '';
  let lastErr = '';
  // Two attempts: first a reused (already loaded) tab if one exists, then a
  // brand-new one. Every step is time-bounded; a tab dying mid-read (the ad
  // stack does that) costs one retry instead of stalling the queue forever.
  for (let attempt = 1; attempt <= 2 && !json; attempt++) {
    // Attempt 1 lives in the invisible window; attempt 2 falls back to an
    // ordinary background tab (if the minimized window is what failed, doing
    // the same thing again would fail the same way).
    const ctx = await acquireTab(embedUrl, attempt > 1, attempt > 1);
    const tab = ctx.tab;
    const created = ctx.created;
    try {
      // 1) Preferred: the sniffer's recording of the PLAYER's exchange (the
      //    ticket is one-shot - the player always spends it first, and its
      //    exchange succeeds whenever watching works). It lands a few seconds
      //    after load, so poll briefly instead of waiting for 'complete'.
      const stash = await pollStash(tab.id, 30);
      if (stash) { json = stash.json; title = stash.title || ''; }

      // 2) Fallback: our own POST - only succeeds while the ticket is unused.
      if (!json) {
        let out = null;
        try {
          const runs = await withTimeout(api.scripting.executeScript({
            target: { tabId: tab.id, allFrames: false },
            func: __alpResolveInPage,
          }), 20000, 'ticket exchange');
          out = runs && runs[0] && runs[0].result;
        } catch (e) { lastErr = String((e && e.message) || e); }
        if (out && out.__err) lastErr = out.__err;
        else if (out && out.json && out.json.status !== 'error') { json = out.json; title = out.title || ''; }
        else if (out && out.json && out.json.error) lastErr = out.json.error;
        // "Forbidden: Playback ticket already used or invalid session" means the
        // page's own player won the one-shot ticket race just after our poll -
        // its recorded answer is the correct source, so look once more instead
        // of failing a download that is actually resolvable.
        if (!json && /ticket|forbidden|session/i.test(String(lastErr || ''))) {
          const late = await pollStash(tab.id, 8).catch(() => null);
          if (late) { json = late.json; title = late.title || ''; lastErr = ''; }
        }
      }

      // 3) Last resort - ONLY in a tab we opened ourselves: reload once (a
      //    fresh load mints a fresh ticket the player exchanges for us).
      //    Never reload a tab that belongs to the user.
      if (!json && created) {
        try { await withTimeout(api.tabs.reload(tab.id), 5000, 'reload'); } catch (_) { continue; }
        await waitForComplete(tab.id, 12000);
        const s2 = await pollStash(tab.id, 30);
        if (s2) { json = s2.json; title = s2.title || ''; }
      }
    } catch (e) {
      lastErr = String((e && e.message) || e);
    } finally {
      // Only close what we opened for this resolve; never touch the user's own.
      await closeProvider(ctx);
    }
  }

  if (!json) throw new Error(friendlyResolveError(lastErr));
  // The provider refuses in more than one shape: classic
  // {status:'error', error:'Forbidden: ...'} AND
  // {success:false, type:'remotepending', error:'Video queued for processing'}
  // (verified live 2026-11-02). Only the first used to be caught, so a
  // pending video fell through to finish(), found no URL, and surfaced as the
  // misleading "neither a direct file nor an HLS playlist" - and the empty
  // result was CACHED, so downloads kept failing for 10 min even after the
  // provider finished processing (watching, which never uses the cache, kept
  // working - the owner's exact symptom).
  if (json.status === 'error' || json.success === false) {
    throw new Error(providerRefusal(json));
  }
  const data = finish(embedUrl, id, json, title);
  if (!data.direct.length && !data.hls) {
    // Answered, but with no playable URL anywhere in it - never cache this.
    throw new Error(providerRefusal(json));
  }
  return ensureGrid(data);
}

// Turn a URL-less /video-api answer into a message a person can act on.
function providerRefusal(json) {
  const own = json && typeof json.error === 'string' && json.error ? json.error : '';
  const type = String((json && json.type) || '');
  if (/remotepending|processing|queued/i.test(type + ' ' + own)) {
    return 'the provider is still processing this video - try again in a few minutes';
  }
  if (own) return own;
  if (type) return 'provider sent no playable video link (type: ' + type + ')';
  return 'provider sent no playable video link - please try again';
}

/** Read the sniffer's recording from a tab's MAIN world (bounded freshness). */
async function readStash(tabId) {
  try {
    const runs = await withTimeout(api.scripting.executeScript({
      target: { tabId, allFrames: false },
      world: 'MAIN',
      func: __alpReadStash,
    }), 5000, 'stash read');
    const r = runs && runs[0] && runs[0].result;
    if (r && r.json) return r;
    return null;
  } catch (e) {
    const m = String((e && e.message) || e);
    // Tab died / execution context destroyed -> abort the attempt (caller
    // retries with a fresh tab). Everything else (e.g. world:'MAIN' unsupported
    // on ancient Chrome) -> fall back to the POST path.
    if (/No tab|No frame|destroyed|timed out/i.test(m)) throw new Error(m);
    return null;
  }
}

function finish(embedUrl, id, json, pageTitle) {
  // Direct file URLs win over HLS: the owner wants "direct download like what
  // other browsers extract". download[] entries look like {url|label|quality}
  // or plain strings depending on the provider's mood; normalize all shapes.
  const directs = [];
  const heightOf = (label) => {
    const s = String(label || '');
    const m = /(\d{3,4})\s*p\b/i.exec(s) || /^\s*(\d{3,4})\s*$/.exec(s);
    if (!m) return null;
    const n = parseInt(m[1], 10);
    return n >= 144 && n <= 4320 ? n : null;
  };
  const push = (u, label) => {
    if (typeof u === 'string' && /^https:\/\//.test(u)) directs.push({ url: u, label: label || '', h: heightOf(label) });
  };
  if (Array.isArray(json.download)) {
    for (const d of json.download) {
      if (typeof d === 'string') push(d);
      else if (d && typeof d === 'object') push(d.url || d.link || d.file, d.label || d.quality || d.name);
    }
  }
  push(json.orignalmp4 || json.mp4 || json.url || json.stream_url, 'mp4');
  // Best quality first (owner: "make sure the download is the best quality"):
  // entries with a parseable height sort highest-first; unknown heights keep
  // provider order behind them. When nothing parses, the list is untouched.
  if (directs.some((d) => d.h != null)) {
    directs.sort((a, b) => (b.h == null ? -1 : b.h) - (a.h == null ? -1 : a.h));
  }

  const rawSprite = Array.isArray(json.preview_thums) && json.preview_thums[0] && json.preview_thums[0].url
    ? json.preview_thums[0]
    : null;

  const data = {
    id,
    embedUrl,
    title: json.title || json.name || pageTitle || '',
    duration: Number(json.duration) || 0,
    hls: typeof json.hls === 'string' && /^https:\/\//.test(json.hls) ? json.hls : null,
    direct: directs,
    thumb: typeof json.thumbnail === 'string' ? json.thumbnail : null,
    // Raw provider fields kept as-is: the API mixes pixel sizes and grid
    // counts (width/height vs tileWidth/tileHeight) and different videos
    // have shipped both interpretations. `grid` is filled by ensureGrid()
    // below, which decodes the actual sprite and measures it.
    sprite: rawSprite
      ? {
          url: rawSprite.url,
          count: Number(rawSprite.count) || 1,
          frequency: Number(rawSprite.frequency) || 5,
          width: Number(rawSprite.width) || 0,
          height: Number(rawSprite.height) || 0,
          tileWidth: Number(rawSprite.tileWidth) || 0,
          tileHeight: Number(rawSprite.tileHeight) || 0,
          grid: null,
        }
      : null,
    fetchedAt: Date.now(),
  };
  // Cache only playable results (see resolveVideo's cache guard).
  if (data.direct.length || data.hls) {
    RESOLVE_CACHE.set(embedUrl, { at: Date.now(), data });
    if (RESOLVE_CACHE.size > 200) {
      const oldest = RESOLVE_CACHE.keys().next().value;
      RESOLVE_CACHE.delete(oldest);
    }
  }
  return data;
}

// ---------------------------------------------------------------------------
// Sprite geometry probe: the provider reports four ambiguous numbers
// (width, height, tileWidth, tileHeight). We decode the actual image and
// MEASURE: how many columns really carry frames (the last row is partially
// filled - count % cols cells - so the filled run ends at a boundary that
// only one interpretation predicts). Runs in the SW/extension page where host
// permissions bypass CORS; result cached on the sprite object.
// ---------------------------------------------------------------------------

const GRID_TILES_MIN = 8; // ignore absurd "tile = 2px" readings

function isBlank(px) {
  if (px.length >= 4 && px[3] === 0) return true; // transparent
  // Solid near-black or near-white padding (sprites commonly use either).
  const [r, g, b, a] = px;
  if (a === 0) return true;
  if (r <= 6 && g <= 6 && b <= 6) return true;
  if (r >= 249 && g >= 249 && b >= 249) return true;
  return false;
}

async function ensureGrid(data) {
  const s = data && data.sprite;
  // gridTried: never probe the same sprite twice (a FAILED probe used to be
  // retried on every resolve). The probe is deadline-bounded too: a stalled
  // sprite fetch must not hang resolveVideo forever - that was the "blue dot
  // at 0%, no percentage, no download" bug (job.pct only becomes 5 AFTER
  // resolveVideo returns, so anything inside it froze the row at zero).
  if (!s || s.grid || s.gridTried || s.count < 2) return data;
  s.gridTried = true;
  const ac = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const probeTimer = ac ? setTimeout(() => { try { ac.abort(); } catch (_) {} }, 30000) : 0;
  try {
    const res = await fetch(s.url, ac ? { credentials: 'include', signal: ac.signal } : { credentials: 'include' });
    if (!res.ok) throw new Error('sprite HTTP ' + res.status);
    const bmp = await createImageBitmap(await res.blob());
    const natW = bmp.width;
    const natH = bmp.height;

    // Candidate row counts: divisors of natH that give a sane tile height.
    const rowsCand = [];
    for (const v of [s.tileHeight, s.height, 1, 2, 3, 4]) {
      const n = Number(v) || 0;
      if (n >= 1 && n <= s.count && natH % n === 0 && natH / n >= GRID_TILES_MIN && !rowsCand.includes(n)) {
        rowsCand.push(n);
      }
    }
    const rows = rowsCand[0] || Math.max(1, Math.round(natH / 44));
    const tileH = natH / rows;

    // Candidate column counts: divisors of natW giving a sane tile width.
    const colsCand = [];
    for (const v of [s.tileWidth, s.width]) {
      const n = Number(v) || 0;
      if (n >= 1 && n <= s.count && natW % n === 0 && natW / n >= GRID_TILES_MIN && !colsCand.includes(n)) {
        colsCand.push(n);
      }
    }
    if (!colsCand.length) colsCand.push(Math.round(natW / 40));

    // Measure the real filled width of the LAST row (y = center of it).
    // The last row holds count - cols*(rows-1) frames under the true cols.
    const cvs = typeof OffscreenCanvas !== 'undefined'
      ? new OffscreenCanvas(natW, natH)
      : Object.assign(document.createElement('canvas'), { width: natW, height: natH });
    const ctx = cvs.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(bmp, 0, 0);
    const y = Math.floor(natH - tileH / 2);
    const row = ctx.getImageData(0, y, natW, 1).data;

    let filledPx = natW; // fully filled if never blank
    for (let x = 0; x < natW; x++) {
      if (isBlank(row.slice(x * 4, x * 4 + 4))) { filledPx = x; break; }
    }

    // Whichever candidate predicts a filled-run boundary closest to the
    // measured one is the true grid.
    let best = null;
    for (const cols of colsCand) {
      const tileW = natW / cols;
      const filledCols = Math.min(cols, s.count - cols * (rows - 1));
      const predicted = filledCols * tileW;
      const err = Math.abs(predicted - filledPx);
      if (!best || err < best.err) best = { cols, tileW, err };
    }

    s.grid = {
      cols: best.cols,
      rows: rows,
      tileW: best.tileW,
      tileH: tileH,
      natW: natW,
      natH: natH,
    };
    console.log('[ALP] sprite grid', data.id, JSON.stringify(s.grid), 'filledPx=' + filledPx);
  } catch (e) {
    console.warn('[ALP] grid probe failed', e);
    s.grid = null; // caller degrades to the single poster - that is fine
  } finally {
    if (probeTimer) clearTimeout(probeTimer);
  }
  return data;
}

// ---------------------------------------------------------------------------
// 3. FCFS download queue
// ---------------------------------------------------------------------------

const queue = []; // { id, url, title, state, pct, error, filename }
let qseq = 0;
let running = false;

function queueSnapshot() {
  return queue.map((j) => ({
    id: j.id,    url: j.url, title: j.title, state: j.state, pct: j.pct,
    stage: j.stage || null, bytes: j.bytes || 0, total: j.total || 0,
    error: j.error || null, filename: j.filename || null,
    savedAs: j.savedAs || null, quality: j.quality || null,
  }));
}

let tabsMsgAt = 0;
let tabsLastSig = '';

/** Push the queue to CONTENT SCRIPTS.
 *  runtime.sendMessage from the service worker only reaches extension pages,
 *  so the page-side panel/toasts never updated live from here (which is why
 *  "saved as …" and error toasts could simply not appear). tabs.sendMessage
 *  is the channel content scripts listen on. Throttled - progress ticks fire
 *  per segment - but terminal states (done/error) always go through. */
function notifyTabs(snap, force) {
  if (!api.tabs || !api.tabs.query || !api.tabs.sendMessage) return;
  const sig = snap.map((j) => j.id + ':' + j.state + ':' + (j.savedAs || '') + ':' + (j.error || '')).join('|');
  if (!force) {
    const now = Date.now();
    if (now - tabsMsgAt < 600 || sig === tabsLastSig) return;
    tabsMsgAt = now;
  } else {
    tabsMsgAt = Date.now();
  }
  tabsLastSig = sig;
  try {
    api.tabs.query({}).then((tabs) => {
      for (const t of tabs || []) {
        if (!t || t.id == null) continue;
        try {
          const p = api.tabs.sendMessage(t.id, { type: 'queue', items: snap });
          if (p && p.catch) p.catch(() => {}); // tabs without our content script
        } catch (_) { /* tab closed mid-send */ }
      }
    }).catch(() => {});
  } catch (_) { /* tabs API unavailable */ }
}

function broadcastQueue() {
  const snap = queueSnapshot();
  try {
    api.runtime.sendMessage({ type: 'queue', items: snap }).catch(() => {});
  } catch (_) { /* no listener alive - fine */ }
  notifyTabs(snap, snap.some((j) => j.state === 'done' || j.state === 'error'));
  try {
    api.action && api.action.setBadgeText && api.action.setBadgeText({
      text: queue.length ? String(queue.filter((j) => j.state === 'queued' || j.state === 'running').length) : '',
    });
  } catch (_) { /* badge unsupported in some browsers */ }
}

/** Give a job a human-readable stage ("resolving video links…",
 *  "downloading…", "saving file…") and push it out - so a job sitting at 0%
 *  still shows WHERE it is instead of looking like a dead blue dot
 *  (owner: "i cannot see any percentage"). */
function setStage(job, stage) {
  job.stage = stage;
  broadcastQueue();
}

function enqueue(jobs, tabId) {
  const added = [];
  for (const j of jobs) {
    const job = {
      id: ++qseq,
      url: j.url,
      title: j.title || '',
      // The tab that asked for this download: the finished bytes are handed to
      // its page, because only a page's `download` attribute names the file
      // (Chromium ignores `filename` for blob: URLs - see saveBlobDownload).
      tabId: typeof tabId === 'number' ? tabId : null,
      state: 'queued',
      pct: 0,
      error: null,
      filename: j.filename || '',
      // Requested quality ('best' or a height); `quality` below is filled in
      // with what was ACTUALLY chosen once the links are resolved.
      want: normalizeQuality(j.quality),
      quality: '',
      // raw = a plain direct file URL (FileDitch etc): no provider resolve,
      // hand it straight to the browser downloader.
      raw: !!j.raw,
    };
    queue.push(job);
    added.push(job);
  }
  broadcastQueue();
  pump();
  return added.map((j) => j.id);
}

const VIDEO_EXT_RE = /\.(mp4|mkv|webm|ts|m4v|m3u8|mov|avi|flv|wmv|mpg|mpeg)$/i;

function safeFilename(title, url, ext) {
  const rawExt = String(ext || 'mp4').toLowerCase().replace(/[^a-z0-9]/g, '') || 'mp4';
  const target = '.' + rawExt;
  const tidy = (s) => String(s || '')
    // provider page-title suffix - never part of the owner's file name
    .replace(/\s+[\u2014\u2013-]\s*anonmp4(?:\.art|\.to)?\s*$/i, '')
    .replace(/[\\/:*?"<>|]+/g, '_')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .trim()
    .slice(0, 120)
    // Windows rejects names ending in a dot or space
    .replace(/[. ]+$/, '');
  let base = tidy(title);
  if (!base) {
    try {
      const u = new URL(url);
      base = tidy(decodeURIComponent(u.pathname.split('/').pop() || 'video'));
    } catch (_) { base = 'video'; }
  }
  if (!base) base = 'video';
  // The saved BYTES decide the extension: a stitched TS file whose title ends
  // in ".mp4" must not be named .mp4 (and vice versa). A different known video
  // extension in the title is replaced; unknown trailing tokens ("Vol.2") are
  // kept and the real extension appended - so every file leaves with a valid
  // extension (v6: "random filename and ... file extension").
  if (!base.toLowerCase().endsWith(target)) {
    if (VIDEO_EXT_RE.test(base)) base = base.replace(VIDEO_EXT_RE, '');
    base += target;
  }
  return base;
}

/** 'best' or a target height (144..4320); anything else = best. */
function normalizeQuality(q) {
  const s = String(q == null ? '' : q).trim().toLowerCase();
  if (!s || s === 'best') return 'best';
  const n = parseInt(s, 10);
  return Number.isFinite(n) && n >= 144 && n <= 4320 ? n : 'best';
}

/** Pick from a BEST-FIRST direct list for the requested height: the highest
 *  rung <= target, else the smallest above it, else the best. */
function pickDirect(directs, want) {
  if (!directs.length) return null;
  if (want === 'best') return directs[0];
  let le = null;
  let gt = null;
  for (const d of directs) {
    if (d.h == null) continue;
    if (d.h <= want && (!le || d.h > le.h)) le = d;
    else if (d.h > want && (!gt || d.h < gt.h)) gt = d;
  }
  return le || gt || directs[0];
}

async function pump() {
  if (running) return;
  const job = queue.find((j) => j.state === 'queued');
  if (!job) return;
  running = true;
  job.state = 'running';
  broadcastQueue();
  try {
    await runJob(job);
    job.state = 'done';
    job.pct = 100;
  } catch (e) {
    job.state = 'error';
    job.error = String((e && e.message) || e);
    console.warn('[ALP] download failed', job.url, job.error);
  } finally {
    running = false;
    broadcastQueue();
    // let message listeners settle, then take the next (FCFS order preserved
    // because queue is an array and we always take the FIRST 'queued' job)
    setTimeout(pump, 250);
  }
}

// ---- direct URL download (preferred, v3) ----------------------------------
// The browser downloads the URL itself: cookies come from the profile and
// custom headers are allowed since Chrome 106 - so no blob ever crosses the
// extension's messaging pipes (file size stops mattering) and the provider
// Referer keeps CDNs from answering 403 (the old "download forbidden").
async function downloadDirect(url, filename, job, headers) {
  const opts = { url, filename, saveAs: false, conflictAction: 'uniquify' };
  if (headers && headers.length) opts.headers = headers;
  const dlId = await startDownload(opts, job);
  return trackDownload(dlId, job);
}

// Save-a-resolved-URL entry point: try the clean direct download first; if
// the CDN refuses it (hotlink/session checks) or the transfer dies, fall
// back to fetching the bytes in a provider page context (real cookie +
// Referer) and saving that blob. Local errors (no disk space, user cancel)
// are rethrown - retrying cannot fix those.
async function downloadResolved(url, filename, job, headers) {
  try {
    return await downloadDirect(url, filename, job, headers);
  } catch (e) {
    const msg = String((e && e.message) || e);
    if (/USER_CANCELLED|FILE_/i.test(msg)) throw e;
    console.warn('[ALP] direct download refused, falling back to page fetch:', msg);
    return downloadViaPage(url, filename, job);
  }
}

// Fetch a resolved media URL from a provider tab's page context (real cookie
// + Referer, so the CDN does not 403) and save it as a blob download. This is
// the fix for "download forbidden": chrome.downloads alone sends no Referer.
async function downloadViaPage(url, filename, job) {
  if (!api.scripting || !api.scripting.executeScript) {
    // Fallback: try the downloads API directly (may 403 without a Referer).
    const dlId = await startDownload({ url, filename, saveAs: false, conflictAction: 'uniquify' }, job);
    return trackDownload(dlId, job);
  }
  const origin = 'https://' + ANON_DOMAIN + '/';
  if (job) setStage(job, 'fetching the file in a provider tab…');
  const ctx = await acquireTab(origin);
  const tab = ctx.tab;
  try {
    // Fetch in the page (real cookie + Referer), then ship the bytes home as
    // base64 CHUNKS: scripting.executeScript results are JSON-serialized, so
    // a Blob returned here would arrive as a plain {} and createObjectURL
    // would throw "Overload resolution failed" - that bug broke every
    // direct-URL fallback download (owner: "both gave error").
    const prep = await withTimeout(api.scripting.executeScript({
      target: { tabId: tab.id, allFrames: false },
      func: async (u) => {
        // credentials first (some CDNs want the session cookie), then an
        // anonymous retry: servers answering ACAO:* REJECT credentialed
        // fetches per the CORS spec ("Failed to fetch" was this).
        let r;
        try { r = await fetch(u, { credentials: 'include' }); }
        catch (_) { r = await fetch(u, { credentials: 'omit' }); }
        if (!r.ok) return { __err: 'HTTP ' + r.status };
        const buf = new Uint8Array(await r.arrayBuffer());
        const CH = 3 * 1024 * 1024; // 3MB of bytes -> 4MB of base64 text
        const chunks = [];
        for (let i = 0; i < buf.length; i += CH) {
          const part = buf.subarray(i, i + CH);
          let s = '';
          for (let j = 0; j < part.length; j += 8192) {
            s += String.fromCharCode.apply(null, part.subarray(j, j + 8192));
          }
          chunks.push(btoa(s));
        }
        return { __chunks: chunks, __type: (r.headers.get('content-type') || '').split(';')[0] };
      },
      args: [url],
    }), 5 * 60 * 1000, 'page fetch');
    const out = prep && prep[0] && prep[0].result;
    if (!out || out.__err) throw new Error((out && out.__err) || 'page fetch returned nothing');
    // Decode chunk by chunk - one giant binary string would blow string caps.
    const parts = [];
    for (const c of out.__chunks || []) {
      const bin = atob(c);
      const u8 = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
      parts.push(u8);
    }
    if (!parts.length) throw new Error('page fetch returned no bytes');
    const blob = new Blob(parts, { type: out.__type || 'application/octet-stream' });
    return await saveBlobDownload(blob, filename, job);
  } finally {
    await closeProvider(ctx);
  }
}

async function runJob(job) {
  // ---- raw direct file URL (FileDitch, direct links): zero resolving -----
  if (job.raw) {
    const ext = (/\.(mkv|webm|ts|m4v|mp4|avi|mov|flv|wmv|mpg|mpeg|m3u8)(\?|$)/i.exec(job.url) || [])[1] || 'mp4';
    // Prefer the name the source site gave the file (FileDitch sends one).
    const filename = safeFilename(job.filename || job.title, job.url, ext);
    job.filename = filename;
    setStage(job, 'downloading…');
    await downloadResolved(job.url, filename, job);
    job.pct = 100;
    return;
  }

  // Stage one: resolve. Every step inside is individually time-bounded and
  // the sprite probe aborts, but this watchdog guarantees the queue can never
  // freeze on an eternal blue dot - worst case it fails with a real message.
  setStage(job, 'resolving video links…');
  const info = await withTimeout(resolveVideo(job.url), 180000, 'resolving the video');
  job.pct = 5;
  broadcastQueue();

  // ---- direct URL: fetch in page context (cookie + Referer) then save ------
  if (info.direct.length) {
    const pick = pickDirect(info.direct, job.want) || info.direct[0];
    const ext = /\.m3u8/i.test(pick.url) ? 'mp4' : (/\.(mkv|webm|ts|m4v)(\?|$)/i.exec(pick.url) || [])[1] || 'mp4';
    const filename = safeFilename(job.title || info.title, pick.url, ext);
    job.filename = filename;
    job.quality = pick.h ? pick.h + 'p' : '';
    setStage(job, 'downloading…');
    await downloadResolved(pick.url, filename, job, [{ name: 'Referer', value: 'https://' + ANON_DOMAIN + '/' }]);
    job.pct = 100;
    return;
  }

  // ---- HLS: stitch segments, then save ------------------------------------
  if (!info.hls) throw new Error('provider returned neither a direct file nor an HLS playlist');
  setStage(job, 'stitching segments…');
  // Give the segment CDNs the headers a browser page would send, before the
  // first playlist/segment request leaves (see syncSegmentRule).
  await syncSegmentRule([hostOf(info.hls)]);
  const assembled = await ALBStitch.assemble(info.hls, (done, total) => {
    job.pct = Math.max(10, Math.round((done / total) * 95));
    if (done % 3 === 0 || done === total) broadcastQueue();
  }, {
    targetHeight: job.want === 'best' ? 0 : job.want,
    onHosts: (hosts) => syncSegmentRule(hosts),
  });
  const ext = assembled.type === 'video/mp4' ? 'mp4' : 'ts';
  const filename = safeFilename(job.title || info.title, info.hls, ext);
  job.filename = filename;
  job.quality = assembled.variant && assembled.variant.height ? assembled.variant.height + 'p' : '';
  job.pct = 97;
  broadcastQueue();

  const blob = new Blob(assembled.parts, { type: assembled.type });
  // Blocks until the browser download COMPLETES (or throws the browser's own
  // interrupt reason) - so 'done' really means 'file is on disk'.
  await saveBlobDownload(blob, filename, job);
}

// Save a Blob as a REAL browser download and WAIT for it to finish.
// v7 (2026-11-03): the blob: URL now comes from an INVISIBLE offscreen document
// instead of a real extension tab. Nothing appears in the tab strip, and the
// download is started HERE with an explicit filename, so the saved file always
// has its real name and extension (a raw blob: URL has neither - Chrome would
// fall back to a random UUID with no extension, the owner's exact complaint).
// Firefox's window event page can do both steps itself, so it stays inline.
const dlTrack = new Map(); // downloadId -> { job, resolve, reject, timer, total }

// ---- one way to start a download ------------------------------------------
// Every download goes through here so the name is guarded exactly once. The
// `filename` parameter is what names the file on disk - verified in a real
// browser 2026-11-03 ("Probe Real Name.mp4" landed complete under Downloads).
// NOTE: downloads.onDeterminingFilename is deliberately NOT used: it never
// fires for downloads the extension itself starts (measured - 0 events for
// exactly these downloads), so it could never fix a name. A UUID name only
// ever appears under the CDP harness, which discards the parameter.
function startDownload(opts, job) {
  const name = lastMileName(opts && opts.filename);
  if (job) job.wantedName = name;
  return api.downloads.download(Object.assign({}, opts, { filename: name }))
    .then((dlId) => { noteSavedName(dlId, job); return dlId; });
}

/** Record the name the BROWSER actually gave the file, so the queue can show
 *  "saved as …" and a wrong name is visible instead of guesswork. Local API
 *  only - no network, no quota. */
async function noteSavedName(dlId, job) {
  if (!job || dlId == null) return;
  try {
    const found = await api.downloads.search({ id: dlId });
    const full = (found && found[0] && found[0].filename) || '';
    if (!full) return;
    const name = full.split(/[\\/]/).pop() || full;
    if (job.savedAs === name) return;
    job.savedAs = name;
    broadcastQueue();
  } catch (_) { /* diagnostics only - never fail a download over it */ }
}

function describeDlError(code) {
  const map = {
    USER_CANCELLED: 'download cancelled by you',
    NETWORK_FAILED: 'network error during download',
    NETWORK_TIMEOUT: 'network timeout during download',
    SERVER_FAILED: 'server error during download',
    SERVER_FORBIDDEN: 'server refused the download (forbidden)',
    FILE_FAILED: 'could not write the file',
    FILE_NO_SPACE: 'not enough disk space',
    FILE_ACCESS_DENIED: 'file access denied by the system',
  };
  return map[code] || ('download failed (' + code + ')');
}

function trackDownload(dlId, job) {
  return new Promise((resolve, reject) => {
    if (dlId == null) { resolve({ untracked: true }); return; } // anchor fallback: started, nothing to watch
    const entry = { job, resolve, reject, total: 0, timer: 0 };
    entry.timer = setTimeout(() => { dlTrack.delete(dlId); reject(new Error('download timed out')); }, 30 * 60 * 1000);
    dlTrack.set(dlId, entry);
  });
}

try {
  if (api.downloads && api.downloads.onChanged) {
    api.downloads.onChanged.addListener((delta) => {
      const t = dlTrack.get(delta.id);
      if (!t) return;
      if (delta.fileSize && delta.fileSize.current > 0) t.total = delta.fileSize.current;
      if (delta.bytesReceived && t.job) {
        const got = delta.bytesReceived.current;
        if (t.total) t.job.pct = Math.min(99, Math.round((got / t.total) * 100));
        t.job.bytes = got;
        t.job.total = t.total;
        broadcastQueue();
      }
      if (delta.state && delta.state.current === 'complete') {
        clearTimeout(t.timer); dlTrack.delete(delta.id);
        noteSavedName(delta.id, t.job); // final name, once the file is on disk
        t.resolve({ complete: true });
      } else if (delta.state && delta.state.current === 'interrupted') {
        clearTimeout(t.timer); dlTrack.delete(delta.id);
        t.reject(new Error(describeDlError((delta.error && delta.error.current) || 'unknown')));
      }
    });
  }
} catch (_) { /* no onChanged: save resolves once the download is started */ }

async function saveBlobDownload(blob, filename, job) {
  if (job) setStage(job, 'saving file…');
  // Last-mile name guard: a blob: URL carries no name of its own, so without
  // this a file can land as a nameless UUID. Whatever the pipeline produced,
  // the file on disk leaves with a real base name and a valid extension.
  const name = lastMileName(filename);
  if (job) job.filename = name;
  if (HAS_WINDOW) {
    // Firefox event page: createObjectURL AND chrome.downloads both exist here.
    const u = URL.createObjectURL(blob);
    let dlId = null;
    try {
      dlId = await startDownload({ url: u, filename: name, saveAs: false, conflictAction: 'uniquify' }, job);
    } catch (e) { try { URL.revokeObjectURL(u); } catch (_) {} throw e; }
    try { await trackDownload(dlId, job); }
    finally { setTimeout(() => { try { URL.revokeObjectURL(u); } catch (_) {} }, 60 * 1000); }
    return dlId;
  }

  // Chromium service worker: no createObjectURL here, no chrome.downloads in an
  // offscreen document - so the two halves are split across the two contexts
  // that DO have them (see offscreen.js). Only the URL crosses the message
  // pipe; the bytes go through IndexedDB (structured clone keeps Blobs alive,
  // whereas runtime messaging would JSON them into {}).
  // Preferred: hand the bytes to the PAGE that started the download and let it
  // save them with an anchor's `download` attribute. This is the only path that
  // keeps the real file name in Chromium (blob: URLs ignore `filename`).
  if (job && job.tabId != null) {
    try {
      const saved = await saveViaPage(blob, name, job);
      if (saved) return saved;
    } catch (e) {
      console.warn('[ALP] page save failed, falling back to downloads API:', e && e.message);
    }
  }

  const storeKey = 'save-' + Date.now() + '-' + Math.random().toString(36).slice(2);
  let url = null;
  try {
    await idbPut(storeKey, blob);
    url = await offscreenBlobUrl(storeKey);
    const dlId = await startDownload({
      url,
      filename: name,
      saveAs: false,
      conflictAction: 'uniquify',
    }, job);
    // The URL must stay alive until the transfer is over: revoking it early
    // truncates the file.
    try { await trackDownload(dlId, job); }
    finally { revokeOffscreenUrl(url); }
    return dlId;
  } catch (e) {
    if (url) revokeOffscreenUrl(url);
    await idbDelete(storeKey).catch(() => { /* best effort */ });
    throw e;
  }
}

/** Stream a finished blob to the page that started the download and let it
 *  save the file there. Returns { page: true, savedAs } or null when the page
 *  is gone (caller falls back to the downloads API). */
async function saveViaPage(blob, name, job) {
  if (!api.tabs || !api.tabs.sendMessage) return null;
  const tabId = job.tabId;
  const started = await api.tabs.sendMessage(tabId, {
    type: 'save-start',
    id: 'save-' + job.id,
    filename: name,
    mime: blob.type || 'video/mp4',
  });
  if (!started || !started.ok) return null;
  const buf = new Uint8Array(await blob.arrayBuffer());
  const CHUNK = 4 * 1024 * 1024;
  const total = Math.max(1, Math.ceil(buf.length / CHUNK));
  for (let i = 0; i < total; i++) {
    const part = buf.subarray(i * CHUNK, (i + 1) * CHUNK);
    let s = '';
    for (let k = 0; k < part.length; k += 8192) {
      s += String.fromCharCode.apply(null, part.subarray(k, k + 8192));
    }
    const res = await api.tabs.sendMessage(tabId, {
      type: 'save-chunk',
      id: 'save-' + job.id,
      data: btoa(s),
    });
    if (!res || !res.ok) return null;
    if (job) {
      job.pct = 97 + Math.round((i / total) * 2);
      setStage(job, 'handing the file to the page…');
    }
  }
  const done = await api.tabs.sendMessage(tabId, { type: 'save-finish', id: 'save-' + job.id });
  if (!done || !done.ok) return null;
  job.savedAs = done.savedAs || name;
  job.bytes = done.bytes || buf.length;
  broadcastQueue();
  return { page: true, savedAs: job.savedAs };
}

/** 'name.ext' - never empty, never extensionless, no control characters and no
 *  trailing dot/space (Windows refuses those). */
function lastMileName(name) {
  let fn = String(name || '')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .trim()
    .replace(/[. ]+$/, '');
  if (!fn) fn = 'video';
  if (!/\.[A-Za-z0-9]{1,8}$/.test(fn)) fn += '.mp4';
  return fn.slice(0, 180);
}

// ---- invisible save helper (Chromium) --------------------------------------
let creatingOffscreen = null;

/** Make sure the offscreen document exists and answers THIS build's contract.
 *  A document left over from an older build answers nothing and is replaced.
 *  Guarded by one promise: two saves must never race into "Only a single
 *  offscreen document may be created". */
async function ensureOffscreen() {
  if (!api.offscreen) {
    throw new Error('this browser cannot save through the invisible helper (no offscreen API) - update the browser');
  }
  const alive = await withTimeout(api.runtime.sendMessage({ type: 'offscreen-ping' }), 3000, 'save helper ping')
    .then((r) => !!(r && r.ok))
    .catch(() => false);
  if (alive) return;
  if (!creatingOffscreen) {
    creatingOffscreen = (async () => {
      try {
        if (!(await api.offscreen.hasDocument())) {
          await api.offscreen.createDocument({
            url: 'offscreen.html',
            reasons: ['BLOBS'],
            justification: 'Hold the assembled file so the download can start with its real name.',
          });
          return;
        }
      } catch (_) { /* fall through: maybe it exists but is stale */ }
      // Stale document: close and recreate it once.
      try { await api.offscreen.closeDocument(); } catch (_) { /* gone */ }
      await api.offscreen.createDocument({
        url: 'offscreen.html',
        reasons: ['BLOBS'],
        justification: 'Hold the assembled file so the download can start with its real name.',
      });
    })().finally(() => { creatingOffscreen = null; });
    await creatingOffscreen;
  } else {
    await creatingOffscreen;
  }
  const pong = await withTimeout(api.runtime.sendMessage({ type: 'offscreen-ping' }), 3000, 'save helper ping')
    .catch(() => null);
  if (!pong || !pong.ok) throw new Error('the save helper did not start - reload the extension');
}

/** blob: URL for a staged file, minted inside the invisible document. */
async function offscreenBlobUrl(storeKey) {
  await ensureOffscreen();
  const res = await withTimeout(
    api.runtime.sendMessage({ type: 'offscreen-blob-url', storeKey }),
    20000,
    'the save helper did not answer - please retry'
  );
  if (!res || res.error || !res.url) {
    throw new Error((res && res.error) || 'the save helper returned no file');
  }
  return res.url;
}

function revokeOffscreenUrl(url) {
  if (!url) return;
  try { api.runtime.sendMessage({ type: 'offscreen-revoke', url }).catch(() => {}); } catch (_) { /* gone */ }
}

// IndexedDB staging for the save tab. The extension origin is shared between
// the service worker and extension pages, and IDB uses structured clone - so
// the Blobs that chrome.runtime messaging cannot carry in Chrome survive here.
function idbPut(key, blob) {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open('alp-save', 1);
    req.onupgradeneeded = () => { req.result.createObjectStore('blobs'); };
    req.onerror = () => reject(req.error || new Error('idb open failed'));
    req.onsuccess = () => {
      const db = req.result;
      try {
        const tx = db.transaction('blobs', 'readwrite');
        const put = tx.objectStore('blobs').put(blob, key);
        put.onerror = () => { try { db.close(); } catch (_) {} reject(put.error || new Error('idb put failed')); };
        tx.oncomplete = () => { try { db.close(); } catch (_) {} resolve(); };
        tx.onerror = () => { try { db.close(); } catch (_) {} reject(tx.error || new Error('idb write failed')); };
      } catch (e) { try { db.close(); } catch (_) {} reject(e); }
    };
  });
}

function idbDelete(key) {
  return new Promise((resolve) => {
    const req = indexedDB.open('alp-save', 1);
    req.onupgradeneeded = () => { req.result.createObjectStore('blobs'); };
    req.onerror = () => resolve();
    req.onsuccess = () => {
      const db = req.result;
      try {
        const tx = db.transaction('blobs', 'readwrite');
        tx.objectStore('blobs').delete(key);
        tx.oncomplete = () => { try { db.close(); } catch (_) {} resolve(); };
        tx.onerror = () => { try { db.close(); } catch (_) {} resolve(); };
        tx.onabort = () => { try { db.close(); } catch (_) {} resolve(); };
      } catch (_) { try { db.close(); } catch (_) {} resolve(); }
    };
  });
}

// ---------------------------------------------------------------------------
// Message router
// ---------------------------------------------------------------------------

/** The tab a message came from (content scripts only). */
function tabOf(sender) {
  return sender && sender.tab && typeof sender.tab.id === 'number' ? sender.tab.id : null;
}

api.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || !msg.type) return;
  const reply = (data) => { try { sendResponse(data); } catch (_) {} };

  switch (msg.type) {
    case 'sync-cookies':
      syncCookieRule().then(() => reply({ ok: true }));
      return true;

    case 'prime':
      primeSession().then(reply).catch((e) => reply({ error: String(e && e.message || e) }));
      return true;

    case 'status':
      (async () => {
        const value = await cookieHeader();
        reply({
          ok: true,
          hasSession: !!value,
          cookieBytes: value.length,
          queue: queueSnapshot(),
          running,
        });
      })().catch((e) => reply({ error: String(e && e.message || e) }));
      return true;

    case 'resolve':
      resolveVideo(msg.url)
        .then((data) => reply({ ok: true, data }))
        .catch((e) => reply({ ok: false, error: String(e && e.message || e) }));
      return true;

    case 'download': {
      const ids = enqueue([{ url: msg.url, title: msg.title, filename: msg.filename, quality: msg.quality }], tabOf(sender));
      reply({ ok: true, ids });
      break;
    }

    case 'download-raw': {
      // Direct file URL, skip provider resolving (FileDitch / any CDN link).
      const ids = enqueue([{ url: msg.url, title: msg.title, filename: msg.filename, raw: true }], tabOf(sender));
      reply({ ok: true, ids });
      break;
    }

    case 'download-batch': {
      const list = Array.isArray(msg.items) ? msg.items.slice(0, 100) : [];
      const ids = enqueue(list, tabOf(sender));
      reply({ ok: true, ids, queued: ids.length });
      break;
    }

    case 'queue-clear-done': {
      for (let i = queue.length - 1; i >= 0; i--) {
        if (queue[i].state === 'done' || queue[i].state === 'error') queue.splice(i, 1);
      }
      broadcastQueue();
      reply({ ok: true, queue: queueSnapshot() });
      break;
    }

    case 'queue':
      reply({ ok: true, queue: queueSnapshot(), running });
      break;

    case 'frame-error':
      // The embed frame hit the ticket/session error despite the bridge.
      // Re-sync now (cookies may have rotated) and answer with a verdict the
      // frame uses to decide whether one reload is worth attempting.
      (async () => {
        await syncCookieRule();
        const value = await cookieHeader();
        reply({ ok: true, hasSession: !!value });
      })().catch((e) => reply({ ok: false, error: String(e && e.message || e) }));
      return true;

    default:
      break;
  }
  return; // sync replies handled above
});

// First sync on startup.
syncCookieRule();
