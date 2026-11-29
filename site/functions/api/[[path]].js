// functions/api/[[path]].js - the single entry point for /api/*.
// Everything is routed from _lib/router.js so the URL map can be read in one
// place and unit-tested without Cloudflare.

import { route } from '../_lib/router.js';

export async function onRequest(context) {
  return route(context);
}
