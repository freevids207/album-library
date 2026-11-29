# V2 — the new site (working design draft)

Status: **DISCUSSION ONLY — no code today** (owner, 2026-10-31: "in todays
session we wont code much … rather talk about and document changes the new
site will have").

Purpose: capture every decision about the from-scratch site BEFORE building,
so any agent (or the owner) can pick this up and know exactly what to make.
v1 (`album-library`) is the test site; it stays live and untouched while v2
is designed.

---

## Decided so far

1. **New site = fresh build from scratch**, "far more features" than v1.
2. **New separate project / new URL** — the test site stays live at its
   current address during the whole build; we switch over when v2 is ready.
3. **Feature areas requested** (owner, 2026-10-31, multi-select):
   - **Discovery** — tags/genres, trending, advanced filters, related videos
   - **Rich profiles** — avatars, banners, public profile pages, followers
   - **Admin analytics** — views/storage/growth charts, moderation stats
   - **App polish** — installable PWA, dark/light themes, multi-language UI,
     keyboard player controls
   - "…and many more" — to confirm: community (comments/likes/ratings) and
     personal library (playlists/favorites/history/resume) are **probably
     in scope too**.
4. **$0 budget, no credit card, ever** — unchanged hard rule from v1.
5. Owner wants **chat from mobile** while the agent edits the laptop:
   Freebuff mobile app (iOS/Android) or freebuff.com in a phone browser,
   same account → same thread. The laptop must stay on and the desktop app
   running, because that is where the files live.

---

## Open discussion (these are today's topics)

### A. Stack (owner: "that also we have to discuss first")

| Option | What it is | Pros | Cons |
|---|---|---|---|
| A. Same proven stack, clean rewrite | Plain HTML/JS + Pages Functions + D1, no build step | Zero migration risk, $0 proven, one-command deploy, v1's hard lessons (chunked uploads, rate limits, quota rules) easy to carry over | Manual DOM code; page files grew large in v1 (1,000–2,000 lines each) |
| **B. Vite + PWA frontend (middle path)** | Modern build → static output; same Pages Functions + D1 backend | Components instead of sprawling files, real dev server, installable PWA for "app polish", still $0 direct-upload deploy | Adds a build step (local only — no Cloudflare build quota) |
| C. React / Next.js | Full framework | Richest UI for profiles/community/analytics | Heaviest on Cloudflare Pages (adapter needed), most that can break, steepest learning curve for the doc/agent handoff |

Leaning: **B** — it keeps the backend that already works and fixes v1's real
pain (file sprawl), without C's risk. Owner's call.

### B. Accounts & content model (owner: "will also talk about that")

- v1 model: 5 levels (Guest → Newbie → Member → Master → Super Master),
  permissions enforced server-side. Powerful but complex — perms.js is 287
  lines plus a test matrix, and role changes caused real confusion.
- Option 1: **keep 5 levels** — identical mental model to v1, every
  per-rank rule already exists.
- Option 2: **simplify to 4 roles** (guest, member, moderator, admin) —
  simpler permission matrix, fewer bug surfaces; per-role upload limits map
  cleanly; loses the Newbie/Master distinction.
- Content hosting: **AnonMP4 stays** — it is the only proven $0 host, video
  bytes never touch our backend (protects the Cloudflare quota), and v1's
  adapter is battle-tested. No credible $0 alternative found.

### C. Not yet discussed

- Feature list confirmation ("and many more" — community? personal library?)
- Site name / URL / branding for v2.
- What v1 features carry over unchanged (upload pipeline, share links,
  recycle bin, folder hierarchy, moderation, notices, copyright) vs get
  redesigned vs get dropped.
- Data model & schema outline for the new feature set.
- Moderation & content rules for the expanded feature set.

---

## Embedding diagnosis (2026-10-31, owner's #1 priority)

Question: "Anon's API allows embedding — is OUR site incompatible with it?"
**Answer: no. Our markup is not the problem; Anon's embed is broken for
any modern cross-site iframe.** Evidence, all reproduced live today:

1. **Standalone (top-level) embed works.**
   `https://anonmp4.art/embed/<id>` loads JW Player + HLS, and playback
   reaches 30s+ when driven programmatically. Our DB stores the correct
   current URL form (0 doubt: `embed_url` = `https://anonmp4.art/embed/<id>`).
2. **Inside ANY iframe it fails**: plain (v1 markup),
   `referrerpolicy="no-referrer"`, and `sandbox` (no top-navigation) all
   show the owner's exact error — **"Forbidden: Playback ticket already
   used or invalid session."** — on first load, with fresh never-used
   videos, one iframe at a time. Not concurrency, not referrer, not us.
3. **Mechanism** (read from their page source): the player POSTs
   `/video-api` with `credentials: 'same-origin'` and a server-injected
   one-time `{ticket: PLAY_SEED, sig: PLAY_SIG}`. The session behind
   `credentials` is a **third-party cookie — and third-party cookies are
   blocked in iframes** (probed: a cookie set+echo inside an iframe comes
   back `{}` in this browser; Chrome is heading there universally). No
   session → "invalid session". Their FAQ's "works on any page" claim is
   stale — their new ticket+ad stack broke third-party embedding.
4. **Ad overlay**: an invisible full-screen `div[data-cl-overlay]`
   (z-index 1001) sits over their player and swallows the first click →
   navigates to a random ad site (observed live). This is the "anon
   redirects to random sites" the owner reported.
5. **We cannot route around it from our origin**: their HTML and
   `/video-api` are CORS-blocked for our pages (`fetch` → TypeError), and
   their server 403s non-browser clients (Cloudflare bot wall), so a Pages
   Function cannot fetch the seed either.
6. **No direct media URL exists to build our own player from**: official
   `GET /info/{id}` returns only title/duration/watch_url/embed_url/
   thumbnail — **0 of 1244 rows have a download_url**, and the HLS manifest
   only comes from the ticket-gated `video-api`. So the "own player +
   download button via direct link" idea is currently blocked on their
   API, not on us.

### Options (owner picks)

| Option | How | Pros | Cons |
|---|---|---|---|
| **A. Popup player (recommended)** | Play button opens `embed/<id>` in a sized popup window (user gesture → top-level → first-party session works) | Plays today, our page can't be hijacked/redirected, ~1 line + button | Separate window; their ads still inside it |
| B. Keep link-out (v1 current) | Open their watch page in a new tab | Zero work | Leaves our site; worst UX |
| C. Ask Anon to fix | Report: ticket system broke third-party iframes; request cookie-less embed token + click-through-safe ad overlay | Real fix for everyone | Not in our control, no timeline |
| D. Own player + download button | Needs Anon to expose a direct/HLS URL with CORS (or a media-url field in /info) | No iframe, no ads, real download button — exactly what owner wants | Impossible today — depends on Anon's API |

Test artifacts (temporary, delete before any deploy): `embed-test.html`,
`embed-single.html`, `embed-noref.html`, `cookie-test.html` + their copies
in `public/`.

---

## Decision log

| Date | Decision | Where |
|---|---|---|
| 2026-10-31 | New site, separate project, built from scratch | §Decided 1–2 |
| 2026-10-31 | Feature areas: Discovery, Profiles, Analytics, Polish (+TBD) | §Decided 3 |
| 2026-10-31 | Today = discussion & documentation, no coding | Status line |
