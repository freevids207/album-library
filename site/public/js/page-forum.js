// page-forum.js - full Forum UI: categories, threads, posts, compose, search
import { h, $, clear, toast, modal, copyText, fmtDate, fmtAgo, state, alertBox } from './ui.js';
import { get, post, del, csrf } from './api.js';

// ---- helpers ----
function threadRow(t, viewerId) {
  const unread = Number(t.unread_count) || 0;
  const star = unread > 0 ? h('span', { class: 'unread-dot' }, '') : null;
  return h('a', { class: 'forum-thread' + (unread > 0 ? ' has-unread' : ''), href: `/forum.html?thread=${t.id}` },
    h('div', { class: 'threadrow' },
      h('div', { class: 'thread-main' },
        star,
        h('div', { class: 'thread-title' }, t.title),
        h('div', { class: 'thread-meta muted' },
          h('span', {}, t.owner_username || '—'),
          ' · ',
          fmtAgo(t.created_at),
          ' · ',
          t.post_count || 0, ' post' + ((t.post_count || 0) === 1 ? '' : 's')
        )
      ),
      h('div', { class: 'thread-clip' },
        h('span', { class: 'badge' + (t.is_pinned ? ' pinned' : '') }, t.is_pinned ? 'Pinned' : 'New')
      )
    )
  );
}

function postRow(p, viewerId, threadLast) {
  const isMine = Number(p.user_id) === viewerId;
  return h('div', { class: 'post' + (isMine ? ' mine' : '') },
    h('div', { class: 'post-head' },
      h('a', { class: 'post-author', href: `/profile.html?u=${encodeURIComponent(p.owner_username)}` }, p.owner_username || 'Guest'),
      ' · ',
      fmtDate(p.created_at),
      isMine ? h('button', { class: 'btn ghost ghost-xs', type: 'button' }, 'Edit') : null
    ),
    h('div', { class: 'post-body', style: 'white-space:pre-wrap' }, p.body || ''),
    p.is_edited ? h('span', { class: 'muted', style: 'font-size:0.75rem' }, ' (edited)') : null
  );
}

// ---- page ----
export async function initForumPage() {
  const host = $('#forum-host');
  if (!host) return;

  const url = new URL(location.href);
  const threadId = url.searchParams.get('thread');
  const catId = url.searchParams.get('cat');
  const q = url.searchParams.get('q') || '';

  clear(host);

  // Header banner: title + tabs
  host.appendChild(h('div', { class: 'forum-page-header' },
    h('h2', {}, 'Community'),
    h('form', { class: 'forum-search-form', onsubmit: (e) => { e.preventDefault(); const v = e.target[0].value.trim(); if (v) location.href = `/forum.html?q=${encodeURIComponent(v)}`; } },
      h('input', { type: 'search', placeholder: 'Search threads…', value: q })
    )
  ));

  if (threadId) {
    // ---- Thread view ----
    const resp = await get(`/forums/threads/${threadId}`);
    if (resp.ok === false) { host.appendChild(state(resp.error?.message || 'Thread not found', { big: '?' })); return; }
    const { thread, posts } = resp;
    const viewerId = window.__USER?.id;

    host.appendChild(h('div', { class: 'forum-thread-wrap', dataset: { threadId: thread.id } },
      // breadcrumb
      h('nav', { class: 'crumbs muted' },
        h('a', { href: '/forum.html' }, 'Forums'),
        ' › ',
        thread.title
      ),
      // thread header
      h('div', { class: 'thread-header' },
        h('h3', {}, thread.title),
        h('div', { class: 'muted' }, `by ${thread.owner_username || 'Guest'} · ${fmtDate(thread.created_at)} · ${posts.length} post${posts.length === 1 ? '' : 's'}`),
        // reply box
        h('div', { class: 'thread-reply' },
          h('textarea', { id: 'post-body', placeholder: 'Write your reply…', rows: 4, style: 'width:100%;font-family:inherit;font-size:inherit' }),
          h('div', { class: 'row', style: 'gap:8px;margin-top:6px' },
            h('button', { id: 'post-send', class: 'btn primary', type: 'button' }, 'Reply'),
            h('span', { class: 'muted' }, 'Sign in to reply.')
          )
        )
      ),
      // posts
      h('div', { id: 'thread-posts' },
        ...(posts.length ? posts.map(p => postRow(p, viewerId, thread.id)) : [h('div', { class: 'forum-empty' }, 'No replies yet. Be the first.')]
        )
      ),
      h('div', { class: 'forum-loading-row', style: 'height:8px' })
    ));
    return;
  }

  if (catId) {
    // ---- Single category ----
    const catResp = await get(`/forums/${catId}/threads`);
    if (catResp.ok === false) { host.appendChild(state(catResp.error?.message || 'Category not found', { big: '?' })); return; }
    const cat = catResp.forum || catResp.forums?.[0];
    const threads = catResp.threads || catResp.results || [];

    host.appendChild(h('div', { class: 'forum-cat-wrap' },
      h('nav', { class: 'crumbs muted' }, h('a', { href: '/forum.html' }, 'Forums'), ' › ', cat.name),
      h('h3', {}, cat.name),
      cat.description ? h('p', { class: 'muted' }, cat.description) : null,
      h('div', { class: 'forum-threads-header row' },
        h('span', {}, 'Threads'),
        viewerId ? h('a', { class: 'btn secondary sm', href: `/forum.html?cat=${catId}&new=1` }, '+ New thread') : null
      ),
      h('div', { id: 'cat-threads' },
        ...(threads.length ? threads.map(t => threadRow(t, viewerId)) : [h('div', { class: 'forum-empty' }, 'No threads here yet.')]
        )
      ),
      h('div', { class: 'forum-loading-row', style: 'height:8px' })
    ));
    return;
  }

  if (q) {
    // ---- Search results ----
    const sr = await get('/forums/search?q=' + encodeURIComponent(q));
    if (sr.ok === false) { host.appendChild(state(sr.error?.message || 'Search failed', { big: '?' })); return; }
    const threads = sr.threads || [];
    host.appendChild(h('div', { class: 'forum-search-wrap' },
      h('h3', {}, `Search: “${q}”`),
      h('div', { id: 'search-threads' },
        ...(threads.length ? threads.map(t => threadRow(t, null)) : [h('div', { class: 'forum-empty' }, 'No threads matched.')]
        )
      ),
      h('div', { class: 'forum-loading-row', style: 'height:8px' })
    ));
    return;
  }

  // ---- Category list ----
  const cats = await get('/forums');
  if (cats.ok === false) { host.appendChild(state(cats.error?.message || 'Could not load forums', { big: '!' })); return; }
  const list = (cats.forums || cats.results || []).filter(f => !f.is_hidden);

  const forumList = h('div', { class: 'forum-cat-list' },
    ...(list.length ? list.map(cat => {
      const cnt = Number(cat.thread_count) || 0;
      const card = h('div', { class: 'forum-cat-card' },
        h('a', { class: 'forum-cat-title', href: `/forum.html?cat=${cat.id}` },
          h('div', { class: 'cat-main' },
            h('div', { class: 'cat-name-row' },
              h('span', {}, cat.name),
              cnt > 0 ? h('span', { class: 'cat-count' }, cnt + ' thread' + (cnt === 1 ? '' : 's')) : null
            ),
            cat.description ? h('p', { class: 'cat-desc muted' }, cat.description) : null
          )
        )
      );
      return card;
    }) : [h('div', { class: 'forum-empty' }, 'No forums yet.')]
  ));
  host.appendChild(forumList);
}

// ---- new thread modal ----
export async function showNewThreadModal(catId) {
  const { close, body } = modal({
    title: 'New thread',
    body: h('div', {},
      h('input', { id: 'nt-title', type: 'text', placeholder: 'Thread title…', style: 'width:100%' }),
      h('div', { style: 'margin-top:8px' },
        h('textarea', { id: 'nt-body', placeholder: 'Optional first post…', rows: 6, style: 'width:100%;font-family:inherit;font-size:inherit' })
      ),
      h('p', { class: 'muted', style: 'margin-top:6px;font-size:0.8rem' }, 'Signed-in members can start threads.')
    ),
    actions: [{ label: 'Post thread', class: 'primary', closeOnClick: false, onClick: async () => {
      const title = $('#nt-title')?.value.trim();
      if (!title) return close();
      const bodyText = $('#nt-body')?.value.trim() || '';
      try {
        const r = await post(`/forums/${catId}/threads`, { title, body: bodyText });
        toast('Thread posted.', 'success');
        close();
        setTimeout(() => location.href = `/forum.html?thread=${r.thread.id}`, 150);
      } catch (e) {
        toast(e?.message || 'Could not post thread.', 'error');
      }
    }}]
  });
  setTimeout(() => $('#nt-title')?.focus(), 50);
}

// ---- reply send ----
export function initReply() {
  const send = $('#post-send');
  if (!send) return;
  // Get thread ID from the page's data attribute or URL
  const threadId = $('#forum-host')?.dataset?.threadId ||
    new URL(location.href).searchParams.get('thread');
  if (!threadId) return;
  send.addEventListener('click', async () => {
    const body = $('#post-body')?.value.trim();
    if (!body) return toast('Write something before replying.', 'info');
    try {
      await post('/forums/reply', { thread_id: threadId, body });
      toast('Reply posted.', 'success');
      setTimeout(() => location.reload(), 200);
    } catch (e) {
      toast(e?.message || 'Could not post reply.', 'error');
    }
  });
}
