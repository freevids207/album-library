// router.js - URL map matching, request context, CSRF gate, error handling.

import { ROUTES } from './routes/index.js';
import { json, apiError } from './http.js';
import { verifyCsrf, loadViewer } from './auth.js';
import { loadCoreSettings } from './db.js';
import { ROLE } from './config.js';
import { powersFor } from './powers.js';

function match(pattern, segments) {
  const p = pattern.split('/').filter(Boolean);
  if (p.length !== segments.length) return null;
  const params = {};
  for (let i = 0; i < p.length; i++) {
    const seg = p[i];
    if (seg.startsWith(':')) params[seg.slice(1)] = decodeURIComponent(segments[i]);
    else if (seg !== segments[i]) return null;
  }
  return params;
}

export async function route(context) {
  const data = context.data || {};
  const request = context.request;
  const url = data.url || new URL(request.url);
  const method = request.method.toUpperCase();
  const segments = url.pathname
    .replace(/^\/api\/?/, '')
    .split('/')
    .filter(Boolean)
    .map((s) => {
      try {
        return decodeURIComponent(s);
      } catch {
        return s;
      }
    });

  const viewer = await loadViewer({ db: data.db, request, cookies: data.cookies });

  // "Last seen" is written by loadViewer, inside the same 5-minute throttle
  // as the session touch - it used to be an extra UPDATE on every request.

  // CSRF on every state-changing request (GET/HEAD/OPTIONS are read-only).
  const csrf = verifyCsrf(request, data.cookies);
  if (!csrf.ok) return apiError(403, csrf.code, csrf.message);

  // Forced password change (owner feature): while the flag is set the account
  // may only reach what is needed to SEE and COMPLETE the change - every
  // other API answers 403 password_change_required until it is done.
  if (viewer.user && viewer.user.must_change_password) {
    const p = url.pathname;
    const allowedForForcedChange =
      p === '/api/config' ||
      p === '/api/auth/password' ||
      p === '/api/auth/logout' ||
      p === '/api/health';
    if (!allowedForForcedChange) {
      return apiError(403, 'password_change_required', 'You must change your password before continuing.');
    }
  }

  const settings = await loadCoreSettings(data.db);

  // Maintenance mode (owner switch): the public site is paused, but the Super
  // Master and a settings delegate can still sign in and fix things.
  if (String(settings.maintenance_mode) === '1') {
    const canAdminister = Number(viewer.role) >= ROLE.SUPER_MASTER || powersFor(settings, viewer.user).has('settings');
    if (!canAdminister) {
      const p = url.pathname;
      const allowed =
        p === '/api/config' || p === '/api/health' || p === '/api/rules' || p.startsWith('/api/auth/');
      if (!allowed) {
        return apiError(
          503,
          'maintenance',
          'The site is in maintenance mode. Please try again shortly.'
        );
      }
    }
  }

  // Guest-viewing switch (Super Master control). Anonymous visitors keep the
  // config, health, rules and the whole auth surface (so they can sign in),
  // but every catalogue/content API answers 403 until it is switched back on.
  if (settings.guest_viewing_enabled === '0' && !viewer.user) {
    const p = url.pathname;
    const allowed =
      p === '/api/config' || p === '/api/health' || p === '/api/rules' || p.startsWith('/api/auth/');
    if (!allowed) {
      return apiError(
        403,
        'guest_viewing_disabled',
        'Browsing is turned off for visitors. Please sign in to view this site.'
      );
    }
  }

  const ctx = {
    request,
    env: data.env,
    db: data.db,
    url,
    query: url.searchParams,
    params: {},
    viewer,
    settings,
    ip: data.ip,
    ipHash: data.ipHash,
    cookies: data.cookies,
    data,
    require(minRole) {
      if (!viewer.user) return apiError(401, 'auth', 'Sign in to continue.');
      if (Number(viewer.role) < Number(minRole)) {
        return apiError(403, 'forbidden', 'You do not have permission to do that.');
      }
      return null;
    },
    requireSuper() {
      if (!viewer.user || Number(viewer.role) !== ROLE.SUPER_MASTER) {
        return apiError(403, 'forbidden', 'You do not have permission to do that.');
      }
      return null;
    },
    json,
    error: apiError,
  };

  for (const routeEntry of ROUTES) {
    if (routeEntry.method !== method) continue;
    const params = match(routeEntry.path, segments);
    if (!params) continue;
    ctx.params = params;
    try {
      const result = await routeEntry.handler(ctx);
      if (result instanceof Response) return result;
      return json({ ok: true, ...(result || {}) });
    } catch (err) {
      const status = err && err.status ? Number(err.status) : 500;
      if (status >= 500) {
        console.error('api_error', method, url.pathname, err && err.stack ? err.stack : err);
        return apiError(500, 'server_error', 'Something went wrong on our side. Please try again.');
      }
      return apiError(status, 'bad_request', (err && err.message) || 'Invalid request.');
    }
  }

  return apiError(404, 'not_found', 'No such endpoint.');
}