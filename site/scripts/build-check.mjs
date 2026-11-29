// scripts/build-check.mjs - `npm run build`
// Static checks that must pass before a deploy: required files, ESM syntax of
// every module, ignore rules, no secret values in committed files, and a sane
// wrangler.toml. Exits non-zero on the first category that fails.

import { readFileSync, readdirSync, existsSync, statSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
let failures = 0;
const fail = (msg) => {
  failures += 1;
  console.log(`  FAIL  ${msg}`);
};
const ok = (msg) => console.log(`  ok    ${msg}`);

function walk(dir, ext = '.js') {
  const out = [];
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry);
    if (statSync(full).isDirectory()) out.push(...walk(full, ext));
    else if (entry.endsWith(ext)) out.push(full);
  }
  return out;
}

console.log('build-check: required files');
const required = [
  'wrangler.toml',
  'package.json',
  'migrations/0001_init.sql',
  'functions/_middleware.js',
  'functions/api/[[path]].js',
  'functions/_lib/router.js',
  'functions/_lib/routes/index.js',
  'scripts/apply-owner-config.mjs',
  'public/index.html',
  'public/css/style.css',
  'public/js/app.js',
  'AGENTS.md',
];
for (const file of required) {
  if (existsSync(path.join(ROOT, file))) ok(file);
  else fail(`missing ${file}`);
}

console.log('build-check: ESM syntax (functions/, public/js/, scripts/, tests/)');
const sources = [
  ...walk(path.join(ROOT, 'functions')),
  ...walk(path.join(ROOT, 'public', 'js')),
  ...walk(path.join(ROOT, 'scripts'), '.mjs'),
  ...walk(path.join(ROOT, 'tests'), '.mjs'),
];
let syntaxErrors = 0;
for (const file of sources) {
  const res = spawnSync(process.execPath, ['--check', '--input-type=module'], {
    input: readFileSync(file),
    encoding: 'utf8',
  });
  if (res.status !== 0) {
    syntaxErrors += 1;
    fail(`syntax: ${path.relative(ROOT, file)}\n${(res.stderr || '').split('\n').slice(0, 4).join('\n')}`);
  }
}
if (!syntaxErrors) ok(`${sources.length} modules parse as ESM`);

console.log('build-check: gitignore covers the private things');
const gitignore = existsSync(path.join(ROOT, '.gitignore')) ? readFileSync(path.join(ROOT, '.gitignore'), 'utf8') : '';
for (const entry of ['owner-private/', '.dev.vars', '.wrangler/', 'node_modules/', 'backups/']) {
  if (gitignore.split(/\r?\n/).includes(entry)) ok(entry);
  else fail(`.gitignore is missing "${entry}"`);
}
// owner-private must not be tracked if this is a git repository
if (existsSync(path.join(ROOT, '.git'))) {
  const tracked = spawnSync('git', ['ls-files', 'owner-private', '.dev.vars'], { cwd: ROOT, encoding: 'utf8' });
  const list = (tracked.stdout || '').trim();
  if (list) fail(`private files are tracked by git: ${list}`);
  else ok('no private files tracked by git');
}

console.log('build-check: no secret values in example/committed files');
const exampleFiles = ['.env.example', '.dev.vars.example'];
for (const name of exampleFiles) {
  const file = path.join(ROOT, name);
  if (!existsSync(file)) {
    fail(`missing ${name}`);
    continue;
  }
  const lines = readFileSync(file, 'utf8').split(/\r?\n/).filter((l) => l.includes('=') && !l.trim().startsWith('#'));
  const withValue = lines.filter((l) => l.split('=')[1].trim().length > 0);
  if (withValue.length) fail(`${name} contains values: ${withValue.join(', ')}`);
  else ok(`${name} names only`);
}

console.log('build-check: wrangler.toml');
const toml = readFileSync(path.join(ROOT, 'wrangler.toml'), 'utf8');
if (/pages_build_output_dir\s*=\s*"public"/.test(toml)) ok('pages_build_output_dir = public');
else fail('pages_build_output_dir is not set to "public"');
if (/binding\s*=\s*"DB"/.test(toml)) ok('D1 binding DB declared');
else fail('no D1 binding declared');
const idMatch = /database_id\s*=\s*"([^"]+)"/.exec(toml);
if (!idMatch) fail('no database_id');
else if (idMatch[1] === 'REPLACE_AFTER_DB_CREATE') {
  fail('database_id is still the placeholder - run `npm run db:create` first');
} else ok(`database_id set (${idMatch[1].slice(0, 8)}...)`);

console.log('build-check: migrations are ordered and non-empty');
const migDir = path.join(ROOT, 'migrations');
const migrations = existsSync(migDir) ? readdirSync(migDir).filter((f) => f.endsWith('.sql')).sort() : [];
if (!migrations.length) fail('no migrations found');
else {
  for (const m of migrations) {
    const size = statSync(path.join(migDir, m)).size;
    if (size < 100) fail(`migration ${m} looks empty`);
  }
  ok(`${migrations.length} migration(s): ${migrations.join(', ')}`);
}

console.log('');
if (failures) {
  console.log(`build-check: ${failures} problem(s) found.`);
  process.exit(1);
}
console.log('build-check: all checks passed.');
