// api.js - one fetch wrapper for the whole site.
// Always sends the CSRF header on state-changing calls; never stores secrets.

function csrfToken() {
  const m = document.cookie.match(/(?:^|;\s*)al_csrf=([^;]+)/);
  return m ? decodeURIComponent(m[1]) : '';
}

export class ApiError extends Error {
  constructor(status, code, message, data) {
    super(message);
    this.status = status;
    this.code = code;
    this.data = data;
  }
}

export async function api(path, options = {}) {
  const method = (options.method || 'GET').toUpperCase();
  const headers = { accept: 'application/json', ...(options.headers || {}) };
  let body;
  if (options.body !== undefined && options.body !== null) {
    if (options.raw) {
      body = options.body;
    } else {
      headers['content-type'] = 'application/json';
      body = JSON.stringify(options.body);
    }
  }
  if (method !== 'GET' && method !== 'HEAD') {
    headers['x-csrf-token'] = csrfToken();
  }

  let res;
  try {
    res = await fetch(`/api${path}`, { method, headers, body, credentials: 'same-origin' });
  } catch (err) {
    throw new ApiError(0, 'network', 'Network error - check your connection and try again.', null);
  }

  let data = null;
  const text = await res.text();
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = null;
    }
  }
  if (!res.ok) {
    const message = (data && data.error && data.error.message) || `Request failed (${res.status}).`;
    const code = (data && data.error && data.error.code) || 'error';
    throw new ApiError(res.status, code, message, data);
  }
  return data;
}

export const get = (path) => api(path);
export const post = (path, body) => api(path, { method: 'POST', body });
export const patch = (path, body) => api(path, { method: 'PATCH', body });
export const del = (path, body) => api(path, { method: 'DELETE', body });

export function csrf() {
  return csrfToken();
}

export function qs(name, fallback = null) {
  const v = new URLSearchParams(location.search).get(name);
  return v === null ? fallback : v;
}