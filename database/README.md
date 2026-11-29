# The database — what is in here

Two SQL files make the database. Load the **schema** first, then the **data**. That order
matters; the app's own restore script does it for you.

| File | What it is |
| --- | --- |
| `d1-OWNER-LIBRARY-20261103-schema.sql` | the empty tables, indexes and triggers |
| `d1-OWNER-LIBRARY-20261103-data.sql` | every row: 2,122 videos, 47 folders, 122 share links, settings, history |

## What the data contains

* **2,122 videos** — 2,112 visible + 10 in the owner's recycle bin
* **47 folders**, all belonging to the owner account slot
* **122 share links** with 1,586 files attached to them
* **2 user rows**: `owner` (role 4, password disabled until you create it) and the hidden
  system row `guest` (cannot be signed in to; share links need it)
* `settings.initialized = 0` — the setup gate. The site stays on "The site is being
  initialised" until `npm run setup-owner` has created the owner account.

There is **no username and no password** in this database. The owner account gets its
name and password the first time the site is set up.

## Load it (this computer)

Already done — the site's local database in `site/.wrangler/state/` is this exact data.
To load it somewhere else, run inside `site/`:

```
npm run restore -- --local --file ../database/d1-OWNER-LIBRARY-20261103
```

## Load it into a new Cloudflare account

Inside `site/`:

```
npx wrangler d1 create album-library
# copy the printed database_id into site/wrangler.toml
npm run migrate:remote
npm run restore -- --remote --file ../database/d1-OWNER-LIBRARY-20261103
npm run setup-owner -- --remote
```

`restore -- --remote` overwrites the live database, so only run it on an empty database
you just created.

## Back to the original Cloudflare database

An untouched export of the live database (with every old account still in it) was taken
on 2026-11-03 and is kept outside this folder, in `my-site/backups/`, because it contains
old usernames and password material. The live site itself was not changed.
