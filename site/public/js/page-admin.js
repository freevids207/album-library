// page-admin.js - Moderation dashboard (Masters) and the Super Master admin
// dashboard (including User Password Management, permissions, backup, settings).

import { ready, currentUser, requireLogin } from './app.js';
import { get, post, patch, del, qs } from './api.js';
import { h, $, clear, fmtDate, fmtAgo, fmtBytes, toast, modal, confirmModal, state, alertBox, pager, copyText, promptModal } from './ui.js';
import { allServers } from './provider.js';

const page = document.body.dataset.page;
let tab = qs('tab') || (page === 'moderation' ? 'reports' : 'overview');
let query = '';

ready().then(init);

function tabsHost(items) {
  return h('div', { class: 'tabs' },
    ...items.map(([value, label]) =>
      h('button', {
        type: 'button',
        class: value === tab ? 'active' : '',
        onclick: () => { tab = value; history.replaceState(null, '', `?tab=${value}`); init(); },
      }, label)
    ));
}

async function init() {
  const user = currentUser();
  // The Users directory is open to everybody (owner rule), so a visitor lands
  // straight on it; every other tool on these two pages needs a session.
  if (page === 'moderation' && !user) tab = 'users';
  if (!user && !(page === 'moderation' && tab === 'users')) {
    clear($('#view')).appendChild(state('Sign in to see this area.', { big: '\u2699\uFE0F' }));
    return;
  }
  const isStaff = Boolean(user && Number(user.role_level) >= 3);
  // Owner powers: the Super Master has every one; a Master may hold a subset
  // delegated from Settings -> Owner powers.
  const isOwner = Boolean(user && Number(user.role_level) >= 4);
  const myPowers = user && Array.isArray(user.powers) ? user.powers : [];
  const can = (p) => isOwner || myPowers.includes(p);
  if (page === 'admin' && !isOwner && !myPowers.length) {
    clear($('#view')).appendChild(state('This area is for the Super Master.', { big: '\uD83D\uDD10' }));
    return;
  }
  // Members and Newbies get the Users directory plus their own Requests inbox;
  // every other moderation tool stays for Masters and above (the server
  // enforces it too).
  if (page === 'moderation' && !isStaff && tab !== 'requests') tab = 'users';

  const host = $('#view');
  clear(host);

  if (page === 'moderation') {
    host.appendChild(h('h1', {}, isStaff ? 'Moderation dashboard' : 'User directory'));
    host.appendChild(tabsHost(
      isStaff
        ? [
            ['reports', 'Reports'],
            ['queue', 'Deletion queue'],
            ['requests', 'Requests'],
            ['pending', 'Guest uploads'],
            ['hidden', 'Hidden content'],
            ['users', 'Users'],
          ]
        : [
            ['users', 'Users'],
            ['requests', 'Requests'],
          ]
    ));
  } else {
    host.appendChild(h('h1', {}, isOwner ? 'Super Master dashboard' : 'Owner powers (delegated to you)'));
    const adminTabs = [];
    if (isOwner || isStaff) adminTabs.push(['overview', 'Overview'], ['report', 'Report'], ['users', 'Users']);
    if (can('passwords')) adminTabs.push(['passwords', 'User passwords'], ['requests', 'Password requests']);
    if (can('invites')) adminTabs.push(['invites', 'Invitations']);
    if (isOwner) adminTabs.push(['permissions', 'Master permissions']);
    if (can('settings')) adminTabs.push(['settings', 'Settings & library']);
    if (isOwner) adminTabs.push(['bin', 'Recycle bin']);
    if (can('audit') || isOwner) adminTabs.push(['audit', 'Audit log']);
    if (can('backup')) adminTabs.push(['backup', 'Backup']);
    if (!adminTabs.some(([value]) => value === tab)) tab = adminTabs[0][0];
    host.appendChild(tabsHost(adminTabs));
  }
  const body = h('div', { id: 'admin-body' });
  host.appendChild(body);
  body.appendChild(state('Loading...', { spinner: true }));

  try {
    if (page === 'moderation') await renderModeration(body);
    else await renderAdmin(body);
  } catch (e) {
    clear(body).appendChild(state(e.message, { big: '!' }));
  }
}

// ===========================================================================
// MODERATION
// ===========================================================================
async function renderModeration(body) {
  clear(body);
  if (tab === 'reports') return renderReports(body);
  if (tab === 'queue') return renderQueue(body);
  if (tab === 'requests') return renderMoveRename(body);
  if (tab === 'pending') return renderPending(body);
  if (tab === 'hidden') return renderHidden(body);
  if (tab === 'users') return renderUsers(body);
}

async function renderReports(body) {
  const statusSel = h('select', { onchange: () => load() }, ...['pending', 'approved', 'rejected', 'dismissed', 'resolved', 'all'].map((s) => h('option', { value: s }, s)));
  const box = h('div');
  body.appendChild(h('section', { class: 'card' },
    h('div', { class: 'row' }, h('label', { style: 'margin:0' }, 'Status ', statusSel)),
    h('p', { class: 'muted' }, 'Approving a report queues the video for permanent deletion review; it never deletes anything by itself.'),
    box));

  async function load() {
    clear(box).appendChild(state('Loading...', { spinner: true }));
    let data;
    try { data = await get(`/moderation/reports?status=${statusSel.value}`); }
    catch (e) { clear(box).appendChild(state(e.message, { big: '!' })); return; }
    clear(box);
    if (!data.reports.length) { box.appendChild(state('No reports here.', { big: '\u2705' })); return; }
    for (const r of data.reports) {
      box.appendChild(h('div', { class: 'upload-item' },
        h('div', { class: 'row between' },
          h('div', { class: 'grow' },
            h('strong', {}, r.target_title || `#${r.target_id}`),
            h('div', { class: 'muted', style: 'font-size:.82rem' }, `${r.target_type} · ${r.reason}${r.note ? ` · ${r.note}` : ''}`),
            h('div', { class: 'muted', style: 'font-size:.8rem' }, `${r.reporter_username || 'guest'} · ${fmtAgo(r.created_at)}`)),
          h('span', { class: `pill ${r.status === 'pending' ? 'warn' : r.status === 'approved' ? 'danger' : 'ok'}` }, r.status)),
        r.status === 'pending' ? h('div', { class: 'row', style: 'margin-top:8px' },
          act('approve', 'Approve', 'danger'),
          act('recommend', 'Recommend deletion', 'secondary'),
          act('reject', 'Reject', 'ghost'),
          act('dismiss', 'Dismiss', 'ghost'),
          act('resolve', 'Resolve', 'ghost')) : null));
    }
    function act(action, label, cls) {
      return h('button', { class: `btn sm ${cls}`, type: 'button', onclick: async () => {
        try {
          await post(`/moderation/reports/${r.id}/decide`, { action });
          toast(`${label} recorded.`, 'success');
          load();
        } catch (e) { toast(e.message, 'error'); }
      } }, label);
    }
  }
  await load();
}

async function renderQueue(body) {
  const box = h('div');
  body.appendChild(h('section', { class: 'card' },
    h('h2', {}, 'Deletion queue'),
    h('p', { class: 'muted' }, 'Priority: (1) reports approved by a Master, (2) more distinct reporters, (3) earlier submission. Permanent deletion happens on the video page and only if you hold the permission.'),
    box));
  const data = await get('/moderation/deletion-queue');
  clear(box);
  if (!data.tasks.length) { box.appendChild(state('The queue is empty.', { big: '\u2705' })); return; }
  for (const t of data.tasks) {
    box.appendChild(h('div', { class: 'upload-item' },
      h('div', { class: 'row between' },
        h('div', { class: 'grow' },
          h('strong', {}, t.video_title || `video #${t.video_id}`),
          h('div', { class: 'muted', style: 'font-size:.82rem' }, `priority ${t.priority_score} · ${t.reporter_count} reporter(s) · ${t.reason || 'no reason'}`),
          t.last_error ? h('div', { class: 'muted', style: 'font-size:.8rem' }, `last error: ${t.last_error}`) : null),
        h('span', { class: `pill ${t.status === 'done' ? 'ok' : t.status === 'queued' ? 'warn' : 'danger'}` }, t.status)),
      h('div', { class: 'row', style: 'margin-top:8px' },
        h('a', { class: 'btn secondary sm', href: `/video.html?id=${t.video_link}` }, 'Open video'),
        ['queued', 'awaiting_retry', 'failed'].includes(t.status) ? h('button', { class: 'btn ghost sm', type: 'button', onclick: async () => {
          try { await post(`/moderation/deletion-queue/${t.id}/decide`, { action: 'reject' }); toast('Rejected.', 'success'); render(); } catch (e) { toast(e.message, 'error'); }
        } }, 'Reject') : null,
        ['rejected', 'cancelled'].includes(t.status) ? h('button', { class: 'btn ghost sm', type: 'button', onclick: async () => {
          try { await post(`/moderation/deletion-queue/${t.id}/decide`, { action: 'approve' }); toast('Re-queued.', 'success'); render(); } catch (e) { toast(e.message, 'error'); }
        } }, 'Re-queue') : null)));
  }
}

async function renderPending(body) {
  const box = h('div');
  body.appendChild(h('section', { class: 'card' },
    h('h2', {}, 'Guest uploads awaiting approval'),
    h('p', { class: 'muted' }, 'Only visible when "guest uploads require approval" is switched on in Settings.'),
    box));
  const data = await get('/moderation/pending-uploads');
  clear(box);
  if (!data.videos.length) { box.appendChild(state('Nothing is waiting for approval.', { big: '\u2705' })); return; }
  for (const v of data.videos) {
    box.appendChild(h('div', { class: 'upload-item' },
      h('div', { class: 'row between' },
        h('div', { class: 'grow' }, h('strong', {}, v.title), h('div', { class: 'muted', style: 'font-size:.82rem' }, `${v.filename} · ${fmtAgo(v.created_at)}`)),
        h('span', { class: 'row', style: 'gap:6px' },
          h('button', { class: 'btn success sm', type: 'button', onclick: async () => {
            try { await post(`/moderation/videos/${v.id}/decide`, { action: 'approve' }); toast('Approved.', 'success'); render(); } catch (e) { toast(e.message, 'error'); }
          } }, 'Approve'),
          h('button', { class: 'btn danger sm', type: 'button', onclick: async () => {
            try { await post(`/moderation/videos/${v.id}/decide`, { action: 'reject' }); toast('Rejected and hidden.', 'success'); render(); } catch (e) { toast(e.message, 'error'); }
          } }, 'Reject')))));
  }
}

async function renderHidden(body) {
  const box = h('div');
  body.appendChild(h('section', { class: 'card' },
    h('h2', {}, 'Hidden or unlisted content'),
    h('p', { class: 'muted' }, 'Hiding is reversible and audited; it is not deletion.'),
    box));
  const data = await get('/videos?size=48');
  clear(box);
  const hidden = data.videos.filter((v) => v.is_hidden || v.status !== 'active');
  if (!hidden.length) { box.appendChild(state('Nothing is hidden.', { big: '\u2705' })); return; }
  for (const v of hidden) {
    box.appendChild(h('div', { class: 'upload-item' },
      h('div', { class: 'row between' },
        h('div', { class: 'grow' }, h('strong', {}, v.title), h('div', { class: 'muted', style: 'font-size:.82rem' }, `status: ${v.status}`)),
        h('span', { class: 'row', style: 'gap:6px' },
          h('button', { class: 'btn success sm', type: 'button', onclick: async () => {
            try { await post(`/moderation/videos/${v.id}/visibility`, { status: 'active' }); toast('Restored.', 'success'); render(); } catch (e) { toast(e.message, 'error'); }
          } }, 'Restore'),
          h('a', { class: 'btn ghost sm', href: `/video.html?id=${v.link_id}` }, 'Open')))));
  }
}

// ===========================================================================
// ADMIN
// ===========================================================================
async function renderAdmin(body) {
  clear(body);
  if (tab === 'overview') return renderOverview(body);
  if (tab === 'report') return renderReport(body);
  if (tab === 'users') return renderUsers(body);
  if (tab === 'passwords') return renderPasswords(body);
  if (tab === 'requests') return renderRequests(body);
  if (tab === 'invites') return renderInvites(body);
  if (tab === 'permissions') return renderPermissions(body);
  if (tab === 'settings') return renderSettings(body);
  if (tab === 'bin') return renderBin(body);
  if (tab === 'audit') return renderAudit(body);
  if (tab === 'backup') return renderBackup(body);
}

async function renderOverview(body) {
  const data = await get('/admin/stats');
  const s = data.stats;
  const cell = (label, value) => h('div', { class: 'album-card' }, h('div', { class: 'name' }, String(value)), h('div', { class: 'muted', style: 'font-size:.82rem' }, label));
  body.appendChild(h('section', { class: 'card' },
    h('h2', {}, 'At a glance'),
    h('div', { class: 'grid wide' },
      cell('Accounts', s.users), cell('Videos', s.videos), cell('Albums', s.albums),
      cell('Pending reports', s.pending_reports), cell('Open deletion tasks', s.open_deletion_tasks),
      cell('Password requests', s.pending_password_requests), cell('Active shares', s.active_shares),
      cell('Stuck uploads', s.pending_recovery), cell('Guest uploads to approve', s.pending_guest_uploads),
      cell('Published notices', s.published_notices))));
}

/** The owner's report: totals now, plus what arrived in the last week/month. */
async function renderReport(body) {
  const data = await get('/admin/stats');
  const s = data.stats;
  const cell = (label, value) => h('div', { class: 'album-card' },
    h('div', { class: 'name' }, String(value)),
    h('div', { class: 'muted', style: 'font-size:.82rem' }, label));
  const block = (title, p) => h('section', { class: 'card' },
    h('h2', {}, title),
    h('div', { class: 'grid wide' },
      cell('New accounts', p.new_accounts),
      cell('Uploads (files)', p.uploads),
      cell('New folders', p.new_albums),
      cell('Reports filed', p.reports),
      cell('Members seen', p.active_viewers)));

  body.appendChild(h('section', { class: 'card' },
    h('h2', {}, 'Site report'),
    h('p', { class: 'muted' },
      `Right now: ${s.users} account(s) \u00B7 ${s.videos} file(s) \u00B7 ${s.albums} folder(s) \u00B7 ${s.active_shares} active share(s). Generated ${fmtDate(s.report_generated_at)}.`),
    h('p', { class: 'muted' }, 'Counts come straight from the database - nothing here is estimated.')));
  body.appendChild(block('Last 7 days', s.last_7_days));
  body.appendChild(block('Last 30 days', s.last_30_days));
}

// ---------------------------------------------------------------------------
// MOVE & RENAME REQUESTS - what "no authority => ask" produces. Every signed-in
// account sees the requests waiting on its own files plus the state of the
// requests it sent; staff see everything they may decide.
// ---------------------------------------------------------------------------
async function renderMoveRename(body) {
  const box = h('div');
  const mineBox = h('div');
  body.appendChild(h('section', { class: 'card' },
    h('h2', {}, 'Waiting on you'),
    h('p', { class: 'muted' }, 'Files people may not move or rename themselves. Approve applies the change; reject leaves things as they are.'),
    box));
  body.appendChild(h('section', { class: 'card' }, h('h2', {}, 'Requests you sent'), mineBox));

  async function decide(kind, id, decision) {
    try {
      await post(kind === 'move' ? `/move-requests/${id}/decide` : `/rename-requests/${id}/decide`, { decision });
      toast(decision === 'approve' ? 'Approved and applied.' : 'Rejected.', 'success');
      await load();
    } catch (e) {
      toast(e.message, 'error');
    }
  }

  async function load() {
    clear(box).appendChild(state('Loading...', { spinner: true }));
    clear(mineBox).appendChild(state('Loading...', { spinner: true }));
    let moves;
    let renames;
    try {
      [moves, renames] = await Promise.all([get('/move-requests'), get('/rename-requests')]);
    } catch (e) {
      clear(box).appendChild(state(e.message, { big: '!' }));
      clear(mineBox);
      return;
    }

    clear(box);
    const pendingRows = [
      ...(moves.pending || []).map((r) => ({ kind: 'move', r })),
      ...(renames.pending || []).map((r) => ({ kind: 'rename', r })),
    ];
    if (!pendingRows.length) {
      box.appendChild(state('Nothing is waiting on you.', { big: '\u2705' }));
    } else {
      for (const { kind, r } of pendingRows) {
        box.appendChild(h('div', { class: 'upload-item' },
          h('div', { class: 'row between' },
            h('div', { class: 'grow' },
              h('strong', {}, kind === 'move'
                ? `Move "${r.video_title || r.original_filename}" to ${r.to_album_name}`
                : `Rename "${r.current_title}" to "${r.new_title}"`),
              h('div', { class: 'muted', style: 'font-size:.82rem' },
                `requested by ${r.requester_username || 'someone'} \u00B7 ${fmtAgo(r.created_at)}` +
                (r.note ? ` \u00B7 ${r.note}` : ''))),
            h('span', { class: 'pill warn' }, 'pending')),
          h('div', { class: 'row', style: 'margin-top:8px' },
            h('button', { class: 'btn sm', type: 'button', onclick: () => decide(kind, r.id, 'approve') }, 'Approve'),
            h('button', { class: 'btn ghost sm', type: 'button', onclick: () => decide(kind, r.id, 'reject') }, 'Reject'))));
      }
    }

    clear(mineBox);
    const mineRows = [
      ...(moves.mine || []).map((r) => ({ kind: 'move', r })),
      ...(renames.mine || []).map((r) => ({ kind: 'rename', r })),
    ];
    if (!mineRows.length) {
      mineBox.appendChild(state('You have not sent any requests.', { big: '\uD83D\uDCE4' }));
    } else {
      for (const { kind, r } of mineRows) {
        mineBox.appendChild(h('div', { class: 'upload-item' },
          h('div', { class: 'row between' },
            h('div', { class: 'grow' },
              h('strong', {}, kind === 'move'
                ? `Move "${r.video_title || r.original_filename}" to ${r.to_album_name}`
                : `Rename to "${r.new_title}"`),
              h('div', { class: 'muted', style: 'font-size:.82rem' }, `sent ${fmtAgo(r.created_at)}`)),
            h('span', { class: `pill ${r.status === 'pending' ? 'warn' : r.status === 'approved' ? 'ok' : 'danger'}` }, r.status))));
      }
    }
  }

  await load();
}

async function renderUsers(body) {
  const me = currentUser();
  const userRoleLevel = me ? Number(me.role_level) || 0 : 0;
  const isSuper = userRoleLevel >= 4;
  const isMaster = userRoleLevel >= 3;
  // Determine role choices based on user role:
  // - Super Master (4) can promote/demote to any level below their own
  // - Master (3) can only promote/demote to levels below 3 (Newbie/Member)
  // - Lower roles cannot change roles
  let roleChoices = [];
  let canChangeRole = false;
  let canRevokePowers = false;
  if (isSuper) {
    // Super Master can promote/demote to levels 1,2,3 (below their level 4)
    roleChoices = [[1, 'Newbie'], [2, 'Member'], [3, 'Master']];
    canChangeRole = true;
    canRevokePowers = true;
  } else if (isMaster) {
    // Master can only promote/demote to levels below 3 (Newbie/Member)
    roleChoices = [[1, 'Newbie'], [2, 'Member']];
    canChangeRole = true;
  }
  // Everyone can see the users page, but controls are restricted
  let userPage = 1;
  const input = h('input', { type: 'search', placeholder: 'Search username...', value: query });
  const box = h('div');
  const searchForm = h('form', { onsubmit: (e) => { e.preventDefault(); query = input.value.trim(); userPage = 1; load(); } },
    h('div', { class: 'row' }, input, h('button', { class: 'btn', type: 'submit' }, 'Search')));
  const note = canChangeRole
    ? null
    : h('p', { class: 'muted', style: 'font-size:.85rem' },
        userRoleLevel ? 'Read-only view.' : 'Sign in to manage accounts.');
  const card = h('section', { class: 'card' }, searchForm, note, box);
  body.appendChild(card);

  async function load() {
    // A guest gets an empty list from the API, which rendered "No accounts
    // found." right under "Sign in to manage accounts." - say one thing, and
    // do not spend a request on a list the server never fills for a guest.
    if (!userRoleLevel) {
      clear(box).appendChild(state('Sign in to see the user directory.', { big: '\uD83D\uDD12' }));
      return;
    }
    clear(box).appendChild(state('Loading...', { spinner: true }));
    let data;
    try { data = await get(`/admin/users?q=${encodeURIComponent(query)}&page=${userPage}`); }
    catch (e) { clear(box).appendChild(state(e.message, { big: '!' })); return; }
    clear(box);
    if (!data.users.length) { box.appendChild(state('No accounts found.', { big: '\uD83D\uDC64' })); return; }
    const wrap = h('div', { class: 'table-wrap' });
    const tbl = h('table', {},
      h('thead', {}, h('tr', {}, h('th', {}, 'User'), h('th', {}, 'Role'), h('th', {}, 'Status'), h('th', {}, 'Last seen'), h('th', {}, 'Actions'))));
    const tbody = h('tbody');
    for (const u of data.users) {
      const targetRoleLevel = Number(u.role_level);
      // Nobody acts on the Super Master account; Masters only act below their
      // own level. The server re-checks every one of these rules.
      const canTarget = targetRoleLevel < 4 && (isSuper || (isMaster && targetRoleLevel < 3));
      const privileged = canChangeRole && canTarget;
      const seen = u.last_seen_at
        ? (Date.now() - Date.parse(u.last_seen_at) < 5 * 60000 ? 'online now' : fmtAgo(u.last_seen_at))
        : 'never';
      // Selectors and buttons are only built when this viewer may act on this
      // row - read-only viewers get no controls dangling outside the DOM.
      const actions = [];
      let roleSel = null;
      let statusSel = null;
      if (privileged) {
        roleSel = h('select', {},
          ...roleChoices.map(([v, l]) => h('option', { value: String(v) }, l)));
        roleSel.value = String(u.role_level);
        statusSel = h('select', {},
          ...[['active', 'Active'], ['suspended', 'Suspended'], ['banned', 'Banned'], ['temp_ban', 'Temp ban (hours)']].map(([v, l]) => h('option', { value: v }, l)));
        statusSel.value = u.status;
      }
      if (privileged) {
        actions.push(
          roleSel,
          h('button', { class: 'btn secondary sm', type: 'button', onclick: async () => {
            try { const res = await post(`/admin/users/${u.id}/role`, { role_level: Number(roleSel.value) }); toast(`Role updated. ${res.revoked_sessions} session(s) signed out.`, 'success'); load(); }
            catch (e) { toast(e.message, 'error'); }
          } }, 'Set role'),
          statusSel,
          h('button', { class: 'btn secondary sm', type: 'button', onclick: async () => {
            try {
              if (statusSel.value === 'temp_ban') {
                const hours = await promptModal(`Temporarily ban ${u.username}`, { label: 'Hours (1-720)', value: '24', confirmLabel: 'Temp ban' });
                if (hours === null) return;
                await post(`/admin/users/${u.id}/status`, { action: 'temp_ban', hours: Number(hours) || 24 });
                toast('Temporary ban applied.', 'success');
              } else {
                await post(`/admin/users/${u.id}/status`, { action: statusSel.value === 'active' ? 'unban' : statusSel.value === 'suspended' ? 'suspend' : 'ban' });
                toast('Status updated.', 'success');
              }
              load();
            } catch (e) { toast(e.message, 'error'); }
          } }, 'Apply status'),
          h('button', { class: 'btn ghost sm', type: 'button', onclick: async () => {
            try { const res = await post(`/admin/users/${u.id}/revoke-sessions`, {}); toast(`${res.revoked_sessions} session(s) revoked.`, 'success'); }
            catch (e) { toast(e.message, 'error'); }
          } }, 'Sign out everywhere')
        );
        if (isSuper) {
          actions.push(h('button', { class: 'btn secondary sm', type: 'button', onclick: () => powersDialog(u) }, 'Powers'));
          if (Number(u.role_level) < 4) {
            actions.push(h('button', { class: 'btn ghost sm', type: 'button', onclick: async () => {
              const next = !u.directory_hidden;
              try {
                await post(`/admin/users/${u.id}/directory-hide`, { hidden: next });
                toast(next ? `${u.username} hidden from the directory.` : `${u.username} is visible again.`, 'success');
                load();
              } catch (e) { toast(e.message, 'error'); }
            } }, u.directory_hidden ? 'Show in directory' : 'Hide from directory'));
          }
          actions.push(h('button', { class: 'btn danger sm', type: 'button', onclick: () => confirmDeleteAccount(u, load) }, 'Delete account'));
          // ("Revoke powers" used to sit here but posted to /revoke-powers,
          // which never existed server-side - the Powers dialog above already
          // grants/revokes every flag individually.)
        }
      }
      tbody.appendChild(h('tr', {},
        h('td', {},
          h('strong', {}, u.username),
          h('div', { class: 'muted', style: 'font-size:.78rem' }, `joined ${fmtDate(u.created_at)}`),
          u.default_album_id
            ? h('div', { style: 'font-size:.78rem;margin-top:2px' },
                h('a', { href: `/album.html?id=${u.default_album_link}` }, 'Their default folder \u2192'))
            : null),
        h('td', {}, u.role_name, u.is_hidden ? h('span', { class: 'pill' }, 'hidden') : null),
        h('td', {}, u.status
            ? h('span', { class: `pill ${u.status === 'active' ? 'ok' : 'danger'}` }, u.status)
            : h('span', { class: 'muted' }, '-'),
          u.ban_until ? h('div', { class: 'muted', style: 'font-size:.76rem' }, `until ${fmtDate(u.ban_until)}`) : null),
        h('td', {}, seen === 'online now'
          ? h('span', { class: 'pill ok' }, 'online now')
          : h('span', { class: 'muted', style: 'font-size:.85rem' }, seen)),
        h('td', {},
          actions.length
            ? h('div', { class: 'row', style: 'gap:6px' }, ...actions)
            : h('span', { class: 'muted' }, '-'))));
    }
    tbl.appendChild(tbody);
    wrap.appendChild(tbl);
    box.appendChild(wrap);
    box.appendChild(pager({ page: data.page, total: data.total, pageSize: data.page_size, onPage: (p) => { userPage = p; load(); } }));
  }
  await load();
}

/** Per-flag powers: granted one at a time, re-read from the database right
 *  before every action - so revoking one here takes effect on the next click. */
function powersDialog(u) {
  const flags = [
    ['can_permanently_delete_videos', 'Permanently delete videos'],
    ['can_manage_notices', 'Manage notices'],
    ['can_handle_password_requests', 'Handle password requests'],
  ];
  const rows = flags.map(([key, label]) => {
    const cb = h('input', { type: 'checkbox' });
    cb.checked = Boolean(u.flags && u.flags[key]);
    cb.addEventListener('change', async () => {
      try {
        await patch(`/admin/users/${u.id}/flags`, { [key]: cb.checked });
        toast(`${label}: ${cb.checked ? 'granted' : 'revoked'}.`, 'success');
      } catch (e) {
        cb.checked = !cb.checked;
        toast(e.message, 'error');
      }
    });
    return h('label', { class: 'row', style: 'gap:8px;margin:10px 0;align-items:center' }, cb, label);
  });
  modal({
    title: `Powers of ${u.username}`,
    body: h('div', {}, ...rows),
    actions: [{ label: 'Done', class: 'primary' }],
  });
}

/** Delete an account: the typed username is the confirmation, and every file
 *  stays online (the videos are only unhooked from the person). */
function confirmDeleteAccount(u, after) {
  const input = h('input', { placeholder: u.username, autocomplete: 'off' });
  const err = h('div');
  const m = modal({
    title: `Delete ${u.username}`,
    body: h('div', {},
      alertBox('Nothing at the video provider is touched: every file this account uploaded keeps working and stays in its folder. Only the account, its sessions and its ownership link are removed.', 'warn'),
      h('p', {}, `Type "${u.username}" to confirm.`),
      h('label', {}, 'Username'), input, err),
    actions: [{
      label: 'Delete account',
      class: 'danger',
      closeOnClick: false,
      onClick: async () => {
        clear(err);
        try {
          const res = await del(`/admin/users/${u.id}`, { confirm: input.value });
          m.close();
          toast(`Account deleted. ${res.rehomed_videos} file(s) kept, ${res.opened_albums} folder(s) opened.`, 'success');
          if (after) after();
        } catch (e) { err.appendChild(alertBox(e.message, 'error')); }
      },
    }],
  });
}

async function renderPasswords(body) {
  body.appendChild(h('section', { class: 'card' },
    h('h2', {}, 'User Password Management'),
    alertBox('Only the Super Master can open this area. Viewing a password requires your session and a CSRF token, is rate limited, and is written to the audit log without the password itself.', 'warn'),
    h('p', { class: 'muted' }, 'Passwords are shown in plain text here because that is the requested owner feature. If this database and the vault key both leak, every stored password can be read.')));

  let page = 1;
  let pages = 1;
  let shown = new Map(); // user id -> password (or null when none is stored)

  const input = h('input', { type: 'search', placeholder: 'Search username (optional)' });
  const status = h('span', { class: 'muted', style: 'font-size:.85rem' });
  const box = h('div');
  const pager = h('div', { class: 'row mt' });
  const showAllBtn = h('button', { class: 'btn secondary', type: 'button', onclick: () => showAll() }, 'Show all passwords on this page');

  body.appendChild(h('section', { class: 'card' },
    h('form', { onsubmit: (e) => { e.preventDefault(); query = input.value.trim(); page = 1; load(); } },
      h('div', { class: 'row' }, input, h('button', { class: 'btn', type: 'submit' }, 'Search'), status)),
    h('div', { class: 'row mt' }, showAllBtn,
      h('span', { class: 'muted', style: 'font-size:.82rem' }, 'Loads the password of every account listed below in one step - no need to search for each name.')),
    box,
    pager));

  async function load() {
    clear(box).appendChild(state('Loading...', { spinner: true }));
    clear(pager);
    let data;
    try { data = await get(`/admin/users?q=${encodeURIComponent(query)}&page=${page}`); }
    catch (e) { clear(box).appendChild(state(e.message, { big: '!' })); return; }
    clear(box);
    const users = data.users.filter((u) => u.role_level < 4);
    page = data.page || page;
    pages = Math.max(1, Math.ceil((data.total || 0) / (data.page_size || 25)));
    status.textContent = `${data.total || 0} account${(data.total || 0) === 1 ? '' : 's'}${query ? ` matching "${query}"` : ''} · page ${page} of ${pages}`;
    if (!users.length) { box.appendChild(state(query ? 'No ordinary accounts match that search.' : 'No ordinary accounts yet.', { big: '\uD83D\uDC64' })); return; }
    for (const u of users) {
      const row = h('div', { class: 'upload-item' },
        h('div', { class: 'row between' },
          h('div', { class: 'grow' },
            h('strong', {}, u.username),
            h('div', { class: 'muted', style: 'font-size:.8rem' }, `${u.role_name} · ${u.status}${u.must_change_password ? ' · must change password' : ''}${u.has_vault ? '' : ' · no stored password'}`)),
          h('span', { class: 'row', style: 'gap:6px' },
            h('button', { class: 'btn secondary sm', type: 'button', disabled: !u.has_vault, onclick: () => reveal(u) }, 'View password'),
            h('button', { class: 'btn secondary sm', type: 'button', onclick: () => resetPw(u) }, 'Reset'),
            h('button', { class: 'btn secondary sm', type: 'button', onclick: () => generate(u) }, 'Generate'),
            h('button', { class: 'btn ghost sm', type: 'button', onclick: () => forceChange(u) }, 'Force change'),
            h('button', { class: 'btn ghost sm', type: 'button', onclick: () => revoke(u) }, 'Sign out everywhere'))));
      if (shown.has(u.id)) row.appendChild(passwordLine(shown.get(u.id)));
      box.appendChild(row);
    }
    if (pages > 1) {
      pager.appendChild(h('div', { class: 'row' },
        h('button', { class: 'btn secondary sm', type: 'button', disabled: page <= 1, onclick: () => { page -= 1; load(); } }, '← Previous'),
        h('button', { class: 'btn secondary sm', type: 'button', disabled: page >= pages, onclick: () => { page += 1; load(); } }, 'Next →')));
    }
  }

  function passwordLine(pw) {
    if (!pw) return h('div', { class: 'muted', style: 'font-size:.84rem;margin-top:8px' }, 'No readable password is stored for this account.');
    const inp = h('input', { readonly: true, value: pw, style: 'max-width:260px' });
    return h('div', { class: 'copyable', style: 'margin-top:8px;max-width:420px' }, inp,
      h('button', { class: 'btn secondary', type: 'button', onclick: async () => { const ok = await copyText(pw); toast(ok ? 'Copied.' : 'Copy failed', ok ? 'success' : 'error'); } }, 'Copy'));
  }

  async function showAll() {
    showAllBtn.disabled = true;
    showAllBtn.textContent = 'Loading passwords...';
    try {
      const data = await get(`/admin/users/passwords?q=${encodeURIComponent(query)}&page=${page}`);
      shown = new Map();
      let loaded = 0;
      for (const p of data.passwords) {
        shown.set(p.id, p.password);
        if (p.password) loaded += 1;
      }
      await load();
      toast(`${loaded} password${loaded === 1 ? '' : 's'} loaded for page ${page}. This view was recorded in the audit log.`, 'success');
    } catch (e) {
      toast(e.message, 'error');
    } finally {
      showAllBtn.disabled = false;
      showAllBtn.textContent = 'Show all passwords on this page';
    }
  }

  function reveal(u) {
    const boxEl = h('div', {}, state('Decrypting...', { spinner: true }));
    const m = modal({ title: `Password for ${u.username}`, body: boxEl });
    get(`/admin/users/${u.id}/password`).then(async (data) => {
      clear(boxEl);
      const inp = h('input', { readonly: true, value: data.password });
      boxEl.appendChild(h('div', {}, h('label', {}, 'Password'), h('div', { class: 'copyable' }, inp,
        h('button', { class: 'btn secondary', type: 'button', onclick: async () => { const ok = await copyText(data.password); toast(ok ? 'Copied.' : 'Copy failed', ok ? 'success' : 'error'); } }, 'Copy'))));
      boxEl.appendChild(h('p', { class: 'muted', style: 'font-size:.84rem;margin-top:10px' }, 'This view was recorded in the audit log (without the password).'));
    }).catch((e) => { clear(boxEl).appendChild(alertBox(e.message, 'error')); });
  }

  async function resetPw(u) {
    const pw = h('input', { placeholder: '8-12 chars: letters, digits, # and @' });
    const confirmPw = h('input', { type: 'password', placeholder: 'Repeat' });
    const force = h('input', { type: 'checkbox' });
    force.checked = true;
    const err = h('div');
    const m = modal({
      title: `Reset password for ${u.username}`,
      body: h('div', {}, h('label', {}, 'New password'), pw, h('label', {}, 'Repeat'), confirmPw,
        h('label', { class: 'row' }, force, 'Require a change at next login'), err),
      actions: [{ label: 'Reset', class: 'danger', closeOnClick: false, onClick: async () => {
        clear(err);
        try {
          const res = await post(`/admin/users/${u.id}/password`, { password: pw.value, confirm: confirmPw.value, force_change: force.checked });
          m.close();
          toast(`Password reset. ${res.revoked_sessions} session(s) signed out.`, 'success');
          load();
        } catch (e) { err.appendChild(alertBox(e.message, 'error')); }
      } }],
    });
  }

  async function generate(u) {
    const ok = await confirmModal(`Generate a new random password for ${u.username}? Their sessions are signed out and they must change it at next login.`, { label: 'Generate' });
    if (!ok) return;
    try {
      const res = await post(`/admin/users/${u.id}/password/generate`, {});
      const inp = h('input', { readonly: true, value: res.password });
      modal({ title: 'New password (shown once)', body: h('div', {},
        alertBox('Give this to the user out of band and delete this message. It cannot be recovered later.', 'warn'),
        h('div', { class: 'copyable' }, inp,
          h('button', { class: 'btn secondary', type: 'button', onclick: async () => { const ok2 = await copyText(res.password); toast(ok2 ? 'Copied.' : 'Copy failed', ok2 ? 'success' : 'error'); } }, 'Copy'))) });
      load();
    } catch (e) { toast(e.message, 'error'); }
  }

  async function forceChange(u) {
    try {
      const res = await post(`/admin/users/${u.id}/force-change`, { force_change: !u.must_change_password });
      toast(res.must_change_password ? 'Change required at next login.' : 'Requirement cleared.', 'success');
      load();
    } catch (e) { toast(e.message, 'error'); }
  }

  async function revoke(u) {
    try {
      const res = await post(`/admin/users/${u.id}/revoke-sessions`, {});
      toast(`${res.revoked_sessions} session(s) revoked.`, 'success');
    } catch (e) { toast(e.message, 'error'); }
  }

  await load();
}

async function renderRequests(body) {
  const box = h('div');
  body.appendChild(h('section', { class: 'card' },
    h('h2', {}, 'Password requests'),
    h('p', { class: 'muted' }, 'Requests never grant access to an account and never contain a password. Resets are handed over out of band by a person.'),
    box));
  const data = await get('/admin/password-requests?status=all');
  clear(box);
  if (!data.requests.length) { box.appendChild(state('No password requests.', { big: '\u2705' })); return; }
  for (const r of data.requests) {
    box.appendChild(h('div', { class: 'upload-item' },
      h('div', { class: 'row between' },
        h('div', { class: 'grow' },
          h('strong', {}, r.username),
          h('div', { class: 'muted', style: 'font-size:.82rem' }, `${r.kind} · ${fmtDate(r.created_at)}${r.message ? ` · "${r.message}"` : ''}`)),
        h('span', { class: `pill ${r.status === 'completed' ? 'ok' : r.status === 'rejected' ? 'danger' : 'warn'}` }, r.status)),
      r.status === 'pending' ? h('div', { class: 'row', style: 'margin-top:8px' },
        ...['approve', 'reject', 'complete'].map((action) =>
          h('button', { class: `btn sm ${action === 'reject' ? 'ghost' : 'secondary'}`, type: 'button', onclick: async () => {
            try { await post(`/admin/password-requests/${r.id}/decide`, { action }); toast('Updated.', 'success'); render(); } catch (e) { toast(e.message, 'error'); }
          } }, action[0].toUpperCase() + action.slice(1)))) : null));
  }
}

// ---------------------------------------------------------------------------
// Recycle bin (Super Master only): everything removed by anybody else.
// Restore puts the row straight back into its folder; Empty purges catalogue
// rows. Neither ever touches the file on the video provider.
// ---------------------------------------------------------------------------
async function renderBin(body) {
  let page = 1;
  const selected = new Set();
  const tools = h('div', { class: 'row', style: 'gap:8px;flex-wrap:wrap;margin-top:10px' });
  const box = h('div');

  body.appendChild(h('section', { class: 'card' },
    h('h2', {}, 'Recycle bin'),
    h('p', { class: 'muted' }, 'Files removed by other accounts. Restore puts them back; purging never touches the provider copy.'),
    tools,
    box));

  async function load() {
    selected.clear();
    clear(box).appendChild(state('Loading...', { spinner: true }));
    clear(tools);
    let data;
    try { data = await get(`/admin/recycle-bin?page=${page}`); }
    catch (e) { clear(box).appendChild(state(e.message, { big: '!' })); return; }
    clear(box);
    if (!data.entries || !data.entries.length) {
      box.appendChild(state('The recycle bin is empty.', { big: '\u{1F5D1}\uFE0F' }));
      return;
    }

    const boxes = [];
    const selectAll = h('button', { class: 'btn ghost sm', type: 'button', onclick: () => {
      const allOn = boxes.length > 0 && boxes.every((b) => b.checked);
      boxes.forEach((b) => {
        b.checked = !allOn;
        if (allOn) selected.delete(Number(b.dataset.vid));
        else selected.add(Number(b.dataset.vid));
      });
      selectAll.textContent = allOn ? 'Select all' : 'Clear selection';
      sync();
    } }, 'Select all');
    const restoreBtn = h('button', { class: 'btn secondary sm', type: 'button', onclick: async () => {
      if (!selected.size) return toast('Select some files first.', 'error');
      try {
        const res = await post('/admin/recycle-bin/restore', { video_ids: [...selected] });
        toast(`Restored ${res.restored} file(s).`, 'success');
        page = 1;
        await load();
      } catch (e) { toast(e.message, 'error'); }
    } }, 'Restore selected');
    // Restore into a DIFFERENT folder than the original one (owner, 2026-10-30).
    const restoreToBtn = h('button', { class: 'btn ghost sm', type: 'button', onclick: async () => {
      if (!selected.size) return toast('Select some files first.', 'error');
      let albums = [];
      try {
        const res = await get('/albums?scope=move&size=100');
        albums = res.albums || [];
      } catch (e) { return toast(e.message, 'error'); }
      if (!albums.length) return toast('No folders available to restore into.', 'error');
      const sel = h('select', { style: 'width:100%' },
        h('option', { value: '' }, 'Unorganised (no folder)'),
        ...albums.map((a) => h('option', { value: String(a.id) }, a.name)));
      const picked = await new Promise((resolve) => {
        let done = false;
        const finish = (value) => {
          if (done) return;
          done = true;
          document.removeEventListener('keydown', onKey);
          resolve(value);
        };
        const onKey = (e) => { if (e.key === 'Escape') finish(null); };
        const m = modal({
          title: 'Restore into another folder',
          body: h('div', {},
            h('p', { class: 'muted', style: 'margin-top:0' },
              `${selected.size} selected file(s). Restored files are owned by the Super Master.`),
            h('label', {}, 'Destination folder'), sel),
          actions: [
            { label: 'Restore here', class: 'primary', onClick: () => finish(sel.value) },
          ],
        });
        m.root.parentElement.addEventListener('click', (e) => {
          if (e.target === m.root.parentElement) finish(null);
        });
        document.addEventListener('keydown', onKey);
      });
      if (picked === null) return;
      try {
        const payload = { video_ids: [...selected] };
        if (picked) payload.album_id = Number(picked);
        const res = await post('/admin/recycle-bin/restore', payload);
        toast(`Restored ${res.restored} file(s).`, 'success');
        page = 1;
        await load();
      } catch (e) { toast(e.message, 'error'); }
    } }, 'Restore to folder\u2026');
    const emptyBtn = h('button', { class: 'btn danger sm', type: 'button', onclick: async () => {
      const typed = await promptModal('Empty the recycle bin', {
        label: 'Type EMPTY to purge everything in here',
        confirmLabel: 'Purge',
      });
      if (typed === null) return;
      try {
        const res = await post('/admin/recycle-bin/empty', { confirm: typed });
        toast(`Purged ${res.purged} file(s). The provider files stay online.`, 'success');
        page = 1;
        await load();
      } catch (e) { toast(e.message, 'error'); }
    } }, 'Empty bin');

    function sync() {
      restoreBtn.disabled = !selected.size;
      restoreToBtn.disabled = !selected.size;
      selectAll.textContent = boxes.length && boxes.every((b) => b.checked) ? 'Clear selection' : 'Select all';
    }

    tools.appendChild(selectAll);
    tools.appendChild(restoreBtn);
    tools.appendChild(restoreToBtn);
    tools.appendChild(emptyBtn);
    tools.appendChild(h('span', { class: 'muted' }, `${data.total} file(s) in the bin`));

    for (const e of data.entries) {
      const cb = h('input', {
        type: 'checkbox',
        'aria-label': `Select ${e.title}`,
        dataset: { vid: String(e.id) },
        onchange: () => (cb.checked ? selected.add(e.id) : selected.delete(e.id)),
      });
      boxes.push(cb);
      box.appendChild(h('div', { class: 'upload-item' },
        h('div', { class: 'row', style: 'gap:10px;align-items:flex-start' },
          cb,
          h('div', { class: 'grow' },
            h('strong', {}, e.title),
            h('div', { class: 'muted', style: 'font-size:.8rem' },
              `${fmtBytes(e.file_size)} \u00B7 from "${e.album_name}"` +
                `${e.removed_at ? ` \u00B7 removed ${fmtDate(e.removed_at)}` : ''}` +
                `${e.removed_by_username ? ` \u00B7 by ${e.removed_by_username}` : ''}`)))));
    }
    sync();
    box.appendChild(pager({ page: data.page, total: data.total, pageSize: data.page_size, onPage: (p) => { page = p; load(); } }));
  }

  await load();
}

async function renderInvites(body) {
  const box = h('div');
  body.appendChild(h('section', { class: 'card' },
    h('div', { class: 'row between' }, h('h2', {}, 'Invitation codes'), h('button', { class: 'btn sm', type: 'button', onclick: () => create() }, '+ New code')),
    h('p', { class: 'muted' }, 'Codes are random, stored hashed, and shown only once. Masters cannot create codes.'),
    box));

  async function load() {
    clear(box).appendChild(state('Loading...', { spinner: true }));
    let data;
    try { data = await get('/admin/invitations'); }
    catch (e) { clear(box).appendChild(state(e.message, { big: '!' })); return; }
    clear(box);
    if (!data.invitations.length) { box.appendChild(state('No invitation codes yet.', { big: '\uD83D\uDCDD' })); return; }
    const wrap = h('div', { class: 'table-wrap' });
    const tbl = h('table', {}, h('thead', {}, h('tr', {}, h('th', {}, 'Code'), h('th', {}, 'Role'), h('th', {}, 'Uses'), h('th', {}, 'Expires'), h('th', {}, 'State'), h('th', {}, ''))));
    const tbody = h('tbody');
    for (const i of data.invitations) {
      const expired = i.expires_at && i.expires_at < new Date().toISOString();
      const exhausted = i.max_uses != null && i.uses >= i.max_uses;
      const state_ = i.revoked_at ? 'revoked' : expired ? 'expired' : exhausted ? 'used up' : 'active';
      tbody.appendChild(h('tr', {},
        h('td', { class: 'mono' }, `${i.code_hint}...`),
        h('td', {}, ['', 'Newbie', 'Member', 'Master'][i.role_level] || String(i.role_level)),
        h('td', {}, `${i.uses}${i.max_uses != null ? ` / ${i.max_uses}` : ''}`),
        h('td', {}, i.expires_at ? fmtDate(i.expires_at) : 'never'),
        h('td', {}, h('span', { class: `pill ${state_ === 'active' ? 'ok' : 'danger'}` }, state_)),
        h('td', {}, state_ === 'active' ? h('button', { class: 'btn danger sm', type: 'button', onclick: async () => {
          try { await del(`/admin/invitations/${i.id}`); toast('Revoked.', 'success'); load(); } catch (e) { toast(e.message, 'error'); }
        } }, 'Revoke') : '-')));
    }
    tbl.appendChild(tbody);
    wrap.appendChild(tbl);
    box.appendChild(wrap);
  }

  async function create() {
    const role = h('select', {}, h('option', { value: '1' }, 'Newbie'), h('option', { value: '2' }, 'Member'), h('option', { value: '3' }, 'Master'));
    const uses = h('input', { type: 'number', min: '1', max: '1000', value: '1' });
    const days = h('input', { type: 'number', min: '0', max: '365', value: '7' });
    const err = h('div');
    const m = modal({
      title: 'Create invitation code',
      body: h('div', {}, h('label', {}, 'Role for the new account'), role,
        h('label', {}, 'Maximum uses (blank = unlimited)'), uses,
        h('label', {}, 'Expires after days (0 = never)'), days, err),
      actions: [{ label: 'Create', class: 'primary', closeOnClick: false, onClick: async () => {
        clear(err);
        try {
          const res = await post('/admin/invitations', {
            role_level: Number(role.value),
            max_uses: uses.value === '' ? null : Number(uses.value),
            expires_in_days: Number(days.value) || null,
          });
          m.close();
          const inp = h('input', { readonly: true, value: res.code });
          modal({ title: 'Invitation code (shown once)', body: h('div', {},
            alertBox('Copy it now - only a hash is stored, so it cannot be shown again.', 'warn'),
            h('div', { class: 'copyable' }, inp,
              h('button', { class: 'btn secondary', type: 'button', onclick: async () => { const ok = await copyText(res.code); toast(ok ? 'Copied.' : 'Copy failed', ok ? 'success' : 'error'); } }, 'Copy'))) });
          load();
        } catch (e) { err.appendChild(alertBox(e.message, 'error')); }
      } }],
    });
  }

  await load();
}

async function renderPermissions(body) {
  // Every Master, on every page - one page of 25 could silently miss one.
  const all = [];
  let total = 0;
  for (let p = 1; p <= 20; p += 1) {
    const chunk = await get(`/admin/users?q=&page=${p}`);
    all.push(...(chunk.users || []));
    total = Number(chunk.total) || all.length;
    if (all.length >= total) break;
  }
  const masters = all.filter((u) => u.role_level === 3);
  body.appendChild(h('section', { class: 'card' },
    h('h2', {}, 'Master permissions'),
    h('p', { class: 'muted' }, 'All three flags default to false, can be changed at any time without rebuilding, and are re-read from the database immediately before every action. Granting one Master never grants another.')));
  if (!masters.length) {
    body.appendChild(state('There are no Master accounts yet.', { big: '\uD83D\uDC51' }));
    return;
  }
  const box = h('div');
  body.appendChild(box);
  for (const m of masters) {
    const flags = [
      ['can_permanently_delete_videos', 'Can permanently delete videos'],
      ['can_manage_notices', 'Can manage notices'],
      ['can_handle_password_requests', 'Can handle password requests'],
    ];
    const row = h('div', { class: 'upload-item' }, h('strong', {}, m.username));
    for (const [key, label] of flags) {
      const cb = h('input', { type: 'checkbox' });
      cb.checked = Boolean(m.flags[key]);
      cb.addEventListener('change', async () => {
        try {
          await patch(`/admin/users/${m.id}/flags`, { [key]: cb.checked });
          toast(`${label}: ${cb.checked ? 'granted' : 'revoked'}.`, 'success');
        } catch (e) {
          cb.checked = !cb.checked;
          toast(e.message, 'error');
        }
      });
      row.appendChild(h('label', { class: 'row', style: 'margin:8px 0' }, cb, label));
    }
    box.appendChild(row);
  }
}

async function renderSettings(body) {
  const data = await get('/admin/settings');
  const s = data.settings;

  // Owner identity and master switches (all stored in the database, no deploy).
  const siteNameInp = h('input', { value: s.site_name || '', maxlength: 40, placeholder: 'Album Library' });
  const announceInp = h('input', { value: s.site_announcement || '', maxlength: 300, placeholder: 'One line at the top of every page (empty = hidden)' });
  const maintOn = h('input', { type: 'checkbox' }); maintOn.checked = s.maintenance_mode === '1';
  const maintMsg = h('input', { value: s.maintenance_message || '', maxlength: 300, placeholder: 'Shown on the pause screen' });
  const uploadsOn = h('input', { type: 'checkbox' }); uploadsOn.checked = s.uploads_enabled !== '0';
  // Which upload servers new files are copied to (owner, 2026-11-27): switching
  // one off immediately reduces the uploader's internet use.
  const savedServers = String(s.upload_servers || '').split(',').map((v) => v.trim()).filter(Boolean);
  const serverBoxes = allServers().map((srv2) => {
    const cb = h('input', { type: 'checkbox' });
    cb.checked = savedServers.length ? savedServers.includes(srv2.id) : true;
    return { id: srv2.id, name: srv2.name, cb };
  });

  const modeSel = h('select', {}, h('option', { value: 'invite' }, 'Invite only'), h('option', { value: 'public' }, 'Public registration'));
  modeSel.value = s.registration_mode === 'public' ? 'public' : 'invite';
  const guestOn = h('input', { type: 'checkbox' }); guestOn.checked = s.guest_uploads_enabled === '1';
  const guestView = h('input', { type: 'checkbox' }); guestView.checked = s.guest_viewing_enabled !== '0';
  const guestApprove = h('input', { type: 'checkbox' }); guestApprove.checked = s.guest_uploads_require_approval === '1';
  // 0 = unlimited (owner, 2026-10-31: "why limit ... to 500 ... option for
  // infinite") - these two are the FALLBACK defaults for the per-rank card.
  const guestDaily = h('input', { type: 'number', min: '0', max: '1000000',
    value: s.guest_daily_uploads != null && s.guest_daily_uploads !== '' ? String(s.guest_daily_uploads) : '10' });
  const userDaily = h('input', { type: 'number', min: '0', max: '1000000',
    value: s.user_daily_uploads != null && s.user_daily_uploads !== '' ? String(s.user_daily_uploads) : '50' });
  const queueSize = h('input', { type: 'number', min: '1', max: '8', value: s.upload_concurrency || '2' });
  const maxBytes = h('input', { type: 'number', min: '1048576', value: s.max_file_bytes || '2147483648' });
  const exts = h('input', { value: s.allowed_extensions || '' });
  // Share-link expiry (owner, 2026-10-30): window in days + the
  // reset-on-every-open switch.
  const expiryDays = h('input', { type: 'number', min: '1', max: '365', value: s.share_expiry_days || '60' });
  const expiryReset = h('input', { type: 'checkbox' });
  expiryReset.checked = s.share_expiry_reset !== '0';
  // Per-rank upload budget (owner, 2026-10-30 hourly / 2026-10-31 daily):
  // "per hour different for each rank with option for infinite" - 0 =
  // unlimited, blank = site default (200/hour accounts, 60/hour guests;
  // the per-day defaults come from the two boxes in the card above).
  const RATE_RANKS = [
    ['upload_rate_super', 'upload_daily_super', 'Super Master'],
    ['upload_rate_master', 'upload_daily_master', 'Master'],
    ['upload_rate_member', 'upload_daily_member', 'Member'],
    ['upload_rate_newbie', 'upload_daily_newbie', 'Newbie'],
    ['upload_rate_guest', 'upload_daily_guest', 'Guest'],
  ];
  const rateInputs = RATE_RANKS.map(([hourKey, dayKey, label]) => ({
    hourKey,
    dayKey,
    label,
    hourInp: h('input', {
      type: 'number', min: '0', max: '1000000', placeholder: 'default',
      value: s[hourKey] == null || s[hourKey] === '' ? '' : String(s[hourKey]),
    }),
    dayInp: h('input', {
      type: 'number', min: '0', max: '1000000', placeholder: 'default',
      value: s[dayKey] == null || s[dayKey] === '' ? '' : String(s[dayKey]),
    }),
  }));

  // Who may see the Users directory, and what each rank is called.
  const RANK_FALLBACK = { 0: 'Guest', 1: 'Newbie', 2: 'Member', 3: 'Master', 4: 'Super Master' };
  let pickedRanks = String(s.directory_view_ranks || '')
    .split(',')
    .map((n) => Number(n.trim()))
    .filter((n) => Number.isInteger(n) && n >= 0 && n <= 4);
  if (!pickedRanks.length) pickedRanks = [0, 1, 2, 3, 4];
  let rankNames = {};
  try { rankNames = s.rank_names ? JSON.parse(s.rank_names) : {}; } catch { rankNames = {}; }

  const rankBoxes = [0, 1, 2, 3, 4].map((lvl) => {
    const cb = h('input', { type: 'checkbox' });
    cb.checked = pickedRanks.includes(lvl);
    return { lvl, cb, el: h('label', { class: 'row', style: 'gap:6px' }, cb, `${lvl} \u00B7 ${rankNames[lvl] || RANK_FALLBACK[lvl]}`) };
  });
  const nameInputs = [0, 1, 2, 3, 4].map((lvl) => ({
    lvl,
    inp: h('input', { value: rankNames[lvl] || '', maxlength: 24, style: 'max-width:220px' }),
  }));

  async function saveDirectory() {
    const picked = rankBoxes.filter((r) => r.cb.checked).map((r) => r.lvl);
    if (!picked.length) return toast('Pick at least one rank.', 'error');
    const names = {};
    for (const { lvl, inp } of nameInputs) {
      const v = inp.value.trim().replace(/\s+/g, ' ').slice(0, 24);
      if (v) names[lvl] = v;
    }
    try {
      await patch('/admin/settings', {
        directory_view_ranks: picked.join(','),
        rank_names: JSON.stringify(names),
      });
      toast('Directory settings saved.', 'success');
    } catch (e) { toast(e.message, 'error'); }
  }

  body.appendChild(h('section', { class: 'card' },
    h('h2', {}, 'Site identity & master switches'),
    h('p', { class: 'muted', style: 'font-size:.85rem' },
      'Changes here apply within a minute to every page and need no deploy.'),
    h('label', {}, 'Site name'), siteNameInp,
    h('label', { class: 'mt' }, 'Announcement banner (empty = hidden)'), announceInp,
    h('div', { class: 'field-row mt' },
      h('label', { class: 'row' }, maintOn, 'Maintenance mode: pause the whole site for everyone except you'),
      h('label', { class: 'row' }, uploadsOn, 'Uploads allowed site-wide')),
    h('label', { class: 'mt' }, 'Maintenance message'), maintMsg,
    h('label', { class: 'mt' }, 'Upload servers new files are copied to'),
    h('p', { class: 'muted', style: 'font-size:.8rem;margin:2px 0 0' },
      'Every ticked server receives a copy of every new upload. Untick one to stop copying to it - the copies already there keep playing.'),
    h('div', { class: 'field-row' },
      ...serverBoxes.map((x) => h('label', { class: 'row', style: 'gap:6px' }, x.cb, x.name))),
    h('div', { class: 'mt' }, h('button', { class: 'btn', type: 'button', onclick: save }, 'Save site settings'))));

  body.appendChild(h('section', { class: 'card' },
    h('h2', {}, 'Guests: what visitors may do'),
    h('p', { class: 'muted', style: 'font-size:.85rem' },
      'Both switches are ON by default: visitors can browse, watch, download and upload without an account. Turn one off to require a sign-in for that action.'),
    h('div', { class: 'field-row' },
      h('label', { class: 'row' }, guestOn, 'Guests may UPLOAD videos'),
      h('label', { class: 'row' }, guestView, 'Guests may VIEW the site (browse, watch, download)')),
    h('div', { class: 'field-row' },
      h('label', { class: 'row' }, guestApprove, 'Guest uploads need approval before they appear'),
      h('label', {}, 'Guest uploads per day (0 = unlimited)'), guestDaily),
    h('div', { class: 'field-row' },
      h('label', {}, 'Account uploads per day (0 = unlimited)'), userDaily,
      h('label', {}, 'Uploads at the same time (1-8)'), queueSize),
    h('p', { class: 'muted', style: 'font-size:.85rem' },
      'This queue size is the MAXIMUM: every uploader may choose a smaller one on the upload page, but nobody can go above it.'),
    h('label', {}, 'Maximum file size (bytes)'), maxBytes,
    h('label', {}, 'Allowed extensions (comma separated)'), exts,
    h('div', { class: 'mt' }, h('button', { class: 'btn', type: 'button', onclick: save }, 'Save settings'))));

  body.appendChild(h('section', { class: 'card' },
    h('h2', {}, 'Upload limits per rank (per hour + per day)'),
    h('p', { class: 'muted', style: 'font-size:.85rem' },
      'How many files each rank may start per hour and finish per day. 0 = unlimited (infinite). Blank = site default: hourly falls back to 200/hour for accounts and 60/hour per IP for guests, daily falls back to the two "uploads per day" boxes in the card above. A hit limit shows the wait time on the red queue row.'),
    ...rateInputs.map(({ hourInp, dayInp, label }) =>
      h('div', { class: 'field-row' },
        h('span', { style: 'flex:0 0 110px' }, label),
        h('label', {}, 'per hour'), hourInp,
        h('label', {}, 'per day'), dayInp)),
    h('div', { class: 'mt' }, h('button', { class: 'btn', type: 'button', onclick: save }, 'Save upload limits'))));

  body.appendChild(h('section', { class: 'card' },
    h('h2', {}, 'Share links (expiry)'),
    h('p', { class: 'muted', style: 'font-size:.85rem' },
      'Every share link lives this long by default (1-365 days). With the reset switched on, each time somebody successfully opens the link its expiry moves a full window into the future. Expired links show the "This link has expired" page.'),
    h('div', { class: 'field-row' },
      h('label', {}, 'Link expiry (days)'), expiryDays,
      h('label', { class: 'row' }, expiryReset, 'Reset the expiry every time the link is opened')),
    h('div', { class: 'mt' }, h('button', { class: 'btn', type: 'button', onclick: save }, 'Save link settings'))));

  body.appendChild(h('section', { class: 'card' },
    h('h2', {}, 'Folders'),
    h('p', { class: 'muted' },
      'The shared drive has been removed: every account owns its folders, and below the Super Master every new folder is public. Folders can be locked by their owner, and a file may be limited to certain ranks from the file menu on the album page.'),
    h('a', { class: 'btn secondary sm', href: '/browse.html' }, 'Browse folders')));

  body.appendChild(h('section', { class: 'card' },
    h('h2', {}, 'Rules and notices'),
    h('div', { class: 'row' },
      h('button', { class: 'btn secondary', type: 'button', onclick: () => editRules() }, `Edit rules (version ${s.rules_version})`),
      h('a', { class: 'btn secondary', href: '/notices.html' }, 'Manage notices'),
      h('span', { class: 'muted' }, 'Notices never contain credentials or audit records.'))));

  body.appendChild(h('section', { class: 'card' },
    h('h2', {}, 'User directory'),
    h('p', { class: 'muted', style: 'font-size:.85rem' }, 'Who may open the Users list, and what the five ranks are called.'),
    h('div', { class: 'field-row' }, ...rankBoxes.map((r) => r.el)),
    h('label', { class: 'mt' }, 'Rank display names'),
    ...nameInputs.map(({ lvl, inp }) =>
      h('div', { class: 'row', style: 'gap:8px;align-items:center;margin-top:6px' },
        h('span', { class: 'pill' }, String(lvl)), inp)),
    h('div', { class: 'mt' }, h('button', { class: 'btn', type: 'button', onclick: saveDirectory }, 'Save directory settings'))));

  // Owner powers for staff (Super Master only) - lend any ability to a Master.
  if (Number(currentUser() && currentUser().role_level) >= 4) {
    const powers = data.powers || {};
    const rows = (data.delegates || []).map((u) => {
      const perPower = Object.keys(powers).map((p) => {
        const cb = h('input', { type: 'checkbox' });
        cb.checked = (u.powers || []).includes(p);
        return { p, cb, el: h('label', { class: 'row', style: 'gap:6px;flex:0 0 auto' }, cb, p) };
      });
      return {
        id: u.id,
        perPower,
        el: h('div', { style: 'border:1px solid var(--line);border-radius:10px;padding:10px;margin-top:8px' },
          h('div', { class: 'row between' },
            h('strong', {}, u.username),
            h('span', { class: 'pill' }, u.status || 'active')),
          h('div', { class: 'field-row', style: 'flex-wrap:wrap;margin-top:6px' }, ...perPower.map((x) => x.el))),
      };
    });

    async function saveDelegates() {
      const payload = {};
      for (const r of rows) {
        const picked = r.perPower.filter((x) => x.cb.checked).map((x) => x.p);
        if (picked.length) payload[r.id] = picked;
      }
      try {
        await patch('/admin/settings', { delegates: payload });
        toast('Owner powers saved.', 'success');
      } catch (e) { toast(e.message, 'error'); }
    }

    body.appendChild(h('section', { class: 'card' },
      h('h2', {}, 'Owner powers for staff (when you are away)'),
      h('p', { class: 'muted', style: 'font-size:.85rem' },
        'Lend any of your powers to a Master. They work only while the box is ticked, are re-checked on the server for every action, and can never make someone the Super Master, change these delegations or touch your account. Your own account always keeps every power.'),
      ...(rows.length
        ? rows.map((r) => r.el)
        : [h('p', { class: 'muted' }, 'No Master accounts yet. Promote someone on the Users tab first.')]),
      h('div', { class: 'mt' }, h('button', { class: 'btn', type: 'button', onclick: saveDelegates }, 'Save owner powers'))));
  }

  async function save() {
    const chosenServers = serverBoxes.filter((x) => x.cb.checked).map((x) => x.id);
    if (!chosenServers.length) {
      return toast('Keep at least one upload server ticked - otherwise nobody can upload.', 'error');
    }
    try {
      await patch('/admin/settings', {
        upload_servers: chosenServers.join(','),
        site_name: siteNameInp.value,
        site_announcement: announceInp.value,
        maintenance_mode: maintOn.checked,
        maintenance_message: maintMsg.value,
        uploads_enabled: uploadsOn.checked,
        registration_mode: modeSel.value,
        guest_uploads_enabled: guestOn.checked,
        guest_viewing_enabled: guestView.checked,
        guest_uploads_require_approval: guestApprove.checked,
        guest_daily_uploads: guestDaily.value,
        user_daily_uploads: userDaily.value,
        upload_concurrency: queueSize.value,
        max_file_bytes: maxBytes.value,
        allowed_extensions: exts.value,
        share_expiry_days: expiryDays.value,
        share_expiry_reset: expiryReset.checked,
        ...Object.fromEntries(rateInputs.flatMap(({ hourKey, dayKey, hourInp, dayInp }) =>
          [[hourKey, hourInp.value], [dayKey, dayInp.value]])),
      });
      toast('Settings saved.', 'success');
    } catch (e) { toast(e.message, 'error'); }
  }

  async function editRules() {
    const current = await get('/rules');
    const ta = h('textarea', { style: 'min-height:220px' });
    ta.value = current.body;
    const err = h('div');
    const m = modal({
      title: `Edit rules (bumps version to ${current.version + 1})`,
      body: h('div', {}, h('p', { class: 'muted' }, 'Everyone is asked to acknowledge the rules again when the version increases.'), ta, err),
      actions: [{ label: 'Publish', class: 'primary', closeOnClick: false, onClick: async () => {
        clear(err);
        try {
          const res = await patch('/rules', { body: ta.value });
          m.close();
          toast(`Rules published as version ${res.version}.`, 'success');
        } catch (e) { err.appendChild(alertBox(e.message, 'error')); }
      } }],
    });
  }
}

async function renderAudit(body) {
  const filter = h('input', { type: 'search', placeholder: 'Filter by action, e.g. password or invite' });
  const box = h('div');
  let page = 1;
  body.appendChild(h('section', { class: 'card' },
    h('form', { onsubmit: (e) => { e.preventDefault(); query = filter.value.trim(); page = 1; load(); } },
      h('div', { class: 'row' }, filter, h('button', { class: 'btn', type: 'submit' }, 'Filter'))),
    h('p', { class: 'muted' }, 'Audit entries never contain passwords, vault keys, session tokens or provider deletion tokens.'),
    box));

  async function load() {
    clear(box).appendChild(state('Loading...', { spinner: true }));
    let data;
    try { data = await get(`/admin/audit?action=${encodeURIComponent(query)}&page=${page}`); }
    catch (e) { clear(box).appendChild(state(e.message, { big: '!' })); return; }
    clear(box);
    if (!data.entries.length) { box.appendChild(state('No audit entries match.', { big: '\uD83D\uDCDC' })); return; }
    const wrap = h('div', { class: 'table-wrap' });
    const tbl = h('table', {}, h('thead', {}, h('tr', {}, h('th', {}, 'When'), h('th', {}, 'Who'), h('th', {}, 'Action'), h('th', {}, 'Target'), h('th', {}, 'Result'), h('th', {}, 'Detail'))));
    const tbody = h('tbody');
    for (const a of data.entries) {
      tbody.appendChild(h('tr', {},
        h('td', {}, fmtDate(a.created_at)),
        h('td', {}, a.actor_username || 'system'),
        h('td', { class: 'mono' }, a.action),
        h('td', {}, `${a.target_type || ''} ${a.target_label || a.target_id || ''}`.trim() || '-'),
        h('td', {}, h('span', { class: `pill ${a.outcome === 'ok' ? 'ok' : 'danger'}` }, a.outcome)),
        h('td', { class: 'muted' }, a.detail || '-')));
    }
    tbl.appendChild(tbody);
    wrap.appendChild(tbl);
    box.appendChild(wrap);
    box.appendChild(pager({ page: data.page, total: data.total, pageSize: data.page_size, onPage: (p) => { page = p; load(); } }));
  }
  await load();
}

async function renderBackup(body) {
  body.appendChild(h('section', { class: 'card' },
    h('h2', {}, 'Backup and export'),
    alertBox('A database backup contains catalogue metadata and encrypted password copies, but NOT the vault key or session secrets - keep those separately. A backup cannot recreate videos that were deleted or lost at the provider: there is no media redundancy.', 'warn'),
    h('div', { class: 'row mt' },
      h('a', { class: 'btn', href: '/api/admin/backup?format=json', download: 'album-library-catalogue.json' }, 'Export catalogue (JSON)'),
      h('a', { class: 'btn secondary', href: '/api/admin/backup?format=csv', download: 'album-library-catalogue.csv' }, 'Export catalogue (CSV)'))));

  body.appendChild(h('section', { class: 'card' },
    h('h2', {}, 'Full database backup (command line)'),
    h('p', { class: 'muted' }, 'Run these from the project folder:'),
    h('div', { class: 'stack' },
      h('div', { class: 'mono' }, 'npm run backup:export'),
      h('div', { class: 'mono' }, 'npx wrangler d1 export album-library --remote --output backups/full.sql'))));
}