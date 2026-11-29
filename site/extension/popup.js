// popup.js - status + queue display for the LOCAL TEST extension.

/* global chrome, browser */

const api = typeof browser !== 'undefined' && browser.runtime ? browser : chrome;

const sess = document.getElementById('sess');
const verEl = document.getElementById('ver');
if (verEl) verEl.textContent = 'build ' + api.runtime.getManifest().version;
const sessNote = document.getElementById('sessNote');
const queueEl = document.getElementById('queue');

function renderQueue(items) {
  if (!items || !items.length) { queueEl.textContent = 'Queue idle.'; return; }
  queueEl.innerHTML = '';
  for (const it of items) {
    const row = document.createElement('div');
    row.className = 'qrow';
    const dot = document.createElement('span');
    dot.className = 'dot ' + (it.state === 'done' ? 'done' : it.state === 'error' ? 'error' : it.state === 'queued' ? 'queued' : '');
    const name = document.createElement('span');
    let text = (it.filename || it.title || it.url);
    if (it.quality) text += ' \u00B7 ' + it.quality;
    if (it.state === 'running') {
      if (it.pct) text += ' ' + it.pct + '%';
      text += ' \u00B7 ' + (it.stage || 'working\u2026');
      if (it.bytes && it.total) {
        text += ' (' + (it.bytes / 1048576).toFixed(1) + '/' + (it.total / 1048576).toFixed(1) + ' MB)';
      }
    } else if (it.state === 'queued') {
      text += ' \u00B7 queued';
    } else if (it.state === 'error') {
      text += ' - ' + (it.error || 'failed');
    } else if (it.state === 'done' && it.savedAs) {
      // The name the BROWSER actually gave the file - if it is ever not what we
      // asked for, it shows here instead of being invisible.
      text += ' \u00b7 saved as ' + it.savedAs;
    }
    if (it.state === 'done' && it.savedAs && it.filename && it.savedAs !== it.filename) {
      name.title = 'asked for: ' + it.filename + '\nsaved as: ' + it.savedAs;
    }
    name.textContent = text;
    name.title = it.url;
    row.appendChild(dot);
    row.appendChild(name);
    queueEl.appendChild(row);
  }
}

async function refresh() {
  try {
    const st = await api.runtime.sendMessage({ type: 'status' });
    if (st && st.ok) {
      sess.textContent = st.hasSession ? 'OK' : 'missing';
      sess.className = 'badge ' + (st.hasSession ? 'ok' : 'bad');
      sessNote.textContent = st.hasSession
        ? st.cookieBytes + ' bytes of session cookie being injected into embed frames.'
        : 'No anonmp4.art cookie yet - press "Prime session" once, then reload your tab.';
      renderQueue(st.queue);
    } else {
      sess.textContent = 'error';
      sessNote.textContent = (st && st.error) || 'Background did not answer.';
    }
  } catch (e) {
    sess.textContent = 'error';
    sessNote.textContent = String(e && e.message || e);
  }
}

document.getElementById('resync').addEventListener('click', async () => {
  await api.runtime.sendMessage({ type: 'sync-cookies' }).catch(() => {});
  setTimeout(refresh, 500);
});

document.getElementById('prime').addEventListener('click', async () => {
  sessNote.textContent = 'Priming (opens the provider once in a background tab)…';
  const res = await api.runtime.sendMessage({ type: 'prime' }).catch((e) => ({ error: String(e) }));
  sessNote.textContent = res && res.primed
    ? 'Primed: a fresh session cookie now exists.'
    : res && res.had ? 'Session already existed.'
    : (res && res.error) || 'Prime failed.';
  refresh();
});

document.getElementById('clear').addEventListener('click', async () => {
  const res = await api.runtime.sendMessage({ type: 'queue-clear-done' }).catch(() => null);
  if (res && res.queue) renderQueue(res.queue);
});

document.getElementById('testpage').addEventListener('click', () => {
  api.tabs.create({ url: chrome.runtime.getURL('test.html') });
});

api.runtime.onMessage.addListener((m) => { if (m && m.type === 'queue') refresh(); });
refresh();
setInterval(refresh, 2000);

// Build marker: visible in the popup so an extension that was never
// reloaded after a code change is obvious at a glance.
try { document.getElementById('ver').textContent = 'build ' + api.runtime.getManifest().version; } catch (_) { /* no element */ }
