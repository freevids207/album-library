// scripts/audit-coverage.mjs
// Which backend routes are exercised by the test suite? A route with no test
// still works (the frontend would show it), but it is the part of the API a
// change can silently break - this list is what a review should start from.
// Run with: node scripts/audit-coverage.mjs

import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const routesSrc = fs.readFileSync(path.join(ROOT, 'functions/_lib/routes/index.js'), 'utf8');

const routes = [];
for (const m of routesSrc.matchAll(/\['(GET|POST|PATCH|DELETE|PUT)',\s*'([^']+)'/g)) {
  routes.push({ method: m[1], path: m[2] });
}

function testText() {
  const dirs = ['tests/unit', 'tests/integration'];
  let all = '';
  for (const d of dirs) {
    const full = path.join(ROOT, d);
    for (const f of fs.readdirSync(full).filter((f) => f.endsWith('.mjs'))) {
      all += fs.readFileSync(path.join(full, f), 'utf8');
    }
  }
  // The browser-level e2e script calls the live routes too, so it counts.
  all += fs.readFileSync(path.join(ROOT, 'scripts/e2e-local.sh'), 'utf8');
  return all;
}

const tests = testText();
const covered = [];
const uncovered = [];

for (const r of routes) {
  // Match the route SHAPE: `/admin/users/:id/role` is exercised by a call like
  // `/api/admin/users/7/role` or by a template literal with the id inlined.
  const shape = r.path
    .split('/')
    .filter(Boolean)
    .map((seg) =>
      seg.startsWith(':') ? '[^/`\'"\s]+' : seg.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    )
    .join('/');
  const re = new RegExp(`/(?:api/)?${shape}(?![a-zA-Z0-9_-])`);
  const hit = re.test(tests);
  (hit ? covered : uncovered).push(`${r.method} ${r.path}`);
}

console.log(`routes: ${routes.length} · named in tests: ${covered.length} · not named: ${uncovered.length}\n`);
console.log('not named by any test (review these by hand):');
for (const u of uncovered) console.log('  ' + u);
