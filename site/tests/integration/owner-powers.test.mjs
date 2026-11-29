// tests/integration/owner-powers.test.mjs - the owner's master switches from
// Settings (site name, announcement, maintenance, global uploads) and the
// lending of owner powers to a Master for the owner's absence.
//
// All of it is enforced on the server: these tests call the API directly.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { makeApp } from '../helpers/app.mjs';

const PW = 'Aa1#@3gH';

async function as(app, username, password = PW) {
  const fork = await app.fork();
  await fork.login(username, password);
  return fork;
}

test('owner settings change the site live: name, announcement, maintenance, uploads', async () => {
  const app = await makeApp();
  const sup = await app.seedSuperMaster({ username: 'rootowner', password: 'Owner#Pass1' });
  const owner = await as(app, sup.username, sup.password);

  const save = await owner.patch('/api/admin/settings', {
    site_name: 'Vault Archive',
    site_announcement: 'Be kind to each other.',
    maintenance_mode: true,
    uploads_enabled: false,
  });
  assert.equal(save.status, 200, save.text);

  // /api/config still answers while the site is paused, and reflects the owner's values
  const cfg = await app.get('/api/config');
  assert.equal(cfg.body.site_name, 'Vault Archive');
  assert.equal(cfg.body.announcement, 'Be kind to each other.');
  assert.equal(cfg.body.maintenance_mode, true);
  assert.equal(cfg.body.uploads_enabled, false);

  // maintenance pauses anonymous browsing; the owner keeps working
  assert.equal((await app.get('/api/videos')).status, 503);
  assert.equal((await owner.get('/api/videos')).status, 200);

  // the global upload switch refuses uploads for everybody, owner included
  const blocked = await owner.post('/api/uploads/node', { server: 'anonmp4', filename: 'clip.mp4' });
  assert.equal(blocked.status, 403, blocked.text);
  assert.equal(blocked.body.error.code, 'uploads_disabled');

  // switching back restores the public site
  await owner.patch('/api/admin/settings', { maintenance_mode: false, uploads_enabled: true });
  assert.equal((await app.get('/api/videos')).status, 200);
});

test('a Master acts with lent owner powers only while they are granted', async () => {
  const app = await makeApp();
  const sup = await app.seedSuperMaster({ username: 'rootowner', password: 'Owner#Pass1' });
  const master = await app.seedUser({ username: 'master01', role: 3 });
  const owner = await as(app, sup.username, sup.password);
  const staff = await as(app, 'master01');

  // nothing is lent yet
  assert.equal((await staff.get('/api/admin/settings')).status, 403);

  const grant = await owner.patch('/api/admin/settings', {
    delegates: { [master.id]: ['settings', 'invites'] },
  });
  assert.equal(grant.status, 200, grant.text);

  // the delegate sees the powers in its own config and can open those screens
  const cfg = await staff.get('/api/config');
  assert.deepEqual([...(cfg.body.viewer.powers || [])].sort(), ['invites', 'settings']);
  assert.equal((await staff.get('/api/admin/settings')).status, 200);
  assert.equal((await staff.get('/api/admin/invitations')).status, 200);

  // powers that were NOT lent stay closed
  assert.equal((await staff.get('/api/admin/users/passwords')).status, 403);

  // a delegate can never hand out powers, not even to itself
  const escalate = await staff.patch('/api/admin/settings', {
    delegates: { [master.id]: ['settings', 'users', 'passwords'] },
  });
  assert.equal(escalate.status, 403);

  // nor touch the owner's own password
  const superId = (await app.one("SELECT id FROM users WHERE normalized_username = 'rootowner'")).id;
  assert.equal((await staff.get(`/api/admin/users/${superId}/password`)).status, 403);

  // revoking takes effect on the very next request
  await owner.patch('/api/admin/settings', { delegates: {} });
  assert.equal((await staff.get('/api/admin/settings')).status, 403);
});
