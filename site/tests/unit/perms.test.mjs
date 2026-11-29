// tests/unit/perms.test.mjs - every mutation rule in functions/_lib/perms.js.
// These are the rules the server enforces; the browser only hides buttons.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { ROLE } from '../../functions/_lib/config.js';
import {
  outranks,
  canAssignRole,
  canManageUsers,
  canChangePasswordOf,
  canViewPasswords,
  canCreateInvitation,
  canSetRegistrationMode,
  canManageMasterPermissions,
  canReviewReports,
  canManageNotices,
  canHandlePasswordRequests,
  canPermanentlyDelete,
  canOrganizeSharedLibrary,
  isLibraryLocked,
  canToggleLibraryLock,
  canOrganizeAlbum,
  canCreateAlbum,
  canDeleteAlbum,
  canUpload,
  canEditVideoOwned,
  canCreateShare,
  canRevokeShare,
  canDecideReports,
  canExportBackup,
} from '../../functions/_lib/perms.js';

const locked = { shared_library_locked: '1' };
const unlocked = { shared_library_locked: '0' };

test('nobody acts on an equal or higher level', () => {
  assert.equal(outranks(ROLE.MASTER, ROLE.MASTER), false);
  assert.equal(outranks(ROLE.MASTER, ROLE.SUPER_MASTER), false);
  assert.equal(outranks(ROLE.SUPER_MASTER, ROLE.MASTER), true);
  assert.equal(canManageUsers(ROLE.MASTER, ROLE.MASTER), false);
  assert.equal(canManageUsers(ROLE.MASTER, ROLE.SUPER_MASTER), false);
  assert.equal(canManageUsers(ROLE.MASTER, ROLE.MEMBER), true);
  assert.equal(canManageUsers(ROLE.MEMBER, ROLE.NEWBIE), false, 'Members never manage users');
});

test('no endpoint may ever assign Level 4, and nobody assigns at or above their own level', () => {
  for (const actor of [ROLE.GUEST, ROLE.NEWBIE, ROLE.MEMBER, ROLE.MASTER, ROLE.SUPER_MASTER]) {
    assert.equal(canAssignRole(actor, ROLE.SUPER_MASTER), false, `actor ${actor} must not assign 4`);
  }
  assert.equal(canAssignRole(ROLE.SUPER_MASTER, ROLE.MASTER), true);
  assert.equal(canAssignRole(ROLE.MASTER, ROLE.MASTER), false, 'Master cannot create an equal');
  assert.equal(canAssignRole(ROLE.MASTER, ROLE.MEMBER), true);
  assert.equal(canAssignRole(ROLE.MEMBER, ROLE.NEWBIE), false);
  assert.equal(canAssignRole(ROLE.SUPER_MASTER, 99), false);
});

test('password viewing and resetting is Super Master only', () => {
  assert.equal(canViewPasswords(ROLE.SUPER_MASTER), true);
  assert.equal(canViewPasswords(ROLE.MASTER), false);
  assert.equal(canViewPasswords(ROLE.MEMBER), false);

  assert.equal(canChangePasswordOf(ROLE.SUPER_MASTER, ROLE.MEMBER), true);
  assert.equal(canChangePasswordOf(ROLE.SUPER_MASTER, ROLE.MASTER), true);
  assert.equal(canChangePasswordOf(ROLE.SUPER_MASTER, ROLE.SUPER_MASTER), false);
  assert.equal(canChangePasswordOf(ROLE.MASTER, ROLE.NEWBIE), false, 'Masters never touch passwords');
});

test('invitation codes and registration mode: Super Master only', () => {
  assert.equal(canCreateInvitation(ROLE.SUPER_MASTER), true);
  assert.equal(canCreateInvitation(ROLE.MASTER), false, 'Masters cannot issue invitations');
  assert.equal(canSetRegistrationMode(ROLE.MASTER), false);
  assert.equal(canSetRegistrationMode(ROLE.SUPER_MASTER), true);
  assert.equal(canManageMasterPermissions(ROLE.MASTER), false, 'a Master cannot grant themselves flags');
  assert.equal(canManageMasterPermissions(ROLE.SUPER_MASTER), true);
  assert.equal(canExportBackup(ROLE.MASTER), false);
  assert.equal(canExportBackup(ROLE.SUPER_MASTER), true);
});

test('per-Master permission flags are independent and checked fresh', () => {
  const onlyDelete = { can_permanently_delete_videos: 1, can_manage_notices: 0, can_handle_password_requests: 0 };
  const onlyNotices = { can_permanently_delete_videos: 0, can_manage_notices: 1, can_handle_password_requests: 0 };

  assert.equal(canPermanentlyDelete(ROLE.SUPER_MASTER, {}), true);
  assert.equal(canPermanentlyDelete(ROLE.MASTER, onlyDelete), true);
  assert.equal(canPermanentlyDelete(ROLE.MASTER, onlyNotices), false, 'granting one Master grants no other');
  assert.equal(canPermanentlyDelete(ROLE.MASTER, {}), false, 'default is false');
  assert.equal(canPermanentlyDelete(ROLE.MEMBER, onlyDelete), false);

  assert.equal(canManageNotices(ROLE.SUPER_MASTER, {}), true);
  assert.equal(canManageNotices(ROLE.MASTER, onlyNotices), true);
  assert.equal(canManageNotices(ROLE.MASTER, onlyDelete), false);

  assert.equal(canHandlePasswordRequests(ROLE.SUPER_MASTER, {}), true);
  assert.equal(canHandlePasswordRequests(ROLE.MASTER, { can_handle_password_requests: 1 }), true);
  assert.equal(canHandlePasswordRequests(ROLE.MASTER, { can_permanently_delete_videos: 1 }), false);
  assert.equal(canHandlePasswordRequests(ROLE.MEMBER, { can_handle_password_requests: 1 }), false);
});

test('the shared library lock: Members only while unlocked, Masters any time, Newbies never', () => {
  assert.equal(isLibraryLocked(locked), true);
  assert.equal(isLibraryLocked(unlocked), false);
  assert.equal(isLibraryLocked(null), false);

  assert.equal(canOrganizeSharedLibrary(ROLE.MEMBER, unlocked), true);
  assert.equal(canOrganizeSharedLibrary(ROLE.MEMBER, locked), false, 'Members are blocked while locked');
  assert.equal(canOrganizeSharedLibrary(ROLE.MASTER, locked), true, 'Masters may organize while locked');
  assert.equal(canOrganizeSharedLibrary(ROLE.NEWBIE, unlocked), false, 'Newbies never organize the shared library');
  assert.equal(canToggleLibraryLock(ROLE.MEMBER), false);
  assert.equal(canToggleLibraryLock(ROLE.MASTER), true);
  assert.equal(canToggleLibraryLock(ROLE.NEWBIE), false);
});

test('personal albums: owner-only, and Newbies keep organizing their own while locked', () => {
  const own = { actorRole: ROLE.NEWBIE, ownerRole: ROLE.NEWBIE, isOwner: true, albumType: 'personal', settings: locked };
  assert.equal(canOrganizeAlbum(own), true, 'a Newbie organizes their own album while the library is locked');
  assert.equal(canOrganizeAlbum({ ...own, isOwner: false }), false);
  // Authority over an account never grants ownership of its files: even a
  // Master cannot reorganise another user's PERSONAL album (they can hide or
  // delete the content through moderation instead).
  assert.equal(canOrganizeAlbum({ ...own, isOwner: false, actorRole: ROLE.MASTER }), false);
  assert.equal(canOrganizeAlbum({ ...own, actorRole: ROLE.MASTER }), true, 'the owner may always organize their own album');
  assert.equal(
    canOrganizeAlbum({ actorRole: ROLE.MEMBER, isOwner: false, albumType: 'shared', settings: locked }),
    false
  );
  assert.equal(
    canOrganizeAlbum({ actorRole: ROLE.MEMBER, isOwner: false, albumType: 'shared', settings: unlocked }),
    true
  );
});

test('system albums survive deletion; personal albums can be deleted by their owner', () => {
  assert.equal(canDeleteAlbum({ actorRole: ROLE.NEWBIE, isOwner: true, albumType: 'guest' }), false);
  assert.equal(canDeleteAlbum({ actorRole: ROLE.NEWBIE, isOwner: false, albumType: 'personal' }), false);
  assert.equal(canDeleteAlbum({ actorRole: ROLE.NEWBIE, isOwner: true, albumType: 'personal' }), true);
  assert.equal(canCreateAlbum(ROLE.GUEST), false);
  assert.equal(canCreateAlbum(ROLE.NEWBIE), true);
});

test('guest uploads obey the guest_uploads_enabled setting', () => {
  assert.equal(canUpload({ role: ROLE.NEWBIE, settings: { guest_uploads_enabled: '0' } }), true);
  assert.equal(canUpload({ role: ROLE.GUEST, settings: { guest_uploads_enabled: '1' } }), true);
  assert.equal(canUpload({ role: ROLE.GUEST, settings: { guest_uploads_enabled: '0' } }), false);
});

test('editing a video: owners edit their own, guest content needs Master, lock does not strip personal control', () => {
  const viewer = { id: 7 };
  const mine = { owner_id: 7, source_kind: 'user' };
  const theirs = { owner_id: 8, source_kind: 'user' };
  const guestVideo = { owner_id: null, source_kind: 'guest' };

  assert.equal(canEditVideoOwned({ actorRole: ROLE.NEWBIE, video: mine, viewer, settings: locked }), true);
  assert.equal(canEditVideoOwned({ actorRole: ROLE.NEWBIE, video: theirs, viewer, settings: unlocked }), false);
  assert.equal(canEditVideoOwned({ actorRole: ROLE.NEWBIE, video: guestVideo, viewer, settings: unlocked }), false);
  assert.equal(canEditVideoOwned({ actorRole: ROLE.MASTER, video: guestVideo, viewer, settings: unlocked }), true);
  assert.equal(canEditVideoOwned({ actorRole: ROLE.MEMBER, video: guestVideo, viewer, settings: unlocked }), false);
});

test('shares and reports follow the hierarchy', () => {
  assert.equal(canCreateShare(ROLE.NEWBIE), true);
  assert.equal(canCreateShare(ROLE.GUEST), false);
  assert.equal(canRevokeShare({ actorRole: ROLE.NEWBIE, ownerId: 3, viewerId: 3 }), true);
  assert.equal(canRevokeShare({ actorRole: ROLE.NEWBIE, ownerId: 3, viewerId: 4 }), false);
  assert.equal(canRevokeShare({ actorRole: ROLE.MASTER, ownerId: 3, viewerId: 4 }), true);
  assert.equal(canDecideReports(ROLE.MEMBER), false);
  assert.equal(canDecideReports(ROLE.MASTER), true);
  assert.equal(canReviewReports(ROLE.NEWBIE), false);
});
