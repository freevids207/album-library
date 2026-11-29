# START HERE — read this first (no technical knowledge needed)

This folder is the **whole Album Library project in one place**: the website code, the
browser extension, the database with all the videos, the scripts, and the links.

**There is no username and no password inside this folder — on purpose.** The first time
the site is started, it asks YOU to pick them. Until you do, the site shows
"The site is being initialised" on every page, and it cannot be deployed.

---

## A. Start the site on this computer (the easy way)

1. Install **Node.js** once: go to <https://nodejs.org>, click the big green **LTS**
   button, Next-Next-Finish.
2. Double-click **`START-SITE-WINDOWS.bat`** in this folder.
3. The first time, it asks you to create the owner account:
   * **username** — 4 to 12 letters or digits (example: `Ann1234`)
   * **password** — 8 to 12 characters, letters, digits, `#` or `@` (example: `Mine#2026`)
   The password is not saved anywhere: only a scrambled fingerprint of it is kept. Write
   it down.
4. The browser opens **http://localhost:8788**. Sign in with the username and password
   you just chose.

Keep the black window open while you use the site. Close it to stop the site.

Everything is already yours the moment the account exists: **2,112 videos** in
**47 folders**, plus 10 videos that were in the recycle bin.

---

## B. Give this folder to somebody else

They do exactly step A, and they choose their **own** username and password. They get the
whole library: all 2,112 videos, all 47 folders, the share links, and the site code.

Nothing about any previous account is in this folder: those accounts were deleted, the
videos and folders were moved to the owner slot, and the old names were removed from the
history.

---

## C. Come back to this later (resume)

* **Website code:** the folder `site\`
  (`site\public` pages, `site\functions` server code, `site\extension` the browser
  extension, `site\migrations` database history, `site\scripts` helpers).
* **Database:** the folder `database\` — as ready-to-load SQL files **and** already
  loaded into the local copy the site uses.
* **The local database the site starts with:** inside `site\.wrangler\state\`.
  Do not delete that folder, or the site will start empty.
* **Your login:** only you know it. If you forget the password, run in `site\`:
  `npm run setup-owner -- --username <your username>`
  and it asks for a new password (the videos stay yours).

To resume work, open this folder in a coding assistant (Freebuff, Claude, etc.) and say:
**"Read AGENTS.md and START-HERE.md, then help me continue this project."**

---

## D. Put it on the internet (Cloudflare) — only with your own Cloudflare account

The order matters: **create the owner account first, deploy second.** `npm run deploy`
refuses to run until the owner account exists.

1. Create a free account at <https://dash.cloudflare.com>.
2. Install Node.js (step A), then open **Command Prompt** (`Windows key`, type `cmd`) and
   go into the site folder: `cd /d "<path to this folder>\site"`
3. `npm install` — downloads the helper program (one time).
4. `npx wrangler login` — a browser opens, click **Allow**.
5. `npx wrangler d1 create album-library` — it prints a `database_id`. Open
   `site\wrangler.toml` in Notepad, replace the old `database_id` value with the new one,
   save.
6. `npm run migrate:remote` — builds the empty tables in the new database.
7. `npm run restore -- --remote --file ../database/d1-OWNER-LIBRARY-20261103`
   — loads all the videos and folders into it.
8. `npm run setup-owner -- --remote` — asks for your owner username and password **for the
   live site** (this is the "owner account first" step).
9. `npm run owner:apply -- --remote` — uploads the three secret keys.
10. `npm run deploy` — when it finishes it prints the public address of the site
    (something like `https://album-library.pages.dev`).

The videos are **not** stored inside Cloudflare: they are hosted on the video host and
the database only keeps their addresses, so they keep working without uploading again.

---

## E. The browser extension

`site\extension\` is the "Album Library Player" extension (version 0.2.6: inline player,
direct downloads, thumbnail rotation). It is a local test build — do not publish it.

* **Chrome / Edge:** open `chrome://extensions`, switch on **Developer mode** (top right),
  click **Load unpacked**, choose `site\extension`.
* **Firefox:** open `about:debugging#/runtime/this-firefox`, click **Load Temporary
  Add-on**, choose `site\extension\manifest.firefox.json`.

---

## F. What is NOT in this folder (on purpose)

* **Any username or password.** They do not exist yet — you create them on first start.
* **The video files.** They live on the video host; the database stores their links.
* **`node_modules`** — the helper programs. The `.bat` downloads them on first start
  (about 60 MB, needs internet once).
* **A Cloudflare login.** A login belongs to a person, not to a folder.

---

## G. Folder map

```
album-library-snapshot-2026-11-03\
├── START-HERE.md                 <- this file
├── AGENTS.md                     <- instructions for an AI helper (plain language first)
├── LINKS.md                      <- the links only
├── START-SITE-WINDOWS.bat        <- double-click to start the site
├── site\                         <- the complete website project
│   ├── public\                   <- the web pages
│   ├── functions\                <- the server code
│   ├── extension\                <- the browser extension
│   ├── migrations\               <- database history
│   ├── scripts\                  <- setup, backup, restore, smoke-test helpers
│   ├── owner-private\            <- secret keys (no username, no password)
│   └── .wrangler\state\          <- the local database the site starts with (do not delete)
└── database\                     <- the exported database (SQL files) + explanation
```
