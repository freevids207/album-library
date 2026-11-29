// test.js - interactive harness for the LOCAL TEST extension.
// Everything here talks straight to background.js.

/* global chrome, browser */

const api = typeof browser !== 'undefined' && browser.runtime ? browser : chrome;

const DEFAULT_ID = 'G571PNIXtkGfDWn'; // known-good video used in earlier sessions
const $ = (s) => document.querySelector(s);

const status = $('#status');
function log(line) {
  status.textContent += line + '\n';
}

function currentInput() {
  const v = $('#url').value.trim();
  if (!v) return DEFAULT_ID;
  const m = /\/(?:embed|watch|e)\/([A-Za-z0-9_-]+)/.exec(v);
  return m ? m[1] : v;
}

function embedUrl(id) { return 'https://anonmp4.art/embed/' + id; }

$('#load').addEventListener('click', () => {
  status.textContent = '';
  const id = currentInput();
  $('#f1').src = embedUrl(id);           // iframe: needs the cookie bridge
  $('#f2').src = embedUrl(id);           // control: same source, top-level semantics differ
  log('Loaded ' + embedUrl(id));
  log('If #1 plays without "invalid session", the bridge works.');
});

$('#dl').addEventListener('click', async () => {
  status.textContent = '';
  const id = currentInput();
  log('Resolving ' + id + ' …');
  try {
    const res = await api.runtime.sendMessage({ type: 'resolve', url: id });
    if (!res || !res.ok) throw new Error((res && res.error) || 'no answer');
    const d = res.data;
    log('title: ' + (d.title || '(none)') + '  duration: ' + d.duration + 's');
    log('direct urls: ' + (d.direct.length ? d.direct.map((x) => x.url.slice(0, 90)).join('\n  ') : 'none'));
    log('hls: ' + (d.hls ? d.hls.slice(0, 90) + '…' : 'none'));
    log('sprite: ' + (d.sprite ? d.sprite.count + ' frames @' + d.sprite.frequency + 's, grid=' + (d.sprite.grid ? JSON.stringify(d.sprite.grid) : 'probing…') : 'none'));
    log('thumb: ' + (d.thumb ? d.thumb.slice(0, 90) : 'none'));
    await api.runtime.sendMessage({ type: 'download', url: id, title: d.title || id });
    log('Queued download (FCFS). Watch the popup badge.');
  } catch (e) {
    log('ERROR: ' + (e && e.message || e));
  }
});

$('#resolve').addEventListener('click', async () => {
  status.textContent = '';
  try {
    const res = await api.runtime.sendMessage({ type: 'resolve', url: currentInput() });
    status.textContent = JSON.stringify(res, null, 2).slice(0, 4000);
  } catch (e) {
    status.textContent = 'ERROR: ' + (e && e.message || e);
  }
});

$('#prime').addEventListener('click', async () => {
  const res = await api.runtime.sendMessage({ type: 'prime' }).catch((e) => ({ error: String(e) }));
  status.textContent = 'prime: ' + JSON.stringify(res);
  refreshSession();
});

async function refreshSession() {
  try {
    const st = await api.runtime.sendMessage({ type: 'status' });
    const badge = $('#sess');
    if (st && st.ok && st.hasSession) {
      badge.textContent = 'session OK (' + st.cookieBytes + ' bytes)';
      badge.className = 'badge ok';
    } else {
      badge.textContent = 'no session - press Prime';
      badge.className = 'badge bad';
    }
  } catch (_) {
    $('#sess').textContent = 'extension not reachable';
    $('#sess').className = 'badge bad';
  }
}

refreshSession();
status.textContent = 'Ready. Default video: ' + DEFAULT_ID + ' (type another id/URL to change).';
