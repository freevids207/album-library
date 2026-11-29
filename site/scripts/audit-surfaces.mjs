// scripts/audit-surfaces.mjs
// Site-wide surface audit: every API path the frontend calls must exist in the
// backend route table, every internal link must point at a real file, and no
// debug/scratch page may ship inside public/.
// Run with: node scripts/audit-surfaces.mjs

import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
const problems = [];
const notes = [];

// --- 1. backend route table ------------------------------------------------
const routesSrc = read('functions/_lib/routes/index.js');
const routes = [];
for (const m of routesSrc.matchAll(/\['(GET|POST|PATCH|DELETE|PUT)',\s*'([^']+)'/g)) {
  routes.push({ method: m[1], path: m[2] });
}

function routeMatches(method, apiPath) {
  const segs = apiPath.split('/').filter(Boolean);
  return routes.some((r) => {
    if (r.method !== method) return false;
    const rsegs = r.path.split('/').filter(Boolean);
    if (rsegs.length !== segs.length) return false;
    return rsegs.every((s, i) => (s.startsWith(':') ? segs[i].length > 0 : s === segs[i]));
  });
}

// --- 2. every API path the frontend asks for -------------------------------
const jsDir = path.join(ROOT, 'public/js');
const methodsByCall = { get: 'GET', post: 'POST', patch: 'PATCH', del: 'DELETE', put: 'PUT' };
// The delimiter matters: a backtick template may contain single-quoted words
// (`/albums/${id}/${locking ? 'lock' : 'unlock'}`), so each quote style gets
// its own branch instead of one shared "any quote" character class.
const callRe = /\b(get|post|patch|del|put)\s*\(\s*(?:`([^`]+)`|'([^']+)'|"([^"]+)")/g;

/** Cut the query string off an API path, ignoring a `?` inside ${...}. */
function stripQuery(p) {
  let depth = 0;
  for (let i = 0; i < p.length; i++) {
    const c = p[i];
    if (c === '$' && p[i + 1] === '{') { depth++; i++; continue; }
    if (c === '}' && depth) { depth--; continue; }
    if (c === '?' && depth === 0) return p.slice(0, i);
  }
  return p;
}

for (const file of fs.readdirSync(jsDir).filter((f) => f.endsWith('.js'))) {
  const src = fs.readFileSync(path.join(jsDir, file), 'utf8');
  for (const m of src.matchAll(callRe)) {
    let p = m[2] ?? m[3] ?? m[4];
    if (!p || !p.startsWith('/')) continue;
    p = stripQuery(p);
    // A ternary inside a template hole names two real endpoints
    // (`/albums/${id}/${locking ? 'lock' : 'unlock'}`) - try both.
    const variants = [p];
    const ternary = [...p.matchAll(/\$\{[^}]*?\?\s*'([^']+)'\s*:\s*'([^']+)'[^}]*\}/g)];
    for (const t of ternary) {
      for (const word of [t[1], t[2]]) {
        variants.push(p.replace(t[0], word));
      }
    }
    // Template holes and opaque ids become a placeholder segment.
    // Only a template hole is unknown. A long literal word is still a literal
    // (`password-requests` is 17 characters, not an id).
    const cleanOf = (raw) => '/'.replace(/\/$/, '') + '/' + raw
      .replace(/\$\{[^}]*\}/g, 'X')
      .split('/')
      .filter(Boolean)
      .join('/');
    const method = methodsByCall[m[1]];
    const ok = variants.some((v) => routeMatches(method, cleanOf(v)));
    if (!ok) {
      problems.push(`${file}: ${method} ${cleanOf(p)} (raw: ${p}) has no backend route`);
    }
  }
}

// --- 3. internal links and page references --------------------------------
const publicDir = path.join(ROOT, 'public');
const files = fs.readdirSync(publicDir);
const htmlFiles = files.filter((f) => f.endsWith('.html'));
const htmlSet = new Set(htmlFiles);
const jsSet = new Set(fs.readdirSync(path.join(publicDir, 'js')));

function checkRef(from, ref) {
  if (!ref || ref.startsWith('http') || ref.startsWith('#') || ref.startsWith('mailto:')) return;
  const clean = ref.split('#')[0].split('?')[0];
  if (!clean || clean === '/') return;
  const name = clean.replace(/^\//, '');
  if (name.endsWith('.html')) {
    if (!htmlSet.has(name)) problems.push(`${from}: link to missing page ${ref}`);
    return;
  }
  if (name.startsWith('js/') || name.startsWith('css/')) {
    const target = path.join(publicDir, name);
    if (!fs.existsSync(target)) problems.push(`${from}: reference to missing asset ${ref}`);
    return;
  }
}

for (const f of htmlFiles) {
  const src = fs.readFileSync(path.join(publicDir, f), 'utf8');
  for (const m of src.matchAll(/(?:href|src)="([^"]+)"/g)) checkRef(f, m[1]);
}
for (const f of fs.readdirSync(path.join(publicDir, 'js'))) {
  const src = fs.readFileSync(path.join(publicDir, 'js', f), 'utf8');
  for (const m of src.matchAll(/['"`](\/[A-Za-z0-9_\-/]+\.html)['"`]/g)) checkRef(`js/${f}`, m[1]);
  for (const m of src.matchAll(/(?:href|src)="(\/[^"]*\.(?:html|js|css))"/g)) checkRef(`js/${f}`, m[1]);
}

// --- 4. scratch / debug files must not ship -------------------------------
for (const f of htmlFiles) {
  if (/^_/.test(f)) problems.push(`public/${f}: scratch page would be published`);
}
for (const f of jsSet) {
  if (/^_/.test(f)) problems.push(`public/js/${f}: scratch script would be published`);
}

// --- 5. pages that load a script that does not exist ----------------------
for (const f of htmlFiles) {
  const src = fs.readFileSync(path.join(publicDir, f), 'utf8');
  for (const m of src.matchAll(/src="\/js\/([^"]+)"/g)) {
    if (!jsSet.has(m[1])) problems.push(`public/${f}: loads missing script ${m[1]}`);
  }
}

// --- 6. every data-page has a renderer branch -----------------------------
const pagePublic = read('public/js/page-public.js');
const pageAdmin = read('public/js/page-admin.js');
const pageUpload = read('public/js/page-upload.js');
const appJs = read('public/js/app.js');
const knownPageSources = pagePublic + pageAdmin + pageUpload + appJs;
for (const f of htmlFiles) {
  const src = fs.readFileSync(path.join(publicDir, f), 'utf8');
  const m = src.match(/data-page="([^"]+)"/);
  if (!m) {
    problems.push(`public/${f}: no data-page attribute`);
    continue;
  }
  const page = m[1];
  // Every page id must be claimed by some script, otherwise the page would
  // render nothing (the classic endless spinner).
  const claimed = new RegExp(`\\b${page}\\b`).test(knownPageSources);
  if (!claimed) {
    problems.push(`public/${f}: page id "${page}" is claimed by no page script`);
  }
}

// -------------------------------------------------------------------------
console.log(`routes: ${routes.length}`);
console.log(notes.length ? `\nnotes:\n  ${notes.join('\n  ')}` : '');
if (problems.length) {
  console.log(`\nPROBLEMS (${problems.length}):\n  ${problems.join('\n  ')}`);
  process.exitCode = 1;
} else {
  console.log('\nno structural problems found');
}
