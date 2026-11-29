#!/usr/bin/env node
// scripts/thumb-backfill.mjs - fill in REAL video thumbnails.
//
//   node scripts/thumb-backfill.mjs --local     the local dev database
//   npm run thumbs:backfill                     the LIVE database
//
// Why this exists (verified 2026-10-30): at record time the provider usually
// still returns its generic `processing.png` poster, so old rows carry a
// placeholder instead of a frame. GET /info/{id} answers with the REAL poster
// (checked: HTTP 200, image/jpeg, 720x405). Every row whose thumbnail is
// missing or is the placeholder is refreshed here.
//
// Cost: provider-side only (free) - it spends NONE of the 100k/day Pages
// quota. It writes one UPDATE per refreshed row, so it is quiet on the 100k
// writes/day budget too (a typical library is tens of rows).
//
// The thumbnail URLs are SIGNED provider URLs: if images ever stop loading,
// simply run this script again.

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { PROVIDER_DEFAULT_UPLOAD_URL } from '../functions/_lib/config.js';

const PROJECT = 'album-library';
const local = process.argv.includes('--local');
const target = local ? '--local' : '--remote';

const wranglerJs = path.join('node_modules', 'wrangler', 'bin', 'wrangler.js');
const useNode = fs.existsSync(wranglerJs);

function d1(command) {
  const args = useNode
    ? [wranglerJs, 'd1', 'execute', PROJECT, target, '--command', command, '--json']
    : ['wrangler', 'd1', 'execute', PROJECT, target, '--command', command, '--json'];
  const res = spawnSync(useNode ? process.execPath : 'npx', args, {
    stdio: ['ignore', 'pipe', 'pipe'],
    encoding: 'utf8',
    env: { ...process.env, WRANGLER_SEND_METRICS: 'false' },
    maxBuffer: 32 * 1024 * 1024,
  });
  if (res.status !== 0) {
    const tail = `${res.stdout || ''}\n${res.stderr || ''}`.trim().split('\n').slice(-6).join('\n  ');
    throw new Error(`d1 execute failed:\n  ${tail}`);
  }
  const out = (res.stdout || '').trim();
  const jsonStart = out.indexOf('[');
  const parsed = JSON.parse(jsonStart > 0 ? out.slice(jsonStart) : out);
  return (parsed[0] && parsed[0].results) || [];
}

const isPlaceholder = (url) =>
  !url || !/^https:\/\//i.test(url) || /processing\.(png|jpe?g|webp)([?#]|$)/i.test(url);

const q = (s) => String(s).replace(/'/g, "''");

// A URL alone proves nothing (seen 2026-10-30): dead provider files serve a
// 1.3 KB 500x500 placeholder PNG from a perfectly normal-looking signed URL,
// while real frames are 20-60 KB JPEGs at 720p/1080p. So every candidate is
// DOWNLOADED and rejected below MIN_BYTES.
const MIN_BYTES = 4096;

async function imageLooksReal(url) {
  try {
    const res = await fetch(url);
    if (!res.ok) return false;
    const buf = Buffer.from(await res.arrayBuffer());
    return buf.length >= MIN_BYTES;
  } catch {
    return false;
  }
}

/** Refresh one row from GET /info/{id}; true when a REAL frame was written. */
async function refreshRow(row, infoBase) {
  try {
    const res = await fetch(`${infoBase}/info/${encodeURIComponent(row.provider_video_id)}`, {
      headers: { accept: 'application/json' },
    });
    if (!res.ok) return { why: `info HTTP ${res.status}` };
    const body = await res.json();
    const thumb = body && body.thumbnail;
    if (!thumb || !/^https:\/\//i.test(thumb)) return { why: 'provider has no thumbnail' };
    if (!(await imageLooksReal(thumb))) return { why: 'provider still serves a placeholder' };
    d1(`UPDATE videos SET thumbnail_url = '${q(thumb)}' WHERE id = ${Number(row.id)}`);
    return { ok: true };
  } catch (e) {
    return { why: e && e.message ? e.message : 'error' };
  }
}

console.log(`Thumbnail backfill (${local ? 'local' : 'remote'}) - reading rows...`);
const rows = d1(
  "SELECT id, provider_video_id, thumbnail_url FROM videos WHERE provider_video_id IS NOT NULL AND status != 'removed'"
);
const infoBase = new URL(PROVIDER_DEFAULT_UPLOAD_URL).origin;

// 1. Verify what is already stored (a stored URL can point at a dead file).
console.log(`Checking ${rows.length} stored thumbnail(s)...`);
const suspect = [];
{
  const BATCH = 8;
  for (let i = 0; i < rows.length; i += BATCH) {
    const chunk = rows.slice(i, i + BATCH);
    const verdicts = await Promise.all(
      chunk.map(async (row) => (isPlaceholder(row.thumbnail_url) || !(await imageLooksReal(row.thumbnail_url)) ? row : null))
    );
    suspect.push(...verdicts.filter(Boolean));
    process.stdout.write(`  ${Math.min(i + BATCH, rows.length)}/${rows.length}\r`);
  }
}
console.log(`${suspect.length} row(s) need a real thumbnail.`);
if (!suspect.length) {
  console.log('Nothing to do - every thumbnail verified in the last run.');
  process.exit(0);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let fixed = 0;
let failed = 0;
let skipped = 0;

// 2. Refresh them, in small batches: gentle on the provider, quick enough.
const BATCH = 4;
for (let i = 0; i < suspect.length; i += BATCH) {
  const chunk = suspect.slice(i, i + BATCH);
  const results = await Promise.all(chunk.map((row) => refreshRow(row, infoBase)));
  results.forEach((r, idx) => {
    const row = chunk[idx];
    if (r.ok) fixed += 1;
    else if (/placeholder|no thumbnail/.test(r.why || '')) {
      skipped += 1;
      // Never leave a dead URL behind: the placeholder keeps the UI honest
      // (the album list stays rows until a real frame exists).
      if (row.thumbnail_url && !isPlaceholder(row.thumbnail_url)) {
        d1(`UPDATE videos SET thumbnail_url = 'https://anonmp4.art/assets/img/processing.png' WHERE id = ${Number(row.id)}`);
      }
    } else {
      failed += 1;
      console.error(`  ! video ${row.id} (${row.provider_video_id}): ${r.why}`);
    }
  });
  process.stdout.write(`  ${Math.min(i + BATCH, suspect.length)}/${suspect.length}\r`);
  await sleep(250);
}

console.log(
  `\nDone: ${fixed} refreshed, ${skipped} still processing/placeholder (run again later), ${failed} failed.`
);
if (failed) process.exit(1);
