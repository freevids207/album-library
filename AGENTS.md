# AGENTS.md — how to help with this folder

This folder is a **paused Album Library project**, packed so it can be moved to another
computer and picked up again later. Read `START-HERE.md` first.

---

## 0. Talk to the user in the simplest possible words

Assume the person reading has **no technical knowledge**. They may not know what a
database, a server, a terminal, a repository, a deploy or a command line is.

* Use short sentences. One instruction per line, numbered.
* Say "the folder", "the site", "the black window", not "working directory",
  "repository", "container", "migration", "env var".
* When a word cannot be avoided, explain it in the same sentence:
  "the database — the file that holds every video title, folder and account".
* Never say "just" or "simply". Never paste a wall of technical output. Summarise it.
* Before anything that deletes, overwrites or publishes something, describe what will
  change in plain words and ask for a clear yes.
* If they ask "what is this folder?", answer with `START-HERE.md`, walk them through
  section A, and stop there until they say they are ready for more.

---

## 1. FIRST-RUN: there is no owner account yet (do this before anything else)

The database ships with **no username and no password**. The site shows
"The site is being initialised" and every page is blocked until an owner account is
created. `npm run deploy` also refuses to run until then
(`scripts/predeploy-check.mjs`).

**Ask the user for a brand-new username and password, then create them.** Never invent
a password and never reuse one from a chat log, a note, or another site.

Rules the site enforces:

| Field | Rule |
| --- | --- |
| username | 4–12 characters, English letters and digits only, no spaces, cannot be `owner`, `admin`, `guest`, `moderator`, `support`, `staff`, `system`, `root` and similar |
| password | 8–12 characters, only letters, digits, `#` and `@` |

Ask the user like this:

> "The site needs YOUR owner account. Pick two things:
> 1. a username, 4 to 12 letters or numbers, for example Ann1234
> 2. a password, 8 to 12 characters using letters, numbers, # or @, for example Mine#2026
> Tell me both when you have them."

Then run, inside `site/`:

```
npm run setup-owner -- --username <their username> --password "<their password>"
```

(Without the flags the script asks for them itself in the black window, which is better
when the user has a terminal in front of them. The flags exist for an assistant like you
that cannot type into a prompt.)

What the script does: stores only a salted fingerprint (hash) of the password, gives the
account the owner level, attaches every existing video and folder to it, switches the
site out of setup mode, and writes `site/owner-private/super-master.json` — the file
`npm run deploy` checks for.

For a live Cloudflare database use the same command with `--remote` at the end.

**Never store the password in a file, never print it back into a log, never send it
anywhere.** Remind the user to write it down.

If the user forgets the password later, run inside `site/`:
`npm run setup-owner -- --username <same username>` and choose a new password.
The videos stay theirs.

---

## 2. What is inside, in plain words

```
START-HERE.md                  the instructions for a normal person
LINKS.md                       the links only (no logins)
START-SITE-WINDOWS.bat         double-click launcher for Windows
site/                          the whole website
  public/                      the pages a visitor sees
  functions/                   the code that runs on Cloudflare
  extension/                   the browser extension "Album Library Player" 0.2.6
  migrations/                  the history of database changes (0001 … 0018)
  scripts/                     setup-owner, backup, restore, smoke-test, build-check
  owner-private/secrets.json   three secret keys (not a login)
  .dev.vars                    the same three keys, used when running locally
  .wrangler/state/             the local database the site starts with — DO NOT DELETE
  AGENTS.md                    the long engineering manual for this codebase
database/                      the database as SQL files, plus its explanation
```

The website code is **identical** to the online project; only the data was reshaped.

---

## 3. The data that is in here

* **2,122 video rows** — 2,112 visible, plus 10 the old owner had deleted (they sit in the
  owner's recycle bin and can be restored or purged from the admin page).
* **47 folders**, all owned by the owner account slot.
* **122 share links** and 1,586 files attached to them, still working.
* **2 user rows only**: the owner slot (username `owner`, password disabled until setup)
  and the hidden system row `guest` that share links need. `guest` cannot be signed in to.
* `settings.initialized = 0` — the setup gate described in section 1.
* No other account, no session, no invitation redemption, no request, and no old
  username anywhere (folder names and history were neutralised on purpose).

The video **files** are not in this folder. They live on the video host
(<https://anonmp4.to>); the database stores their addresses, so they keep working.

---

## 4. Everyday jobs

| The user wants | Do this |
| --- | --- |
| see the site on this computer | double-click `START-SITE-WINDOWS.bat`, or in `site/`: `npm run dev`, then open http://localhost:8788 |
| run it from a terminal the first time | in `site/`: `npm install` (one time, needs internet) |
| back up the database | in `site/`: `npm run backup:export` (writes a schema+data pair into `site/backups/`) |
| restore a backup locally | `npm run restore -- --local --file backups/<name-without-suffix>` |
| load this shipped database into their own Cloudflare account | `npm run migrate:remote`, then `npm run restore -- --remote --file ../database/d1-OWNER-LIBRARY-20261103`, then `npm run setup-owner -- --remote` |
| publish to Cloudflare | order in `START-HERE.md` section D; the owner account **must** exist first |
| change the owner password | `npm run setup-owner -- --username <same username>` |
| load the browser extension | `START-HERE.md` section E |

Never run `restore -- --remote` on a live site without an explicit yes: it overwrites the
live database.

---

## 5. Rules for changing the code

* The full engineering manual is `site/AGENTS.md` (long, detailed). Read it before
  touching `functions/`, `public/` or `migrations/`. It is the source of truth for style,
  security rules and database conventions.
* Match the existing style: no frameworks, no new dependencies unless the user asks.
* Every database change is a **new** file in `site/migrations/` (`0019_*.sql`); never edit
  an applied migration.
* Never commit `site/.dev.vars`, `site/owner-private/`, `site/backups/` or
  `site/.wrangler/` (they are already in `.gitignore`).
* After changing server code, check it still builds: `npm run build`, and optionally
  `npm run test`. After changing the database, apply it locally:
  `npm run migrate:local`.
* Keep this folder self-contained: the user wants to be able to move the whole folder to
  another computer and carry on.

---

## 6. Words to avoid explaining in technical terms

If the user asks what something is, use these one-liners:

* **Node.js** — a free program that lets this project run on a computer.
* **wrangler** — Cloudflare's tool that puts the site online.
* **D1** — Cloudflare's database; it holds the titles, folders and accounts.
* **SQL file** — a text file that lists all the rows of the database, used to move it.
* **deploy** — putting the site on the internet so anybody can open it.
* **repository** — the online copy of the code on GitHub.
* **extension** — a small add-on for Chrome/Edge/Firefox.
