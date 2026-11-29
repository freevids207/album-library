// security.js - response headers applied to every response (assets and API).

import { providerOrigins } from './config.js';

/** Clones the response so we can add headers even when the original is immutable. */
export function withHeaders(response, mutate) {
  const headers = new Headers(response.headers);
  mutate(headers);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

export function securityHeaders(response, env) {
  const origins = providerOrigins(env).join(' ');
  const csp = [
    "default-src 'self'",
    "base-uri 'self'",
    "object-src 'none'",
    "frame-ancestors 'self'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob: https:",
    "media-src https: blob:",
    `connect-src 'self' ${origins}`,
    'frame-src https:',
    "font-src 'self' data:",
    "form-action 'self'",
  ].join('; ');

  return withHeaders(response, (h) => {
    h.set('content-security-policy', csp);
    h.set('x-content-type-options', 'nosniff');
    h.set('x-frame-options', 'SAMEORIGIN');
    h.set('referrer-policy', 'strict-origin-when-cross-origin');
    h.set('permissions-policy', 'camera=(), microphone=(), geolocation=(), payment=(), usb=()');
    h.set('cross-origin-opener-policy', 'same-origin');
    h.set('strict-transport-security', 'max-age=31536000; includeSubDomains');
    if (!h.has('cache-control')) h.set('cache-control', 'no-store');
  });
}