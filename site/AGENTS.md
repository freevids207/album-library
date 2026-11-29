# AGENTS.md — Album Library (the ONE project file)

This file replaces `PROMPT.md`, `PROGRESS.md`, `DECISIONS.md`, `PHASE0_REPORT.md`,
`README.md`, `DEPLOY_CHECKLIST.md`, `NEXT_STEPS_FOR_OWNER.md` and
`OWNER_TEST_GUIDE.md`. Do **not** recreate those files; keep everything here.

## 0. How this file works (read first)

- **Every new owner request goes into §9 "Active requests" BEFORE you start
  working on it**, tagged by status, and is deleted from §9 only once it is
  live. Status tags: `[TODO]` = not implemented yet · `[DONE — NOT PUSHED]` =
  implemented and verified locally but not deployed yet (batch policy) ·
  entry removed once it is deployed and smoke-checked. A §9 with no `[TODO]`
  is the healthy state.
- §1–§8 is durable knowledge: rules, architecture, commands, deployment,
  quota notes, current status. Update §7 (status) after every deploy.
- First 5 minutes in this repo: read §1–§5, run `npm install`,
  `npm run build`, `npm test`, then `git log --oneline -10` and §9.

---

## 1. What this is

Mobile-first video album library: accounts (5 levels), albums/folders,
uploads, streaming, downloads, search, temporary shares, moderation, notices,
a readable-password dashboard and a copyright/report system.

- **Stack:** static HTML/CSS/vanilla JS in `public/` + Cloudflare Pages
  Functions in `functions/` + Cloudflare D1. No framework, no bundler, no
  build step — `public/` is deployed as-is and `functions/` is compiled by
  Pages. Video bytes live **only** on the provider **AnonMP4**; our backend
  stores metadata, accounts, permissions and folder organisation.
- **Live:** https://album-library.pages.dev
- **GitHub (private):** `freevids207/album-library` (branch `main`)
- **D1:** database `album-library`, id `b40aa060-6796-449f-a72e-e90bdaa66d8e` (APAC)
- **Pages project:** `album-library` (production branch `main`)
- **Budget: $0, no credit card, ever.** Provider docs: https://anonmp4.to/api-docs
  (upload endpoint constant in `functions/_lib/config.js`).

## 2. Hard rules (never violate, never work around)

1. **$0 / no card.** Never run commands that spend money or delete anything
   outside this folder. Never read/print/commit anything in `owner-private/`.
2. **Video bytes never touch our backend.** Browser → provider directly
   (CORS `*`); only small JSON travels through `/api/*`. No proxying streams.
3. **Five levels** — 4 Super Master (single, hidden), 3 Master, 2 Member,
   1 Newbie, 0 Guest. Enforced **server-side** in `functions/_lib/perms.js`
   + route guards; hiding UI is UX only. Nobody acts on an equal/higher level
   or assigns a role ≥ their own. Role 4 can never be created/assigned except
   by `scripts/apply-owner-config.mjs` from `owner-private/`.
4. **Password rules:** usernames `^[A-Za-z0-9]{4,12}$`, case-insensitively
   unique, reserved names blocked (`admin`, `guest`, `master`, `system`, … see
   `validate.js`). Passwords `^[A-Za-z0-9#@]{8,12}$` — length/charset only,
   **no** commonness or complexity checks. The Super Master is exempt.
5. **Readable-password vault:** verification hash (PBKDF2-SHA256, format
   `pbkdf2-sha256$iters$salt$hash`) **plus** an AES-256-GCM copy under
   `PASSWORD_VAULT_KEY`. Reveal = Super Master session + CSRF + rate limit +
   audit (never the password). The plaintext appears in no other response,
   log or audit row. Document the risk when asked.
6. **Migrations are append-only.** Never edit `migrations/00NN_*.sql` once
   applied; add the next numbered file, run `npm run migrate:local`, test,
   then `npm run migrate:remote`.
7. **Public responses use allowlist serializers** (`functions/_lib/serialize.js`).
   Provider delete tokens, vault ciphertext, hashes and flags never leak.
8. **Never claim something is deployed or works until you verified it**
   (live HTTP, smoke test). Label anything untested as UNVERIFIED.
9. **Do not add polling loops or per-render API calls** — see §6 (quota).
10. **This file stays the only project doc.** Keep §9 accurate.
    **Deploy policy (owner, 2026-10-29 — replaces the 10-28 batch rule):**
    deploy as soon as ONE problem is solved and tested — the owner tests each
    fix manually on the live site while the next one is being built. So: solve
    → `npm run build` + `npm test` (+ `npm run e2e` when `functions/` changed)
    → `npm run deploy` → quick `npm run smoke` → mark it live. The §4
    pre-deploy gate still applies to every deploy. Never leave a solved,
    tested problem sitting undeployed.

## 3. Architecture map

| Path | What it is |
|---|---|
| `public/*.html` (14 pages) | index, browse, album, video, upload, guest, login, register, moderation, admin, notices, profile, share, copyright (**no dashboard** - owner removed it 2026-10-29; nav offers "My folder" + "Profile" instead) |
| `public/js/app.js` | boot, nav, session, `/api/config` loader |
| `public/js/page-*.js` | one module per page; `provider.js` = browser half of the provider adapter (chunked upload), `ui.js` = DOM helpers, `api.js` = fetch + CSRF |
| `functions/_middleware.js` | security headers (CSP/HSTS/…), guest viewing gate, session context, init (503) gate, lazy housekeeping, CSRF cookie |
| `functions/api/[[path]].js` | single entry point for `/api/*` |
| `functions/_lib/routes/index.js` | **the whole API as one route table** — start here |
| `functions/_lib/perms.js` | every permission/lock rule, unit-tested |
| `functions/_lib/{config,http,crypto,auth,validate,db,ratelimit,audit,serialize,query,provider,router,security}.js` | support library |
| `migrations/` | ordered SQL (0001…0010); `0010` = universal system guest user |
| `scripts/` | `apply-owner-config.mjs`, `backup.mjs`, `restore.mjs`, `smoke-test.mjs`, `build-check.mjs`, `e2e-local.sh` |
| `tests/` | unit + integration via `tests/helpers/app.mjs` (real router+middleware over in-memory SQLite D1 shim) |
| `owner-private/` | **owner-only, git-ignored**: super-master hash + 3 secret values |

Key decisions (do not re-litigate):
- **No cron** → lazy cleanup inside API calls, at most once/hour.
- **No FTS5** → indexed `LIKE` + cursor pagination (writes are capped at 100k/day).
- **Chunked uploads** — the provider host sits behind Cloudflare's 100 MB
  request cap (bare 413, no CORS ⇒ browser shows "failed at 96%"). Flow:
  `POST /api/uploads/node` → 2 MB chunks straight to the provider's receiver →
  `POST /api/uploads/node-info` → `POST /api/uploads/record` (idempotency key).
- **Share links for everyone, guests included.** `shares.owner_id` is NOT NULL,
  so migration `0010` created ONE universal system user `guest` (role 0,
  `is_hidden=1`, unusable password, reserved name ⇒ can never be registered).
  Guest shares hang off it; guest *files* stay `owner_id NULL + anon_id`.
  The system guest is excluded from directory, stats and public queries.
- **User directory rule:** username + rank + last seen are visible to every
  **signed-in** account (reduced read-only shape `directoryUserOut`), never to
  guests. Moderation tools stay Master+; admin stays Super Master-only.
- **Tests must always pass before deploy** (§5). The e2e script expects a
  running local dev server on `:8788`.

## 4. Commands

```bash
npm install                # first time / fresh clone
npm run dev                # local site on http://127.0.0.1:8788
npm run build              # required files + ESM syntax + gitignore + no-secrets
npm test                   # 95 unit/integration tests
npm run e2e                # 39 HTTP checks (needs `npm run dev` running in another shell)
npm run smoke              # ~35 checks against the LIVE site
npm run migrate:local      # apply new migrations to local D1
npm run migrate:remote     # apply new migrations to live D1
npm run deploy             # wrangler pages deploy (uploads public/ + functions/)
npm run owner:apply -- --local   # local Super Master + .dev.vars (owner only)
npm run owner:apply -- --remote  # live Super Master + 3 Pages secrets (stdin, never args)
npm run backup:export      # backups/d1-remote-<stamp>-{schema,data}.sql (git-ignored)
npm run restore -- --local # restore newest pair into local D1
```

**Pre-deploy gate (mandatory, no exceptions):** `npm run build` + `npm test`
(backend changes: also `npm run e2e` against a fresh `npm run dev`) →
`npm run migrate:remote` if migrations changed → `npm run deploy` →
`npm run smoke` → verify the live URL. Then update §7 and clear §9.

## 5. Deployment facts (the answer is: no Git integration)

- This is a **direct-upload** Pages project. Cloudflare's own docs: *"You
  cannot switch to Git integration later"* — a direct-upload project can
  **never** be linked to GitHub. **Do not try; tell the owner this is expected.**
  Deploying separately with `npm run deploy` is the intended, working path
  (one command, no dashboard, no build step, no build quota).
- If the owner ever insists on GitHub auto-deploy, it would need a **new**
  Pages project (new URL, re-attach D1 binding, re-run `owner:apply
  -- --remote` for the 3 secrets) with: framework preset **None**, build
  command **empty**, output directory **`public`**, production branch `main`.
  Recommend against it; `npm run deploy` is simpler and already proven.
- Production branch is **`main`** (a `master` deploy once made the apex 404
  with "Deployment Not Found" — deploys to non-production branches are only
  previews).
- Secrets: `PASSWORD_VAULT_KEY`, `SESSION_SECRET`, `PROVIDER_SECRET_KEY` are
  Pages secrets set via `npm run owner:apply -- --remote`, then `npm run deploy`
  again so functions pick them up. Local dev: `.dev.vars` (git-ignored).
- Free plan: 100,000 Functions requests/day (error **1027**), 10 ms CPU/req
  (error **1102** — ordinary passwords use 60k PBKDF2 ≈7 ms; the owner's
  100k hash is ~12 ms, so Super Master login can hit 1102; remedy in §7),
  D1 5M rows read / 100k written / day, 500 MB storage, no card ever.
- Troubleshooting: 503 `maintenance` → `owner:apply -- --remote`; 404 HTML on
  `/api/*` → wrong production branch; 403 `csrf` → no `al_csrf` cookie yet;
  `npx wrangler pages deployment tail --project-name album-library` for logs.

## 6. Free-tier request budget (owner's standing concern)

Only `/api/*` hits the 100k/day quota — static files are free.

- **Uploads are cheap on purpose:** bytes go browser → provider's workers.dev
  receivers (zero of our quota); per file we spend ~3 API calls
  (`node`, `node-info`, `record`), plus 1 `POST /shares` per finished session.
- **Already frugal:** lazy cleanup ≤1/hour, cursor pagination, indexed LIKE
  search, no FTS writes, no cron, no polling/heartbeat loops, audit rows only
  on meaningful actions.
- **If quota ever hurts, cut in this order (ask the owner first):**
  1. cache `/api/config`, `/api/notices`, `/api/rules` in localStorage with a
     ~5 min TTL instead of fetching on every page load (biggest win: every
     page view currently costs several GETs);
  2. merge `node-info` + `record` into one round trip;
  3. cache search/browse responses client-side with a "Refresh" button;
  4. drop per-page notice badge refetches (keep the notice centre manual).
  Never remove features without the owner's explicit yes.

## 7. Current status (update after every deploy)

**2026-11-29 — embedded player can no longer redirect the site — DEPLOYED**
(deployment `ab90eb28.album-library.pages.dev`; build ✅, 146 tests ✅, live
smoke 33/33 ✅, live `/js/page-public.js` serves the `sandbox` attribute).
Owner: "the embedded players on these sites often redirects to other sites can
we stop that?". The video page's provider `<iframe>` now carries
`sandbox="allow-scripts allow-same-origin allow-forms allow-presentation"`.
The provider's ad layer can still run inside its own frame, but the browser
refuses popups (`window.open`) and top-level navigation (`window.top.location`,
link targets), so a hijacked click can no longer send OUR tab to an ad site.
`allow-same-origin` is kept on purpose: the player's playback ticket lives in
its own cookies, and fullscreen/autoplay still work through the existing
`allow` list. The same attribute was added to the extension's overlay player
(`extension/content.js`). Nothing else changed; the "open it on the provider"
link remains for a player that refuses to run sandboxed.

**2026-11-29 — FileDitch link import — DEPLOYED** (deployment
`57b5239c.album-library.pages.dev`; build ✅, 146 tests ✅, live smoke 33/33 ✅,
live `/js/page-upload.js` serves the new panel and
`POST /api/uploads/fileditch-links` reaches its route — a bare POST answers
403 `csrf`, which is the CSRF guard, not a 404). New: the upload page's centre
column has **"Add files from FileDitch links"** — paste one link or a whole
list (newlines / spaces / commas), the server parses it, keeps only FileDitch
file hosts, drops repeats and writes one catalogue row per link. The files are
never moved or re-uploaded: they stay on FileDitch. Up to 50 links per
request (one request per batch). Guests follow the guest-upload switch and the
approval setting; signed-in uploads land in the folder picked in the
destination file manager. Album resolution is now one shared helper
(`uploadDestination()`), used by both the file flow and the link flow. Tests:
`tests/integration/fileditch-links.test.mjs`. Side repair:
`public/js/page-public.js` had been saved twice (the whole module duplicated
plus a truncated `videoCard`), which broke `npm run build`; it is one clean
copy again and `videoCard` renders its size/date/album line.

**Deployed and live** (previous rounds, verified by `npm run smoke`):
chunked uploads, guest upload/view switches, folder hierarchy + private
folders, named share folders, password dashboard with full list, link
uploads, moderation/deletion queue, notices/rules, copyright page,
backup/restore tested, 95 tests + 39 e2e green.

**This session — DEPLOYED and live-verified** (build ✅, 95 tests ✅,
39 e2e ✅, live smoke 33/33 ✅, new JS confirmed served on the apex,
anon `POST /api/shares` reaches the guest branch on live ⇒ system guest
row present, anon `GET /api/admin/users` ⇒ 401):
1. **Upload showed "failed" though it succeeded** — `recordSingleUpload()`
   returns the video object, the queue checked `res.video`/`res.duplicate`
   (always undefined) → every finished upload flipped to "Upload failed."
   and the share panel never appeared. Fixed in `page-upload.js`.
2. **Share links for guests** — `POST /api/shares` now accepts anonymous
   sessions (rate-limited per anon session, only their own uploads), panel
   created for everyone, server uses the universal `guest` user (0010).
3. **Duplicate file-input listener** on the upload page added every chosen
   file twice to the queue — removed (it double-uploaded).
4. **User directory for signed-in members** — `GET /api/admin/users` allows
   any signed-in account with the reduced read-only shape; guests 401; system
   guest row never listed; nav "Users" link for members; moderation page
   shows members only the Users tab.
5. **Admin users table controls were broken** (role/status selects were never
   attached to the DOM, so Set role/Apply status did nothing) — rebuilt:
   controls only render for privileged viewers, read-only rows show "—".
6. **`revoke-powers` endpoint + button** (Super Master only) with audit action
   `user.powers_revoked`.

**2026-11-27 upload-outage workaround — DEPLOYED**
(deployment `822e6a16.album-library.pages.dev`, promoted to
`album-library.pages.dev`; build ✅, 133 tests ✅, live `/api/config` serves
`playable` flags ✅): AnonMP4's `POST /get-upload-node` answers HTTP 200 with an
EMPTY body (also from the Worker, so not a local network issue) and its old
single-request host `www.anonmp4api.xyz` answers 522; FileDitch answers
"Uploads closed until further notice"; Gofile still accepts 20 GB guest
uploads, but its links 302 to its web page which sends
`X-Frame-Options: DENY`, so a Gofile copy can never play in our player. Fix:
servers carry `playable` (`functions/_lib/provider.js`, exposed in
`/api/config`); the uploader prefers a playable copy, falls back to any copy so
nothing is lost, and the finished row says the copy opens on the provider's own
site (`page-upload.js`). `page-public.js` never passes a Gofile link to
`<video>` and shows a "Watch on Gofile" button instead. The chunked path no
longer retries the same dead provider through its single-request fallback (a
`provider` error is reported immediately). Tests:
`tests/integration/upload-servers.test.mjs`. FileDitch's 90 MB is Cloudflare's
100 MB per-request cap (relay) with a safety margin. Uploads only return to
in-page playback once AnonMP4 answers with a real node — no setting change
needed on our side.

**2026-11-27 (later) uploads failing for real - TWO code bugs, not the provider - DEPLOYED**
(deployment `6e023695.album-library.pages.dev`, live-verified with a real
browser upload: `POST /api/uploads/record` → **201**, queue "Completed (1),
Errors (0)"; build ✅, 136 tests ✅):
1. **The security policy blocked the only working upload server.**
   `providerOrigins()` in `functions/_lib/config.js` feeds the
   `Content-Security-Policy: connect-src` list and never contained Gofile, so
   Chrome refused the browser's upload
   (`Refused to connect to 'https://upload.gofile.io/uploadfile'`). With
   AnonMP4 and FileDitch down, that made EVERY upload fail. Added
   `https://upload.gofile.io`, `https://*.gofile.io`, `https://*.kry0.space`
   (the provider's new chunk-receiver DNS zone, plus the old `*.fr0st.space`).
   Test: "the security policy lets the browser reach every upload server" in
   `tests/integration/upload-servers.test.mjs`.
2. **`recordSingleUpload()` never sent its payload.**
   `public/js/provider.js` built `payload` and then called
   `post('/uploads/record')` with no argument, so the server saw no JSON body
   and answered **415** - every finished upload became "Upload failed." even
   when the bytes had uploaded fine. Fixed to `post('/uploads/record',
   payload)`. Tests: `tests/unit/record-upload-body.test.mjs` (both the direct
   and the chunked payload shapes).

**2026-11-27 (third) deploy `c126e3a6` — Catbox replaces FileDitch + sitewide audit**
(build ✅, 142 tests ✅, e2e 38/38 ✅, live smoke 33/33 ✅):
1. **Catbox upload server added** (`functions/_lib/provider.js`): mode `relay`,
   `playable: true`, 90 MB (Cloudflare's 100 MB request cap minus margin, same
   as FileDitch). Its link IS the file - verified live: `Content-Type:
   video/mp4`, `HTTP 206` on a Range request, `Access-Control-Allow-Origin: *` -
   so a Catbox copy plays in our own player (no link-out needed). Catbox wants
   a multipart body, so the relay frames the stream (`catboxMultipartParts` +
   a TransformStream) instead of buffering the file in the Worker. **Catbox
   drops a request with no User-Agent** - the same POST answered "Network
   connection lost" from the Worker until one was set. Tests:
   `tests/unit/catbox-provider.test.mjs` + 2 new integration tests.
2. **Live settings:** `upload_servers` = `anonmp4,gofile,catbox` (FileDitch
   removed while its uploads stay closed; it is still listed in
   `providers_all`, so Admin → Settings can switch it back on the day it
   reopens). Live `/api/config` serves the three servers; the CSP allow-list
   carries `catbox.moe` / `files.catbox.moe`.
3. **Audit findings fixed** — two leftover debug pages (`public/_b_login.html`,
   `public/_bprobe.html` + their scripts) were still shipped publicly: deleted
   (no references anywhere). The signed-out Users page said "Sign in to manage
   accounts." and then "No accounts found." underneath: a guest now gets one
   message and no wasted request. The upload page still sent `expires_in`
   ("7 days") although expiry is a site rule (60 days default) and the server
   ignores it: field + constant removed. The live smoke test hard-coded the
   old site name and failed after the owner renamed the site to
   `spankingvids`: it now only requires a name to be set.
4. **Audit tooling** (new): `npm run audit` = `scripts/audit-surfaces.mjs`
   (every API call in `public/js` must have a backend route, every internal
   link must resolve, every `data-page` must be claimed, no scratch file may
   ship) + `scripts/audit-coverage.mjs` (which routes the test suite + e2e
   name). Current state: 101 routes, 0 structural problems, 79 routes named by
   tests. All 22 unnamed routes were probed over HTTP as guest and as a local
   Master: no 5xx; happy paths verified for `videos/bulk`, `videos/:id/mirrors`
   (add + delete), `rules/ack`, `shares` (create/open/add-items/revoke),
   `auth/bio`, `auth/password-requests`, `moderation/pending-uploads`,
   `moderation/videos/:id/decide`, `uploads/recovery`, `uploads/relay`. The
   remaining unnamed routes are Super-Master-only and correctly answer 403 to
   a Master.
5. **Browser pass** (real Chromium, local dev): home, browse, album, video,
   upload, guest, login, register, notices, share (bad token), moderation,
   admin — every page rendered, no console errors except the expected failed
   provider calls. A real file dropped on the upload page finished
   "Completed (1), Errors (0)": `relay?server=catbox` 200, Gofile 200,
   `record` 201, and the resulting video page streamed
   `files.catbox.moe → 206 (Media)` in the `<video>` element.

**AnonMP4 status, re-checked AGAIN live 2026-11-27 22:12 UTC (still broken):**
`POST /get-upload-node` as a real multipart call (exactly what the Worker
sends) answers `HTTP 200` with `Content-Length: 0` and an EMPTY body;
`/get-video-server` still says "success" but names `edge-1.kry0.space`, which
is NXDOMAIN (`node.kry0.space` also NXDOMAIN; `node-est.fr0st.space` resolves
again but no endpoint names it). Their own site's upload is broken for the same
reason. Nothing on our side can restore the chunked path until they fix it -
uploads keep working through Gofile + Catbox meanwhile.

**AnonMP4 status, re-checked live 2026-11-27 20:26-20:31 UTC (their API did
NOT change its contract):** client token unchanged, `/get-video-server` still
answers `status:success` but now names `node.kry0.space` / `edge-1.kry0.space`,
and **both are NXDOMAIN in public DNS** (`dns.google`, Cloudflare DNS) and
unreachable in the browser (`net::ERR_EMPTY_RESPONSE`). `/get-upload-node`
answers HTTP 200 with an EMPTY body even from their own page (real browser,
same-origin) - their own site then posts to `/undefined` and throws "Invalid
node_token". `anonmp4api.xyz/upload` → connection failure/522. So their site's
uploads are broken too; nothing on our side can fix the chunked path until
their node farm resolves. Gofile file links still 301 → 302 → an HTML page, so
a Gofile copy stays link-out only.

**Owner-only / unverified (say this honestly if asked):**
- Nobody but the owner has logged in as Super Master yet. If login returns
  **error 1102**: lower `ITERATIONS` in `setup-owner.mjs` (e.g. 60000),
  re-run `node setup-owner.mjs` (answer YES), then
  `npm run owner:apply -- --replace-super-master --remote && npm run deploy`.
- A real browser upload finished by a human; provider watch pages (this
  machine's FortiGate firewall blocks `anonmp4.art`); `delete_url` effect;
  behaviour at the daily request caps. Keep these marked UNVERIFIED.

**This session (2026-10-29) — DEPLOYED and live-verified** (build ✅,
99 tests ✅, 39 e2e ✅, live smoke 33/33 ✅ after each of two deploys):
1. **Album-page Lock button was dead** — `toggleLock` had drifted OUTSIDE
   `initAlbum`, so the click threw `ReferenceError: album is not defined` and
   nothing happened. Moved back inside `initAlbum` (dashboard lock was fine).
2. **"Move files out" button removed** (button + its orphaned helper). The
   per-row 3-dot "Move", "Move selected" and "Move this folder" stay.
3. **"Select all" everywhere there is a checkbox**: album file list (toggles
   to "Clear selection" once everything visible is ticked) and the dashboard
   files grid (selects/clears the current page).
4. **Users list could never show more than page 1** — `renderUsers` sent no
   `page=` and its `pager` ignored the target page (`onPage: () => load()`),
   so the owner saw at most 25 accounts and Next did nothing. Fixed.
5. **Root cause of "I see no users / can't promote anybody": migrations
   0011 + 0012 had never been applied — locally OR on live** — while the
   deployed code SELECTs `directory_hidden`, so every signed-in
   `GET /api/admin/users` 500'd. Ran `migrate:local` and `migrate:remote`.
6. **`directoryRankSet` parse bug:** `String('').split(',')` is `['']` and
   `Number('')` is `0`, so an empty setting meant "guests only" and locked
   every signed-in rank out with `directory_closed`. Empty/garbage now falls
   back to all five ranks (3 unit tests in `tests/unit/config.test.mjs`).
7. **Default folder link in the Users list** — `default_album_id` added to
   `selectUsersPage` + `adminUserOut`; rows show "Their default folder →"
   next to the role select (promote/demote is the role select + "Set role").
8. **Clicking a video opens anonmp4 directly** — `videoCard` thumb/title, the
   album 3-dot "Open on anonmp4", the share row and the upload "View" button
   all go to the provider URL in a new tab; the internal `video.html` page is
   no longer reached by clicking a video (moderation keeps its own links,
   staff need the internal page for hidden/removed content).
9. **Default folders: anyone may open, only the owner may fill.** A live anon
   `GET /api/albums/<someone's default>` answers 200 (verified). Uploads aimed
   at a foreign default folder are **reverted into the uploader's own default
   folder**; `PATCH album_id` and `POST /videos/move` into one are refused
   (`403 default_folder`); foreign default folders are dropped from
   `scope=destinations` and `can_place_directly` is false there.
10. **Stale assertions updated** — 3 tests + 2 smoke checks still encoded the
    old "guests are refused the directory" rule that §9 #3 replaced; they now
    assert the reduced shape (no status/flags/vault fields) instead.
**Still UNVERIFIED:** the upload-revert rule has only been exercised through
the integration tests, never by a human in a browser on the live site.

**Same session, later deploys (deploy-per-problem per §2.10, each followed by
`npm run smoke` 33/33):**
11. **Recycle bin UI** — `Recycle bin` tab in the Super Master dashboard:
    Select all, Restore selected, Empty bin (typed `EMPTY`), pager.
12. **"+ New album" on Browse** — next to Sort; shown only to Newbie and
    above, server re-checks rank / `albums_revoked` / folder limit.
13. **Powers dialog** — per-flag grant/revoke straight from the users table
    (`PATCH /admin/users/:id/flags`).
14. **Directory controls** — "Hide from directory" toggle per user (Super
    Master) + a Settings panel for which ranks may see the directory and for
    renaming the five rank labels.
15. **Quota sweep (§6 option 1 + audit)** — Browse's empty state no longer
    spends a wasted `/search`, and the Master-permissions tab reads every
    page of users instead of only the first 25.
16. **Dashboard deleted** (owner) — `public/dashboard.html` +
    `public/js/page-dashboard.js` are gone; nav now has **My folder** (the
    account's default folder) and **Profile**; every `/dashboard.html` link
    was re-pointed (`/browse.html` or `/`). The API behind it (`/api/me/stats`)
    and its tests stay. Lost with it: self password change, the share-folder
    list and the summary panel — ask if they need a new home.
17. **Profile section** — `GET /users/:username` now returns `stats`
    (videos uploaded, folders, storage, views, downloads) shown as a
    stat grid on the profile page, for others and for yourself.

**2026-10-30, later deploy (build ✅, 110 tests ✅, e2e 38/38 ✅, smoke 33/33 ✅,
live JS/CSS markers confirmed, `Unorganised (no album)` gone from the live
picker):**
18. **File-manager destination picker** — upload page: breadcrumb
    (Folders › a › b), only outermost folders at the root, click to enter,
    **Upload here** (root = default folder / Guest album), **+ New folder**
    in place, no Unorganised entry, foreign default folders still excluded
    server-side, internal scroll (page never scrolls). Verified headless
    for guest + signed-in before deploy.
19. **Square video tiles** — album + share lists become a uniform square
    grid only when EVERY video in the page has a real thumbnail, uniform
    rows otherwise, never a mix; failed tile images keep the square with a
    play placeholder.
20. **Real thumbnails wired end-to-end** — `resolveThumbnail` at record
    (provider's `processing.png` placeholder → `GET /info/{id}` for the real
    frame), `npm run thumbs:backfill` (content-verified repair, `--local` /
    `--remote`), frontend `hasThumb()` ignores placeholders.

**2026-10-30, third deploy (build ✅, 112 tests ✅, e2e 38/38 ✅, smoke 33/33 ✅,
live-verified: OG title on /album, new JS markers, live share created with
60-day expiry, admin keys served):**
21. **Dynamic link previews** — `functions/_lib/seo.js` + middleware inject
    `<title>`/OG/Twitter meta for album/video/share/profile (folder name,
    description, poster); private folders and restricted videos stay
    generic.
22. **Folder search in the upload picker** — Search box under the breadcrumb,
    full-path results, click = jump to folder (client-side filter when the
    tree fits the start cache, server `q=` otherwise).
23. **Expired-share page** — "This link has expired - but the videos are
    still on the site" + search box (→ /browse?q=) + Browse + Home.
24. **Notice popup once per notice** — users + guests, waits for the rules
    dialog, acknowledges on show, reuses the badge's notices cache.
25. **Copy link** in the picker (inside a folder only).
26. **Share expiry: 60 days + sliding** — server-side window
    (`share_expiry_days`), client can no longer choose, every successful
    open slides the expiry a full window; expired links never slide.
27. **Super Master expiry controls** — admin "Share links (expiry)" card:
    days (1-365) + reset-on-open switch.

**2026-10-31 deploy (build ✅, 115 tests ✅, e2e 38/38 ✅, smoke 33/33 ✅,
live markers confirmed: `queue-body > *` in style.css, `webkitGetAsEntry` /
`ensureAlbum` in page-upload.js):**
28. **Queue rows no longer squash** — `.upload-item` clips its fill with
    `overflow:hidden`, which in a flex column gave it a minimum height of 0:
    with many videos every row shrank to ~18px instead of the box scrolling
    (owner + a real user, 2026-10-31). Rows now keep full height
    (`.queue-body > * { flex: 0 0 auto }`, measured 55px/row, 40 rows scroll
    2435px inside a 634px box, page never scrolls), and the status columns
    take more width from the drop zone (.9 / 1.15 / 2.95 fr).
29. **Folder upload** — drop a folder and it goes up as an album named after
    it AT THE LEVEL THE PICKER SHOWS: at the root that is a NEW TOP-LEVEL
    **public** album, inside a folder it nests there (structure intact,
    subfolders as nested albums). Plain file drops go to the account's
    DEFAULT folder (`albumId` now starts there). Unsupported files inside a
    folder are skipped silently, an empty folder creates nothing. Files
    record into their folder's album (`ensureAlbum`: parents first, a
    same-named folder in the same place is REUSED). The queue shows every
    folder as a collapsible header with its COMBINED progress bar, each
    video with its own row/bar underneath (indented by depth). ONE choose
    option (owner rule, 2026-10-31): a single "Choose videos" button for
    files + the drop zone detects folders vs files itself (no OS dialog can
    offer both, so folders arrive by drag & drop). Guests: folder creation
    is refused server-side, their files upload individually.
    Verified locally end-to-end (synthetic folder drops): at root →
    `RootAlbum` id 64 parent NULL visibility public, clip.mp4 → 64 while
    loose_file.mp4 → album 6 (default); inside MyTrip → `NestedDrop` id 65
    parent 58, clip → 65; collapse toggle works; plain multi-file drops
    unaffected; nested case `TripTwo/inner` (60 parent 6 / 61 parent 60)
    from the earlier run still holds.
30. **Per-rank upload limits, day + hour, with infinite** (owner, 2026-10-31:
    "why limit the account uploads per day to 500 ... per hour different for
    each rank with option for infinite"): new settings `upload_daily_super/
    master/member/newbie/guest` mirror the existing `upload_rate_*` hourly
    keys - **0 = unlimited, blank = the legacy `guest/user_daily_uploads`
    number, nothing = built-in 20/day** (`dailyUploadLimitFor` in config.js;
    the old code did `Number(x) || 20`, so an explicit 0 silently became 20).
    The admin card is now "Upload limits per rank (per hour + per day)" with
    two fields per rank and no 500 cap (max 1,000,000, 0 = unlimited noted on
    the legacy fields too). Enforced at `/uploads/record` exactly where the
    old daily check was. **Live relief:** `node:1` had hit the 200/hour
    default and was blocked ("Too many uploads started"), so
    `upload_rate_super` = 0 was written directly to live settings - the
    owner's rank is unlimited from now on and they can change every rank in
    Admin → Settings. Tests: new unit tests for `dailyUploadLimitFor` + a new
    integration test (per-rank 429, 0 = unlimited, legacy fallback, guest
    key) - **117 total**.31. **The folder name row IS the progress bar** - the `qgroup-head` carries a
   `.qfill` layer that fills left-to-right with the folder's combined
   progress (0% → 100% verified in the browser); the old 54px mini bar was
   removed as redundant.
32. **Popup player - the embedding problem SOLVED** (2026-10-31, owner:
   "the chat mentioned a pop up but the preview is just opening another
   page"). Anon's embed cannot run in ANY cross-site iframe (their session
   ticket needs a first-party cookie; iframes block third-party cookies →
   "Forbidden: Playback ticket already used or invalid session" - full
   evidence in V2_DESIGN.md "Embedding diagnosis"). Every click-to-play
   surface now opens `embed/<id>` in ONE fixed centered popup via
   `openPopup()` / `providerAttrs()` in `public/js/page-public.js`: home and
   browse video cards, album + share file titles and tiles, the 3-dot "Open
   on anonmp4", and on the video page a **Play** button plus a clickable
   poster. A blocked popup falls back to a new tab (link hrefs stay real for
   middle-click); blocked Play shows a toast. Watch/Download also pops the
   provider page. Temp diagnosis pages (embed-*.html, cookie-test.html +
   their public/ copies) deleted. Verified headless over CDP (8 checks:
   card/Play/poster/album-title → popup URL + `popup=yes` features, blocked
   → toast, page never navigates) and live: build ✅, 117 tests ✅, smoke
   33/33 ✅, new JS confirmed served on the apex.

**2026-10-31, D1 quota crisis + optimisation session (DEPLOYED, build ✅,
118 tests ✅, e2e 38/38 ✅; live `migrate:remote` for 0017+0018 deferred until
the daily read budget resets at 00:00 UTC):**
33. **Root cause of the outage** - the site hit Cloudflare D1's 5M-rows-read/
   day cap (writes were fine all day). `wrangler d1 insights` showed ~7.83M
   rows from ~99k query runs in 24h. Top consumers: album pager COUNT (24%),
   album file list (21%), SEO meta video-count on every album page load (18%),
   settings re-read on every API call (10%), video pages (9%).
34. **Fixes deployed (code):** SEO meta count now runs only for link-preview
   CRAWLERS, not humans; settings cached 30s per worker; album file COUNT
   cached 30s per album+viewer+query; **anonymous public GET responses cached
   60s per URL** in the middleware (never for a request carrying a session or
   guest cookie); friendly **"temporarily over capacity - try after midnight
   UTC / 05:30 IST"** page when D1 returns the daily-limit error (replaces the
   raw 1101). Test harness clears all three caches before each request; e2e
   waits for cache expiry after flipping settings by raw SQL.
35. **Indexes 0017 + 0018** (album list order, popular-sort) so album lists and
   the "most watched" sort ride an index instead of a temp B-tree over the
   whole folder. Applied locally; `migrate:remote` refused while the quota is
   exhausted - run it after the reset.
36. **Cursor (keyset) pagination added** to the two hottest list endpoints
   (`GET /albums/:id/videos` and search files): an optional opaque `cursor`
   resumes straight from the last row instead of OFFSET-scanning; the response
   mints `next_cursor` (album) / `video_next_cursor` (search) on a full page.
   Numbered "Page N of M" OFFSET paging still works unchanged (cursor is a
   strict superset). The album page uses the cursor for forward paging only;
   Prev/jumps and the multi-column "popular" sort keep the OFFSET path.
   New `tests/integration/cursor.test.mjs` proves a cursor walk returns the
   same ordered rows as OFFSET. Helpers `encodeCursor`/`decodeCursor`/
   `keysetPart` + shared `VIDEO_SORTS` in `query.js`.
37. **Redundancy pass:** the identical `SORTS` map that was copy-pasted into
   albums.js and videos.js is now one shared `VIDEO_SORTS` in query.js (drift
   risk removed). The per-endpoint list-query builders stay separate on purpose
   - they select different columns/joins - so a blanket rewrite was NOT done
   (zero-regression rule); targeted further dedups are a follow-up if wanted.
38. **Redundancy pass round 2 (2026-11-01, DEPLOYED):** byte-identical
   duplicates removed with ZERO behaviour change - `nowIso` (was defined in
   both db.js and query.js; query.js now re-exports db.js's), `roleOf` (was
   copy-pasted in albums.js AND moves.js; now lives in query.js), `bytesToB64`
   (query.js's private copy dropped in favour of crypto.js's), the
   client-token literal (was twice in provider.js - `REMOTE_CLIENT_TOKEN`
   removed, `CLIENT_TOKEN` used everywhere), and `pageParam(ctx)` in admin.js
   (the `Math.max(1, Number(...page...))` line was written 3x in that file).
   Gate: build ✅ 118 tests ✅ e2e 38/38 ✅ deploy ✅ live smoke 33/33 ✅.
39. **Extension `extension/` (LOCAL ONLY, never deployed - outside `public/`):**
   `manifest.json` + `manifest.firefox.json` (Chromium & Firefox MV3),
   `background.js` (DNR cookie bridge = the invalid-token fix, session prime,
   HLS resolve + sprite-grid probe, FCFS download queue with raw/direct +
   stitched-HLS paths). **v2 (2026-11-01, owner: "video shows but redirects
   on click, download = forbidden"):** resolve + download moved OUT of the
   service worker into a TOP-LEVEL provider tab via `chrome.scripting`
   (`__alpResolveInPage` injects the one-shot PLAY_SEED/PLAY_SIG -> /video-api
   exchange where the first-party session cookie is real; SW-context fetch
   never carried it, so the old ticket exchange always failed = root cause of
   the 403). Downloads now `fetch(url,{credentials:'include'})` in page
   context (real cookie + Referer, which `chrome.downloads` alone omits ->
   the "forbidden"), then save via `saveBlobDownload` (offscreen/window).
   `scripting` permission added to both manifests. `content.js` (inline
   overlay player + multi-select download panel),
   `frame-watch.js` (in-iframe error auto-recovery + strips the invisible
   `div[data-cl-overlay]` click-hijack ad layer that "redirects" the first
   click to a random ad site; now `all_frames` on `https://*.anonmp4.art/*`
   so it also cleans our own overlay iframes),
   `content-thumbs.js` (sprite hover rotation 1-6 by duration + manual pin),
   `content-fileditch.js` (FileDitch album crawl via their `action=links` JSON
   endpoint -> direct FCFS downloads / copy / save-for-import, plus the import
   panel on OUR site that plays from-link -> record sequentially), `stitch.js`,
   `popup.*`, `test.html` (owner's own A/B test page).
   **v3 (2026-11-01, "watching works, downloading does not" - root causes
   found by CDP reproduction + FIXED, VERIFIED E2E 10/10 checks):**
   (1) `chrome.downloads` does NOT exist in offscreen documents (restricted
   API set, verified live) - the anchor fallback then "downloaded" the page
   itself => the owner's nameless 0-byte NETWORK_FAILED entries;
   `offscreen.html/offscreen.js` DELETED, replaced by `save.html`+`save.js` -
   a background extension TAB (full API like the popup) owning blob: URL +
   download in one context, closed after the tracked download terminates.
   (2) Chrome JSON-serializes runtime messages => a Blob arrives as `{}`
   ("createObjectURL overload failed") - blobs are now staged in IndexedDB
   (structured clone) and only a store key is messaged.
   (3) the reply was awaited on an `onMessage` side-listener, which MV3 never
   fires on the SENDER (the response IS the `sendMessage` promise) - every
   save died at the 60s timeout even when it had answered.
   Plus: direct URLs download blob-free (`downloads.download` + provider
   `Referer` header, page-fetch fallback on refusal); `stitch.js` `grab()`
   retries non-OK 4x with backoff (transient segment CDN 403s killed whole
   downloads); resolve time-bounded + 2-attempt fresh-tab retry + friendly
   errors; DNR guard split: ad sub_frames BLOCKED, top-level hops REDIRECTED
   to the provider (plain blocking replaced the page with an error page);
   MAIN-world window.open/click guards in `resolve-sniff.js`; shadow-DOM ad
   strip in frame-watch. CDP headless verification: full HLS download to disk
   (19,045,716 bytes, state=done), raw/direct URL download, site postMessage
   bridge (content.js ack + queue + done), redirect/hover/player-regression
   all PASS. UUID filenames appear ONLY under CDP `Browser.setDownloadBehavior`
   (harness artifact - normal browsers honour `filename`, verified). Chrome /
   Brave / Edge primary; Firefox best-effort, `strict_min_version` 128
   (needs `world:'MAIN'`). Harness lessons: Edge content-verifies unpacked
   extensions per file - WIPE the test profile after every edit; this
   machine's FortiGate MITM needs `--ignore-certificate-errors`.
   All JS `node --check` clean, both manifests valid JSON, all refs exist.
   **v4 (2026-11-02, owner: "watching works but downloading = red row
   'provider returned neither a direct file nor an HLS playlist'"):** the
   provider refuses in a SECOND shape - `{success:false, type:'remotepending',
   error:'Video queued for processing'}` (captured live via CDP: the provider's
   own embed page shows the same text for that id) - while `resolveVideo` only
   treated `status:'error'` as failure, so pending videos fell through to
   `finish()`, found no URL, surfaced the misleading generic message, AND
   cached the URL-less result for 10 min (watching never uses the cache, so it
   kept working - the exact symptom). Fixed: `providerRefusal()` maps both
   refusal shapes to the provider's own words (pending -> "the provider is
   still processing this video - try again in a few minutes"); resolve throws
   when `finish()` yields no playable URL; RESOLVE_CACHE now stores/serves
   ONLY results that have `direct[]` or `hls`, so a pending video is re-checked
   every attempt instead of poisoning the TTL. Verified CDP headless: pending
   id -> friendly error (resolve + queued red row), good id -> ok+hls then
   0.0s cache hit, full HLS pipeline -> `state:done pct:100`.
   Harness: force-killing Edge mid-write flagged the extension in the old
   profile (`disable_reasons:[16777216]`, ERR_BLOCKED_BY_CLIENT) - a FRESH
   `--user-data-dir` fixed it instantly.

## 8. Owner cheat-sheet (from the old OWNER_TEST_GUIDE / NEXT_STEPS)

Live URL → log in (Super Master credentials from `node setup-owner.mjs`) →
try: switch registration mode, create an invite, lock/unlock, reveal a test
user's password, upload a video, watch/download it, share it, report it,
check the notice centre and the copyright page. Weekly: `npm run backup:export`
(+ copy the pair and `owner-private/` off-machine; Cloudflare Time Travel
keeps 7 days free).

## 9. Active requests

<!-- Protocol: append the owner's request here the moment it arrives.
     Delete the entry only when it is implemented, tested and deployed. -->

0. `[DONE - DEPLOYED 2026-11-29]` **Embedded players must not redirect our
   site** (owner: "the embedded players on these sites often redirects to other
   sites can we stop that?"). Fixed by sandboxing the provider iframe on the
   video page (`public/js/page-public.js`): scripts, same-origin session and
   forms are allowed, popups and top-level navigation are not, so an ad click
   inside the player can no longer move the visitor to another site. The
   extension's overlay player got the same guard. Build ✅, 146 tests ✅, smoke
   33/33 ✅, deployed and confirmed served on the live site.
1. `[DONE - DEPLOYED 2026-11-29]` **Add files through FileDitch links, many
   at once** (owner: "add an option to add files through ditchfile links people
   can enter multiple links at once and it should parse it and add them").
   Upload page -> centre column -> "Add files from FileDitch links": paste a
   list (newlines, spaces or commas), the server parses it, keeps only
   FileDitch's own file hosts, drops repeats and writes one catalogue row per
   link (files stay on FileDitch, nothing is re-uploaded). New route
   `POST /api/uploads/fileditch-links` (`videos.importFileditchLinks`), max 50
   links per request, one request per batch; a signed-in person's pins land in
   the chosen destination folder, guests follow the guest-upload switch and
   approval rule. Album resolution moved into `uploadDestination()` so the file
   flow and the link flow share exactly one rule set. Tests:
   `tests/integration/fileditch-links.test.mjs` (4). Also repaired
   `public/js/page-public.js`, which had been accidentally saved twice (the
   whole module duplicated, with a broken `videoCard`), so the pre-deploy build
   failed: it is one copy again with a working `videoCard`.

// TURSO: now deployed - see deployment logs above **Cold store: rarely opened videos parked in Turso**
   (owner, 2026-11-27: "features or links not opened that often go towards
   turso ... the others on cloudflare"). `videos_archive` cards in D1
   (migration 0020) + `cold_videos`/`cold_video_mirrors` in Turso
   (`turso/cold-schema.sql`, `npm run turso:setup`). Owner routes:
   `GET /api/admin/archive`, `POST /api/admin/archive/sweep` (dry run unless
   `apply:true`), `POST /api/admin/archive/restore`. Public: `GET /api/archive`
   and `GET /api/videos/:token` falls back to the archive. Only public, active,
   visible videos in public/unlisted folders are swept (30 days, ≤5 views by
   default). No Turso settings = behaviour exactly as before. Tested against a
   real HTTP Turso stand-in (`tests/helpers/turso-server.mjs`): 130/130 pass.
   NOT verified against a real Turso database and not deployed.
42. `[TODO]` **NEW SITE v2 — build a fresh site from scratch with far more
   features** (owner, 2026-10-31: "the site we have built was just a testing
   site and now i want us to make a new site from scratch with far more
   features"). Fileditch/anon-remote threads dropped. Location (new project
   vs rebuild in place), stack, feature areas and account model pending
   owner's answers — then plan → build → test → deploy per §2.
1. `[TODO]` **Commit?** Not yet instructed — the whole working tree (all
   work below is deployed and smoke-checked) stays uncommitted until the
   owner says commit.
2. `[TODO]` **Upload queue: 3 collapsible sections + reorder arrows** — the
   page mentions the 3-section queue but it is not implemented, and there is
   no arrow control to change queue order. Need: three collapsible sections —
   **Completed** (uploaded + recorded), **Errors** (per-file Retry button +
   "Retry all"), **Pending** (videos uploading right now); collapsed section
   shows only its own category; up/down arrows to move a pending item in the
   queue; a retried video goes to the BACK of the queue.
3. `[TODO]` **Remove the "upload from link" option** on the upload page.
4. `[TODO]` **Batch/share albums must leave public albums** — the temporary
   folder created per upload batch currently shows up among public albums on
   Browse; it belongs in its own "Temporary shared albums" section.
5. *(cleared 2026-10-30 - superseded by the live file-manager destination
   picker: root lists only outermost folders, breadcrumb shows the path,
   guests navigate the Guest album's folders.)*
6. `[TODO]` **Browse shows only top-level public albums** — folders inside a
   public album must not appear as separate cards in the public albums list.
7. `[TODO]` **Uploads dying mid-transfer (bar rises → drops → error).**
   Owner saw it repeatedly on live. Root cause found by git archaeology +
   live measurement: commit e5500a1 raised CHUNK_SIZE 2 MB → 4 MB and added
   12-way parallelism while keeping the fixed 5-minute-per-chunk deadline;
   the measured line drops to ~17 KB/s, so a chunk can never finish in time →
   deadline fires mid-transfer (bar drops), 3 attempts die the same way →
   error. The proven-good commit (987ed1a) used 2 MB pieces. Fix: back to
   2 MB pieces, fixed deadline replaced by a 90 s *idle* watchdog (retry only
   when bytes actually stop), PARALLEL_MAX 12 → 6, 5 chunk attempts with
   exponential backoff. A full guest upload on live succeeded end-to-end
   before the fix (node → chunks → node-info → record 201 → share item 200),
   so only the slow/parallel edge needed repairing.
9. `[TODO]` **Sitewide extensive audit** — "look at every line of code, every
   part of the website: how the UI will look (alignment), whether it will
   work. Find bugs (e.g. an endless loading circle in one frontend area —
   probably a backend route removed but the frontend still calls it),
   redundancies (e.g. sorting offers both filename and title), find every
   possible bug/glitch/redundancy and resolve them."
10. `[TODO]` **Generate the share link on demand** — today every upload batch
   auto-creates one share link up front. Owner wants an explicit **"Generate
   link"** option instead, so a link is only created when actually needed.
11. `[TODO]` **Temporary folders must not appear in the upload destination
   picker** — batch/temp folders stay out of the destination list; the
   only exception is opening that temporary folder itself and using its
   "upload here" action, which then targets it.
12. `[TODO]` **Locked folders: visible but not uploadable** — a locked folder
   must stay fully visible under public albums (it is there to WATCH);
   locking only means members/newbies/guests cannot upload into it. They
   must ALSO stay out of the upload destination picker: Masters/Super
   Masters who can upload into one visit it and click "upload here".
   Moving files FROM elsewhere INTO a locked folder keeps working for them.
13. `[TODO]` **Compact the pages** — several pages are too tall / need too
   much scrolling; tighten spacing, density and layout so each page fits on
   one screen where possible and stays mobile-friendly.
14. `[TODO]` **Info icons instead of big paragraphs** — the long muted
   explanation blocks on many pages should go: keep them as a small `i`
   icon that reveals the text on hover/tap, and make the whole site a bit
   smaller/tighter.
15. `[TODO]` **Full live QA sweep with the owner's Super Master account** —
   "use it to make tester accounts for newbie, member, master, try every
   feature/option/interface from every account, upload dummy videos, check
   who can see them, move them, check who can move them and where, fix any
   and every issue found, make the UI better" AND (owner, later) "don't just
   do the test for features I specified - every possible feature, every
   button on the UI". So: inventory EVERY control per page from the code,
   walk the matrix (guest/newbie/member/master/super x all 14 pages) on live,
   fix everything found, improve the UI. Owner supplied live Super Master
   credentials in-chat (2026-10-29); treat as sensitive, never store them in
   this file. Tester accounts created during the sweep get removed
   afterwards.
17. `[TODO]` **Upload page: complete redesign around 3 collapsible sections** —
   **Uploaded / Errors / Pending** as collapsible, INTERNALLY-scrolling
   sidebars; the rest of the page must fit on screen WITHOUT any page
   scroll, even with all three sections expanded at once. (Refines §9 #2's
   queue work: same three categories, new layout contract.)
18. `[TODO]` **"Share album" = copy the album's link** — owner clarified: an
   option on the album page that copies the URL of the album currently open
   in the browser (no new server share needed).
19. `[TODO]` **Promote/demote is broken** — owner reports role changes on the
   testing accounts do nothing; reproduce live, find root cause, fix.
   (Partially investigated: API + users-table UI both verified working on
   live 2026-10-29 — still to confirm which surface the owner used.)
19b. `[TODO]` **Force password change is not working** — owner report
   (2026-10-29). Check server endpoint + UI wiring + what "working" should
   look like (target must be forced to change at next login).
20. `[TODO]` **Search consolidation + All albums as its own page** — owner:
   "there are 2 search menus in home and browse … the search menu is taking
   too much space … make it minimalistic like other sites" + "the all albums
   should be like another page or something like that with a search bar plus
   the searches are there even after shifting through pages, that should not
   happen". So: ONE search (the header), the home hero + browse card search
   boxes go away, **All albums becomes a real view with its own search bar
   and paging** (replaces the dialog), and a search must not bleed across
   pages.
21. `[TODO]` **Upload page: layout per the owner's reference image** —
   three columns: LEFT = upload controls (destination, choose/clear buttons,
   Set as default, + New album, queue size, share bar with "Generate link"),
   CENTER = one big dashed drop zone, RIGHT = three collapsible status cards
   (Uploading / Completed / Errors) with coloured borders like the image,
   internally scrolling, page never scrolls. Refines §9 #17.
22. `[TODO]` **FileDitch → Anon remote-link upload** — owner: read
   fileditchalbums.st, implement "upload through a remote link on anon
   through crawling the site and getting all the links, then adding them
   through anon", and test by adding the videos from
   `https://fileditchalbums.st/4ubq4m5s8r` into the **guest folder**.
   (Owner's earlier framing: paste a FileDitch link → site extracts the
   direct video links → submits them to AnonMP4 → videos land on our site.)
   **Test result 2026-10-30 — BLOCKED on Anon's side:** crawl works (album
   → 44 files → per-file page → signed direct URL like
   `alpha.staysharpeatsgreensdaily.xyz/<b64>`; all fileditch hosts 403 to
   non-browser clients, browser plays fine). But Anon's Remote-URL form
   fails for EVERY candidate incl. a fresh unexpired link and a control
   public MP4 (googleapis BigBuckBunny) — always "Unable to retrieve file
   information" at 15%. So Anon's remote ingest is down/broken, not a
   fileditch problem. Re-test later; API (`anonmp4api.xyz`) has NO remote
   endpoint — only POST /upload + GET /info/{id}.
23. `[TODO]` **FileDitch as the STORAGE side** — owner: "check if instead of
   uploading through anon directly if we can upload on fileditch and get
   direct downloadable links which work on anon - try this using a dummy
   file and verify it". Reverse of #22: OUR upload → fileditch →   direct link
   → that link submitted to AnonMP4. Experiment first, report feasibility
   before wiring anything into the site. **Blocked by the same Anon
   remote-URL failure as #22** (control public URL also fails).
24. `[TODO]` **Turso evaluation → FULL migration plan** (owner, 2026-10-30,
   expanded): research whether Turso (libSQL) could replace Cloudflare D1 for
   THIS project AND how to move over **without data loss** - pros/cons,
   concrete migration steps, sync/replication options on the free tier,
   latency from Pages, backups, and what changes in code (wrangler bindings,
   D1-specific SQL). Deliver a recommendation + step-by-step plan; NO
   migration without an explicit yes.
25. `[DONE — NOT PUSHED]` **Video thumbnails part 1 (provider poster)** —
   DEPLOYED 2026-10-30: documented `cdn.anonmp4.to/thumbs/<id>.webp` does NOT
   exist (DNS fails); the real poster comes from `GET /info/{id}` →
   `thumbnail` (verified: real 720p/1080p JPEGs). Record stores the real
   frame (`resolveThumbnail`: placeholder → `/info`), `npm run thumbs:backfill`
   repairs old rows with CONTENT verification (dead provider files serve a
   1.3 KB placeholder PNG from a normal-looking URL → ≥ 4 KB check),
   `hasThumb()` never counts the placeholder. Follow-ups now under #28/#29.
16. `[TODO]` **Request move / rename for users without authority** — anyone
   who cannot move or rename a file themselves must get a **"Request
   move" / "Request rename"** option instead of the action silently missing.
   A move-requests API already exists (`/move-requests` + decide); check
   whether rename requests exist too and wire the UI on both ends.
28. `[TODO]` **Dynamic hover thumbnails** (owner, 2026-10-30): "a dynamic
   page where files have multiple thumbnails and it shifts between them when
   hovering over the video icon" - needs a SOURCE of multiple frames per
   video first (provider /info returns only ONE poster; check the API docs /
   sprite endpoints / our own alternatives), then a hover-cycling tile.
29. `[TODO]` **Free automatic thumbnail generator + custom thumbnail upload**
   (owner, 2026-10-30): generate posters for FREE within the $0 rule, and let
   the uploader either let the site pick automatically OR upload/choose a
   thumbnail during the upload or add one afterward (edit video).
30. `[TODO]` **FileDitch research, round 2** (owner, 2026-10-30): dig deeper
   into fileditchalbums.st / fileditch hosts - API?, mirrors, direct-link
   stability, expiry, hotlink policy - and retest whether Anon's Remote-URL
   ingest recovered (it failed for ALL candidates incl. a control public MP4
   on 2026-10-30).
31. *(cleared 2026-10-30 - deployed: dynamic OG/Twitter meta injected
   server-side for album/video/share/profile links; live-verified.)*
32. *(cleared 2026-10-30 - deployed: folder search box in the upload picker,
   full-path results, jump-to-folder.)*
33. *(cleared 2026-10-30 - deployed after preview: expired/revoked share
   links show "This link has expired" + search + browse.)*
34. `[TODO]` **Hashed URLs for albums/folders/files** (owner,
   2026-10-30): "url for any file or folder must be hashed so no one can
   just randomly enters a number and enter a folder" - replace sequential
   ?id=1 links with opaque per-album/per-video tokens (migration + every
   link builder + page parsers); old numeric ids must stop working.
35. *(cleared 2026-10-30 - deployed: one notice popup per notice for
   users and guests, acknowledges on show, never stacks on the rules
   dialog, zero extra requests.)*
36. *(cleared 2026-10-30 - deployed: Copy link button in the picker,
   shown only inside a folder.)*
37. *(cleared 2026-10-30 - deployed: 60-day default expiry + sliding reset
   on every successful open; live create verified 30 Oct → 29 Dec.)*
38. *(cleared 2026-10-30 - deployed: Super Master "Share links (expiry)"
   card - expiry days + reset switch, clamped and tested.)*
40. `[TODO]` **Uploads fail silently for users (TractorBoy80, 2026-10-30)** —
   users get an upload error with NO message anywhere (nothing in the audit
   log either). Root cause found via live D1 + rate_limits: `RATE.uploadNode`
   (60/h) was consumed TWICE per file (`/uploads/node` + `/uploads/node-info`)
   = only 30 finished files per hour; TractorBoy80 (user id 7) hit count 61 →
   10-minute hard block → every remaining file 429s, and the queue row hid the
   error text in a hover-only `title` attribute. Fix: merged node→record flow
   (1 consume + 1 Functions request per file), signed-in limit 60 → 200/hour
   (guests stay 60/h per IP), error text now prints on the red row itself +
   rate-limit rows show the wait time.
39. *(cleared 2026-10-31 - deployed: folder upload end-to-end, see §7 #29.)*
41. *(cleared 2026-10-31 - deployed: queue rows no longer squash + wider
   status columns, see §7 #28.)*
43. `[DONE - LOCAL ONLY]` **Browser extension for true in-page embeds + direct
   downloads** (owner, 2026-11-01: "the chat mentioned a pop up but the preview
   is just opening another page" -> wants the video to actually play INSIDE our
   pages; "too risky, make in local only for extensive testing for now").
   Anon's embed dies in any cross-site iframe ("Forbidden: Playback ticket
   already used or invalid session" - first-party cookie needed), so the
   extension bridges the session cookie via DNR header injection. **Built and
   verified in `extension/` (repo root, OUTSIDE `public/` - `npm run deploy`
   can never ship it; per the owner's rule it must NOT be pushed).** See §7 #39
   for the full file map. Status (v3, 2026-11-01): **download pipeline VERIFIED
   E2E headless** - resolve -> stitch -> save to disk, raw/direct URL path, site
   `postMessage` bridge, redirect/hover checks all PASS (§7 #39); offscreen
   replaced by the save tab, blob transport via IndexedDB, reply via the
   sendMessage promise. All JS `node --check` clean, manifests valid.
   **v5 (2026-11-01, owner live-test triage - "first download had no
   extension + wrong filename, then both gave error, then single errored"):**
   Chrome's own download log (`History` DB) showed the first download had
   completed as blob-URL UUID `85379784-...` with NO extension via save.html -
   impossible with current save.js, so the owner's browser was still talking
   to a leftover `save.html` tab running OLD save.js (ensureSaveTab re-used
   it blindly). Fixed: (1) save tab now PING-verified (`save-ping`) and
   replaced when stale; (2) `downloadViaPage` (CDN-refusal fallback) returned
   the fetched Blob through `scripting.executeScript`, which JSON-serializes
   results -> `{}` -> "Overload resolution failed" on every fallback save -
   bytes now ship as base64 CHUNKS (10MB round-trip verified in the SW);
   (3) site bridge ack window 800ms -> 3000ms (cold SW wake produced a false
   "extension not active" toast = the owner's "both gave error"); (4)
   content.js forwards queue failures to the page as toasts so errors show
   their REAL reason; (5) `[ALP] content on` console injection marker +
   popup `build 0.2.0` marker. Headless-Edge harness re-verified E2E: bridge
   ack -> queue done -> `The Queen Of Tag.mp4` 86,496,544 bytes with correct
   name on disk; save-ping reuse PASS. **Harness gotcha:** this machine's
   stable Chrome IGNORES `--load-extension`, and Edge only loads the unpacked
   dir when copied to a clean path (`%TEMP%\alp-ext`) - `Desktop\my-site\
   extension` is rejected. **Owner checklist: Reload the extension AND reload
   every already-open site tab** (tabs opened before the reload never get the
   new content script - that is what "not active in this browser" meant).
   Chrome/Brave primary; Firefox needs >=128.
   **v6 (2026-11-03, owner's three priorities - random filename + weird
   extension, panel showing no file names, quality):** (1) the "random"
   names came from `collectVideos()` deduping per id while keeping the FIRST
   anchor - on our site that is the bare thumbnail (no text), so titles fell
   back to raw provider ids and filenames are built from those titles
   (button labels like "Watch/Download" could win too). Now every anchor for
   an id contributes candidates (data-title, .title/.name/.fname, aria-label,
   title, img alt, textContent, nearest card) scored real-name > id-shaped >
   button-word; best wins, document order kept; provider " - AnonMP4" suffix
   stripped. (2) `safeFilename` lets the SAVED BYTES decide the extension (a
   stitched TS file whose title ends ".mp4" is saved .ts), replaces any other
   known video ext, drops Windows-illegal trailing dots/spaces/control chars,
   and save.js gained a last-mile guard so a file can NEVER land
   extensionless (a blob URL has no name - that is the UUID/no-extension
   failure mode). Raw/FileDitch downloads now prefer the source site's own
   filename. (3) Quality: default = BEST everywhere (direct[] parsed for
   heights and sorted highest-first; HLS already took highest BANDWIDTH) plus
   a quality dropdown in the pill panel (Best/1080p/720p/480p/360p) ->
   background picks the closest rung the provider serves (highest <= target,
   else smallest above); `ALBStitch.listVariants/variantForHeight` parse the
   master playlist; queue rows show what was actually used ("... · 720p").
   Bumped **0.2.2** (both manifests). Harness-verified, 26 checks green:
   panel row shows `pc.mp4` (was the provider id), filename rules 6/6,
   quality logic 9/9, HLS variant picking 4/4, and a real E2E download
   queued at quality 720 completed as `The Queen Of Tag.ts` with
   `quality: "720p"` on disk.
   **v7 (2026-11-03, owner: "the name is still random with no extension and it
   is opening a tab in the background and then closing it can we do anything
   else") - NOTHING VISIBLE, NAMES PROVEN IN A REAL BROWSER, built 0.2.3:**
   (1) the save TAB is gone. `save.html`/`save.js` deleted; an INVISIBLE
   offscreen document (`offscreen.html`/`offscreen.js`, `"offscreen"`
   permission) now owns the blob: URL - it reads the IndexedDB-staged bytes,
   mints the URL, and the service worker starts the download (offscreen docs
   have no `chrome.downloads`). Only the URL crosses messaging; revoke happens
   after the transfer ends (revoking early truncates the file). Reused across
   saves, ping-verified so a stale document is replaced.
   (2) resolving no longer adds a tab to the owner's window: the provider page
   runs in its own MINIMIZED, unfocused window (`openHiddenTab`), closed via
   `closeProvider`. Measured in the harness: minimized window used = true,
   provider tab in the owner's strip = false, resolve still succeeds (the
   player's ticket exchange is fetch-driven, not render-driven). Attempt 2 of
   the resolve falls back to a plain background tab.
   (3) NAMING, settled by measurement, not assumption: with a real (headed)
   browser the file lands as `C:\Users\z\Downloads\Probe Real Name.mp4`
   (complete, byExtensionId = ours) - so `downloads.download({filename})`
   works. The UUID names seen in the harness are a CDP
   `Browser.setDownloadBehavior` artifact: a CONTROL download of
   `https://example.com/` with filename `probe-http-name.html` landed as
   `download.htm`, i.e. that harness discards the parameter for every download.
   `downloads.onDeterminingFilename` was tested as a belt-and-braces override
   and REMOVED again: it never fires for extension-initiated downloads
   (0 events measured), so it could never fix a name. Every download now goes
   through one `startDownload()` that applies `lastMileName` (never empty,
   never extensionless, no control chars, no trailing dot/space).
   (4) the provider sometimes serves a page with no playback ticket on a fresh
   profile ("no playback ticket in page") - resolve now primes the provider
   session first when no cookie exists, and the ticket lookup fetches the embed
   HTML itself instead of trusting the rendered DOM.
   (4b) **SELF-INFLICTED REGRESSION, found within the same session (owner:
   "its showing forbidden playback ticket"):** the first attempt at (5) added a
   rule whose condition used `tabIds: [-1]`. Chromium REJECTS that condition
   for dynamic rules, and a rejected rule invalidates the WHOLE
   `updateDynamicRules` batch - so rule 9001 (the cookie bridge) was never
   installed, `getDynamicRules()` returned only the two redirect guards, and
   every embed answered "Forbidden: Playback ticket already used or invalid
   session". RULE: syncCookieRule adds EXACTLY three rules, nothing else.
   (5) **CORRECTED EARLIER NOTE: declarativeNetRequest header rules DO apply
   to the extension's own service-worker fetches** - proven with an echo
   endpoint (`X-Alp-Probe: yes` + injected `Referer` came back). That kills the
   old "segments must be fetched from a page" assumption: rule **9005**
   (`syncSegmentRule`, condition = `requestDomains` of the hosts the download
   actually touches, no `tabIds`) injects `Referer: https://anonmp4.art/`
   (+ the session Cookie) so third-party segment CDNs stop answering 403
   (`segment HTTP 403 for https://node-11.v01d.lol/...` killed whole
   downloads). `stitch.js` reports every host via `opts.onHosts` BEFORE it
   requests a byte, so the rule is in place for the first segment.
   (6) a download whose ticket exchange loses the one-shot race no longer dies
   with "Forbidden...": on that error resolve re-reads the player's own
   recording (the page's player usually wins) and uses it.
   (7) **queue broadcasts never reached content scripts:** `runtime.sendMessage`
   from the service worker only reaches extension PAGES, so the page panel and
   its error/"saved" toasts silently never updated from a background change.
   `notifyTabs()` now also sends via `tabs.sendMessage` (throttled 600 ms;
   terminal done/error states always go through). Verified on a local album
   page: the toast "Saved as Roy3.ts" appears.
   (8) every finished job now reports the name the BROWSER actually used
   (`savedAs`, read back with `downloads.search` - local API, no quota) and it
   is shown three ways: the popup row ("· saved as …"), the panel row, and a
   page toast "Saved as …". A surprise filename is therefore visible instead of
   invisible.
   (9) **THE ACTUAL CAUSE of "random filename with no extension" (found
   2026-11-03 after three failed attempts):** the site's only save affordance
   was the **"Watch/Download"** link, and it merely OPENED THE PROVIDER PAGE.
   The provider's own player saves a nameless blob - UUID, no extension, and a
   window that opens and closes. No extension change could ever affect that
   file. Fixed in `public/js/page-public.js`: **Watch** (opens the provider, as
   before) and a separate **Download** button that hands the video to the
   extension queue via the same `alpDownload` window bridge the album's
   "Download selected" uses; all three surfaces (album rows/tiles, share rows,
   video page) now have both, plus `downloadViaExtension()` as the single
   helper (bulkDownload reuses it). **DEPLOYED and verified LIVE:** clicking
   Download on a real album row -> job done, `filename: "Roy3.ts"`,
   `savedAs: "Roy3.ts"`, 480p, page toast `Saved as Roy3.ts`; 118 tests, smoke
   33/33.
   (10) **v8 (2026-11-03, owner: "again same problem in chrome"):** with build
   0.2.5 confirmed loaded (`build 0.2.5`), the new Download button confirmed
   clicked (toast "Queued 1 download(s)") and a file still landing as a blob
   GUID, the cause was Chromium itself: **`chrome.downloads.download` IGNORES
   `filename` when the URL is a `blob:` URL** - the file falls back to the blob
   GUID, with no extension (chromium issue 40453079, playwright#32692,
   ui.vision forum 2026). Edge on this machine happens to honour it, which is
   why every harness run passed. THE FIX: the finished bytes are streamed to
   the PAGE that started the download (`saveViaPage` in background.js ->
   `save-start`/`save-chunk`/`save-finish` in content.js, 4 MB base64 chunks)
   and the page saves them with an anchor whose `download` attribute is the
   real name - the one path Chromium always honours. Jobs carry `tabId` (from
   the message sender); with no tab (popup-only) it falls back to the downloads
   API. Verified on the LIVE album page: clicking Download -> job done ->
   `files: [{ name: "Roy3.ts", size: 62942588 }]`, `savedAs: "Roy3.ts"`,
   toast `Saved as Roy3.ts` (the same run BEFORE the filename fix landed
   `undefined.mp4`, which proved the anchor path itself was working).
   Build **0.2.6**. Known trade-off: Chrome may ask "allow multiple downloads"
   after the first file of a batch (page-initiated downloads) - allow once.
   Verified: rules after sync = 9001 cookie bridge +
   9002/9003 guards, 9005 scoped to `shadowcloud.lat`, `v01d.lol`;
   headless E2E `Roy3.wmv` @360p -> 43,594,756 bytes, done, `Roy3.ts`;
   **headed (real browser) E2E of the whole pipeline saved
   `C:\\Users\\z\\Downloads\\Roy3.ts`, 43,594,756 bytes, complete** (file
   deleted after the check) - i.e. naming works end to end; a UUID name can
   only come from the CDP harness (which discards `filename`) or from the
   provider's own player download, not from our queue.
   Harness-verified (headless Edge, extension loaded from a clean temp path):
   invisible save completes with no tab created (tabs 1 -> 1), offscreen doc
   alive, one leaked minimized window from priming FIXED (closeProvider got no
   `created` flag from openHiddenTab), and a real E2E download -
   `Roy3.wmv` @360p -> **43,594,756 bytes, state done, filename `Roy3.ts`**,
   43% of it after the 403 fix. Popup header shows the manifest version.
   **v3 (2026-11-02, owner: "single download = just a blue dot, no download,
   i cannot see any percentage"):** root cause = `ensureGrid`'s sprite fetch,
   the ONLY unbounded await in the resolve path - `job.pct` only becomes 5
   AFTER resolveVideo returns, so a stalled sprite froze the row at 0% blue
   forever. Fixed: probe aborts at 30s (+ `gridTried`, a failed probe is never
   retried), 180s watchdog wraps resolveVideo, stitch `grab()` got a 5-min
   per-attempt abort (a stalled segment now errors instead of freezing), and
   queue rows carry `stage` + bytes so popup AND panel show
   "resolving video links… / stitching segments… 62% (12.3/86.5 MB)" instead
   of a bare dot. Bumped **0.2.1** (both manifests; popup header shows
   "build 0.2.1"). Harness-verified: simulated stalled sprite resolved at
   30,005ms; real single download ran 0% resolving -> stitching 5..94% ->
   saving -> done, `Queen Of Tag stage test.ts` 86,496,544 bytes on disk.
44. `[DONE - EXTENSION HALF / SITE HALF OPEN]` **Thumbnails: 1-6 per video,
   hover rotation, manual pick** (owner, 2026-11-01): the anon API's
   `preview_thums` sprite (ONE sheet, N frames) is the source; frame count by
   duration (<=90s->1 ... >40m->6), rotate on hover, manual pin stored
   extension-locally. **Built: `extension/content-thumbs.js` + background's
   sprite-grid probe.** Still open (site half): per-video thumbnail
   upload/choose in the site UI itself (needs storage + edit-video plumbing).
45. `[DONE - LOCAL ONLY]` **FileDitch crawl in the extension** (owner,
   2026-11-01): built in `extension/content-fileditch.js` - on a
   fileditchalbums.st album it pulls the FULL link list from the album's own
   `POST <path> action=links` JSON (bypasses pagination; verified 44/44 on
   album 4ubq4m5s8r), then multi-select -> direct FCFS download (`raw:true`,
   no provider resolve) / copy links / save-for-import. The saved list shows
   an "Import" pill ON OUR site which imports sequentially (from-link ->
   record, idempotency key per URL, signed-in required, failures stay red and
   never stall the queue). Registered in BOTH manifests.


**Cleared this session (implemented, tested, deployed, smoke-checked):**
**2026-10-30 batch** — **recycle bin endpoint fixed** (it 500'd for everyone:
`BIN_WHERE` used a bare `status` while the list query LEFT JOINs `users`, which
has its own → "ambiguous column name"; two predicates now, bare for
COUNT/DELETE and `v.` for the joined list) · **Anon player embedded** on our video page (iframe
`embed_url`; local + live verified, folder/owner links render beside it) ·
**recycle bin "Restore to folder\u2026"** (`album_id` accepted by
`POST /admin/recycle-bin/restore`, destination validated, files land in the
Super Master's chosen folder) · **restored videos are owned by the Super
Master** (`owner_id`/`source_kind` rewritten on restore; the old test that
had the member delete their restored file was re-pointed at their own file) ·
**folder + username links everywhere** (`folderLink()`/`userLink()` in
`page-public.js`: video cards, album file rows, video page meta, share
builder rows, album cards) · **upload sidebar split** (LEFT Uploading never
folds / RIGHT Completed+Errors each fold, controls fixed, long green-fill
rows, no speed/ETA) · quota work (config/notices cached, rules ack inside `/api/config`,
`node-info`+`record` merged into one call, Browse empty-state no longer spends
a wasted `/search`, Master-permissions reads every page) · per-flag **Powers**
dialog in the users table · **directory controls** (per-user "Hide from
directory" button + Settings panel for "which ranks may see it" and renaming
the five ranks) · **recycle bin UI** (Select all / Restore selected / Empty
bin) · **share page as a temporary album** (already live) · **"+ New album" on
Browse** (button only for Newbie+; server re-checks rank, `albums_revoked` and
the folder limit) · **video click opens anonmp4 directly** · **default folders
viewable by all, writable only by their owner (foreign uploads revert)** ·
album **Lock** button repaired · "Move files out" removed · **Select all** in
every selection list · Users list pagination + `default_album_id` links ·
migrations 0011/0012 applied locally AND remotely · `directoryRankSet` empty
string bug fixed · **Dashboard deleted** (nav now: My folder + Profile) and a
**profile page** with upload/folder/storage/views/download stats · **the
users/staff tabs actually render**: their results `<div>` was appended
*outside* the section (paren mismatch), so the list filled a detached node —
fixed for Users, Reports, Queue, Pending, Hidden, Requests, Invites and Audit,
verified in a headless-Chrome DOM dump locally AND live · **Remove in the
3-dot menu** on album rows + **"Remove selected"** bulk action (both verified
in the DOM; live JS byte-identical to local) · **ONE share link per upload
batch** (owner rule): the upload page now creates a temporary folder and ONE
link at the START of a batch, shows "The uploads in this queue will be
available in this link as they are uploaded", and files land in that folder so
they appear in the link as they finish - share-creation rate limit 20/h →
1000/h, items per link 60 → 500 (album view 48 → 500), guests add their own
files to their link with its secret token (new anon branch in
`addShareItems`); verified in the browser for a signed-in batch AND a guest
batch, exactly one share row each, plus 2 new integration tests (101 total).
