// ui.js - tiny DOM helpers. Every string goes through textContent (via h()),
// so user text can never become HTML.

export function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs || {})) {
    if (value === null || value === undefined || value === false) continue;
    if (key === 'class') el.className = value;
    else if (key === 'html') el.innerHTML = value; // only ever used with our own literals
    else if (key.startsWith('on') && typeof value === 'function') el.addEventListener(key.slice(2), value);
    else if (key === 'dataset') Object.assign(el.dataset, value);
    else if (value === true) el.setAttribute(key, '');
    else el.setAttribute(key, String(value));
  }
  for (const child of children.flat()) {
    if (child === null || child === undefined || child === false) continue;
    el.appendChild(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return el;
}

/**
 * Destination picker: a text box that narrows the folder list as you type,
 * above the select itself. Long lists stay short without hiding anything.
 * options: [{ value, label, group? }]
 * Returns { root, select, input, setOptions } - `root` goes in the page.
 */
export function searchableSelect({ options = [], value = null, placeholder = 'Type to filter folders...', id = null } = {}) {
  let list = Array.isArray(options) ? options.slice() : [];
  const input = h('input', { type: 'search', placeholder, autocomplete: 'off' });
  const sel = h('select', id ? { id } : {});

  function paint() {
    const f = input.value.trim().toLowerCase();
    const shown = f ? list.filter((o) => String(o.label).toLowerCase().includes(f)) : list;
    clear(sel);
    if (!shown.length) sel.appendChild(h('option', { value: '' }, 'No folder matches that'));
    for (const o of shown) {
      const opt = h('option', { value: String(o.value) }, o.label);
      if (value != null && String(o.value) === String(value)) opt.selected = true;
      sel.appendChild(opt);
    }
    if (value != null && !shown.some((o) => String(o.value) === String(value))) {
      sel.insertBefore(h('option', { value: String(value) }, 'Chosen folder (hidden by the filter)'), sel.firstChild);
      sel.value = String(value);
    }
  }
  input.addEventListener('input', paint);
  paint();

  return {
    root: h('div', { class: 'picker' }, input, sel),
    select: sel,
    input,
    setOptions(next) {
      list = Array.isArray(next) ? next.slice() : [];
      paint();
    },
    setValue(v) {
      value = v;
      paint();
    },
  };
}

export const $ = (sel, root = document) => root.querySelector(sel);
export const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

export function clear(el) {
  while (el.firstChild) el.removeChild(el.firstChild);
  return el;
}

export function fmtBytes(n) {
  const num = Number(n) || 0;
  if (num < 1024) return `${num} B`;
  if (num < 1024 ** 2) return `${(num / 1024).toFixed(1)} KB`;
  if (num < 1024 ** 3) return `${(num / 1024 ** 2).toFixed(1)} MB`;
  return `${(num / 1024 ** 3).toFixed(2)} GB`;
}

export function fmtDate(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
}

export function fmtAgo(iso) {
  if (!iso) return '';
  const diff = Date.now() - new Date(iso).getTime();
  if (Number.isNaN(diff)) return '';
  const mins = Math.round(diff / 60000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins} min ago`;
  const hours = Math.round(mins / 60);
  if (hours < 24) return `${hours} h ago`;
  const days = Math.round(hours / 24);
  if (days < 30) return `${days} d ago`;
  return fmtDate(iso);
}

export function toast(message, type = 'info', ms = 4200) {
  let host = $('#toasts');
  if (!host) {
    host = h('div', { id: 'toasts' });
    document.body.appendChild(host);
  }
  const item = h('div', { class: `toast ${type}` }, message);
  host.appendChild(item);
  setTimeout(() => {
    item.style.opacity = '0';
    setTimeout(() => item.remove(), 300);
  }, ms);
}

export function state(message, { big = '', spinner = false } = {}) {
  return h('div', { class: 'state' }, spinner ? h('div', { class: 'spinner' }) : h('div', { class: 'big' }, big), h('div', {}, message));
}

export function alertBox(message, type = 'info', attrs = {}) {
  return h('div', { class: `alert ${type}`, ...attrs }, message);
}

/**
 * Album visibility control, with the rule spelled out for the person using it.
 * Only the Super Master may change it, and only between public and private:
 * everything below that level always creates a PUBLIC folder.
 */
export function visibilitySelect({ roleLevel = 0, current = 'public' } = {}) {
  const can = Number(roleLevel) >= 4;
  const sel = h('select', { disabled: !can });
  sel.appendChild(h('option', { value: 'public' }, 'Public - everybody may open it'));
  sel.appendChild(h('option', { value: 'private' }, 'Private - only the owner and staff'));
  if (current === 'unlisted') {
    sel.appendChild(h('option', { value: 'unlisted' }, 'Unlisted - link only (kept from an older setting)'));
  }
  sel.value = ['public', 'private', 'unlisted'].includes(current) ? current : 'public';
  sel.dataset.original = sel.value;
  return sel;
}

/** The text that explains the field underneath it. */
export function visibilityHelp(roleLevel) {
  return Number(roleLevel) >= 4
    ? 'Private folders are hidden from search and from other accounts. Unlisted folders are reachable only by their link.'
    : 'Only the Super Master can make a folder private. Folders below that level are always public - everybody may open them.';
}

/** Only send `visibility` when it really changed (the server decides the rest). */
export function visibilityValue(sel) {
  if (!sel || sel.disabled || sel.value === sel.dataset.original) return undefined;
  return sel.value;
}

let modalCount = 0;

/** Blocking modal. Returns { close, root, body }. */
export function modal({ title, body, actions = [], wide = false }) {
  const bodyEl = h('div', { class: 'modal-body' });
  if (typeof body === 'string') bodyEl.textContent = body;
  else if (body) bodyEl.appendChild(body);

  const actionsEl = h('div', { class: 'actions' });
  const closeBtn = h('button', { class: 'btn ghost', type: 'button' }, 'Close');
  const root = h('div', { class: 'modal', role: 'dialog', 'aria-modal': 'true', style: wide ? 'max-width:760px' : '' });
  const backdrop = h('div', { class: 'modal-backdrop', id: `modal-${++modalCount}` });

  const close = () => {
    backdrop.remove();
    document.removeEventListener('keydown', onKey);
  };
  const onKey = (e) => {
    if (e.key === 'Escape') close();
  };
  closeBtn.addEventListener('click', close);

  for (const action of actions) {
    if (action.closeOnClick !== false) {
      actionsEl.appendChild(
        h('button', { class: `btn ${action.class || 'secondary'}`, type: 'button', onclick: () => { close(); action.onClick && action.onClick(); } }, action.label)
      );
    } else {
      actionsEl.appendChild(h('button', { class: `btn ${action.class || 'secondary'}`, type: 'button', onclick: () => action.onClick && action.onClick() }, action.label));
    }
  }
  actionsEl.appendChild(closeBtn);

  root.appendChild(h('h3', {}, title));
  root.appendChild(bodyEl);
  root.appendChild(actionsEl);
  backdrop.appendChild(root);
  backdrop.addEventListener('click', (e) => { if (e.target === backdrop) close(); });
  document.addEventListener('keydown', onKey);
  document.body.appendChild(backdrop);
  return { close, root, body: bodyEl };
}

export function confirmModal(message, { label = 'Confirm', danger = true } = {}) {
  return new Promise((resolve) => {
    let decided = false;
    const m = modal({
      title: 'Please confirm',
      body: h('p', {}, message),
      actions: [
        {
          label,
          class: danger ? 'danger' : 'success',
          closeOnClick: false,
          onClick: () => {
            decided = true;
            m.close();
            resolve(true);
          },
        },
      ],
    });
    const backdrop = m.root.parentElement;
    backdrop.addEventListener('click', (e) => {
      if (e.target === backdrop && !decided) resolve(false);
    });
    document.addEventListener(
      'keydown',
      function esc(e) {
        if (e.key === 'Escape' && !decided) {
          resolve(false);
          document.removeEventListener('keydown', esc);
        }
      }
    );
  });
}

export function promptModal(title, { label = 'Value', value = '', placeholder = '', confirmLabel = 'Save', type = 'text' } = {}) {
  return new Promise((resolve) => {
    const input = h('input', { type, value, placeholder });
    const m = modal({
      title,
      body: h('div', {}, h('label', {}, label), input),
      actions: [
        {
          label: confirmLabel,
          class: 'primary',
          closeOnClick: false,
          onClick: () => {
            const v = input.value;
            m.close();
            resolve(v);
          },
        },
      ],
    });
    input.focus();
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        const v = input.value;
        m.close();
        resolve(v);
      }
    });
    m.root.parentElement.addEventListener('click', (e) => {
      if (e.target === m.root.parentElement) resolve(null);
    });
  });
}

export function pager({ page, total, pageSize, onPage }) {
  const pages = Math.max(1, Math.ceil(total / (pageSize || 24)));
  if (pages <= 1) return h('div');
  const btn = (label, target, disabled) =>
    h('button', { class: 'btn secondary sm', type: 'button', disabled, onclick: () => onPage(target) }, label);
  return h('div', { class: 'pager' },
    btn('Prev', page - 1, page <= 1),
    h('span', { class: 'muted' }, `Page ${page} of ${pages} (${total} total)`),
    btn('Next', page + 1, page >= pages)
  );
}

export function selectOptions(selectEl, options) {
  clear(selectEl);
  for (const opt of options) {
    selectEl.appendChild(h('option', { value: opt.value, selected: opt.selected }, opt.label));
  }
}

export async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const ta = h('textarea', { style: 'position:fixed;opacity:0' });
    ta.value = text;
    document.body.appendChild(ta);
    ta.select();
    let ok = false;
    try {
      ok = document.execCommand('copy');
    } catch {
      ok = false;
    }
    ta.remove();
    return ok;
  }
}