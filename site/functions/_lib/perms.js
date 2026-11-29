// perms.js - EVERY mutation rule in one place, as pure functions.
// The server is the only authority: the browser hides buttons, this file decides.
// Three separate concepts are kept apart on purpose:
//   (1) user management, (2) content moderation, (3) permanent deletion.
// Authority over an account never grants ownership of its files.

import { ROLE } from './config.js';

/** A acts on B only when A outranks B strictly. Nobody acts on an equal or higher level. */
export function outranks(actorRole, targetRole) {
  return Number(actorRole) > Number(targetRole);
}

/** Role assignment: never 4, never at or above your own level. */
export function canAssignRole(actorRole, requestedRole) {
  const r = Number(requestedRole);
  if (r === ROLE.SUPER_MASTER) return false; // no endpoint may ever create/assign Level 4
  if (!Number.isInteger(r) || r < 1 || r > 3) return false;
  return Number(actorRole) >= ROLE.MASTER && r < Number(actorRole);
}

// --- (1) user management ---------------------------------------------------
export function canManageUsers(actorRole, targetRole) {
  return Number(actorRole) >= ROLE.MASTER && outranks(actorRole, targetRole);
}
export function canChangePasswordOf(actorRole, targetRole) {
  // Super Master may reset ordinary accounts (levels 1-3); Masters never may.
  return Number(actorRole) === ROLE.SUPER_MASTER && Number(targetRole) < ROLE.SUPER_MASTER;
}
export function canViewPasswords(actorRole) {
  return Number(actorRole) === ROLE.SUPER_MASTER;
}
export function canResetOwnPassword(role) {
  return Number(role) >= ROLE.NEWBIE && Number(role) < ROLE.SUPER_MASTER;
}
export function canRevokeSessions(actorRole, targetRole) {
  return Number(actorRole) === ROLE.SUPER_MASTER && Number(targetRole) < ROLE.SUPER_MASTER;
}
export function canForcePasswordChange(actorRole, targetRole) {
  return Number(actorRole) === ROLE.SUPER_MASTER && Number(targetRole) < ROLE.SUPER_MASTER;
}
export function canCreateInvitation(actorRole) {
  return Number(actorRole) === ROLE.SUPER_MASTER; // Masters cannot issue invitations
}
export function canRevokeInvitation(actorRole) {
  return Number(actorRole) === ROLE.SUPER_MASTER;
}
export function canSetRegistrationMode(actorRole) {
  return Number(actorRole) === ROLE.SUPER_MASTER;
}
export function canManageMasterPermissions(actorRole) {
  return Number(actorRole) === ROLE.SUPER_MASTER;
}
export function canViewAudit(actorRole, flag) {
  if (Number(actorRole) === ROLE.SUPER_MASTER) return true;
  if (Number(actorRole) === ROLE.MASTER) return Boolean(flag); // limited, own-scope view
  return false;
}
export function canExportBackup(actorRole) {
  return Number(actorRole) === ROLE.SUPER_MASTER;
}
export function canManageGlobalSettings(actorRole) {
  return Number(actorRole) === ROLE.SUPER_MASTER;
}

// --- (2) content moderation ------------------------------------------------
export function canReviewReports(actorRole) {
  return Number(actorRole) >= ROLE.MASTER;
}
export function canRecommendDeletion(actorRole) {
  return Number(actorRole) >= ROLE.MASTER;
}
export function canHideContent(actorRole) {
  return Number(actorRole) >= ROLE.MASTER;
}
export function canManageNotices(actorRole, flags) {
  if (Number(actorRole) === ROLE.SUPER_MASTER) return true;
  if (Number(actorRole) === ROLE.MASTER) return Boolean(flags && flags.can_manage_notices);
  return false;
}
export function canHandlePasswordRequests(actorRole, flags) {
  if (Number(actorRole) === ROLE.SUPER_MASTER) return true;
  if (Number(actorRole) === ROLE.MASTER) return Boolean(flags && flags.can_handle_password_requests);
  return false;
}

// --- (3) permanent deletion ------------------------------------------------
/**
 * Checked fresh from the database immediately before the action.
 * A Master needs can_permanently_delete_videos; the Super Master always has it.
 * Granting it to one Master never grants it to another.
 */
export function canPermanentlyDelete(actorRole, flags) {
  if (Number(actorRole) === ROLE.SUPER_MASTER) return true;
  if (Number(actorRole) === ROLE.MASTER) return Boolean(flags && flags.can_permanently_delete_videos);
  return false;
}

// --- library lock ----------------------------------------------------------
/** One shared guard used by every shared-library mutation. */
export function canOrganizeSharedLibrary(actorRole, settings) {
  const role = Number(actorRole);
  if (role >= ROLE.MASTER) return true; // Masters may organize at any time
  if (role === ROLE.MEMBER) return !isLibraryLocked(settings); // Members only while unlocked
  return false; // Newbies and guests never reorganize the shared library
}

export function isLibraryLocked(settings) {
  return String(settings && settings.shared_library_locked) === '1';
}

export function canToggleLibraryLock(actorRole) {
  return Number(actorRole) >= ROLE.MASTER;
}

// --- albums and files ------------------------------------------------------
/**
 * @param {object} params
 *  actorRole, ownerId (album owner), albumType, settings
 */
export function canOrganizeAlbum({ actorRole, ownerRole, isOwner, albumType, settings }) {
  const role = Number(actorRole);
  if (role >= ROLE.SUPER_MASTER) return true;
  if (albumType === 'shared' || albumType === 'guest') {
    // guest album is administratively shared content
    return role >= ROLE.MASTER || canOrganizeSharedLibrary(role, settings);
  }
  if (albumType === 'share') {
    // temporary share collections are mirrors; only the owner reorganises them
    return isOwner && role >= ROLE.NEWBIE;
  }
  // personal
  if (!isOwner) return false;
  return role >= ROLE.NEWBIE;
}

export function canCreateAlbum(role) {
  return Number(role) >= ROLE.NEWBIE;
}

/**
 * Folder creation powers (Super Master control): the account can be barred
 * outright (`albums_revoked`) or capped (`album_limit` = max personal folders).
 * The Super Master is never subject to either.
 * @returns {{ok: boolean, message?: string}}
 */
export function canCreateAlbumFor({ role, user, ownedCount }) {
  if (Number(role) >= ROLE.SUPER_MASTER) return { ok: true };
  if (!canCreateAlbum(role)) {
    return { ok: false, message: 'You do not have permission to do that.' };
  }
  if (user && Number(user.albums_revoked) === 1) {
    return { ok: false, message: 'Your folder creation has been revoked by the Super Master.' };
  }
  const limit = user && user.album_limit != null ? Number(user.album_limit) : null;
  if (limit != null && Number.isFinite(limit) && Number(ownedCount) >= limit) {
    return {
      ok: false,
      message: `You have reached your folder limit (${limit}).`,
    };
  }
  return { ok: true };
}

// --- folder locks and move requests (round 5) -----------------------------
/** Locking or unlocking a folder: Masters and the Super Master (any folder),
 *  or the owner of a personal folder while it still has an owner. */
export function canLockAlbum({ actorRole, isOwner, albumType }) {
  const role = Number(actorRole);
  if (role >= ROLE.MASTER) return true;
  if (albumType === 'share') return false;
  if (albumType === 'guest' || albumType === 'shared') return false;
  return Boolean(isOwner) && role >= ROLE.NEWBIE;
}

/**
 * Approval bar: "a level not less than the person who locked it".
 * `lockerRole` is the level recorded on the folder when it was locked (or the
 * folder owner's level for a private folder nobody explicitly locked).
 */
export function canDecideMoveRequest(approverRole, lockerRole) {
  const approver = Number(approverRole) || 0;
  const locker = Number(lockerRole) || 0;
  if (locker === 0) return approver >= ROLE.MASTER; // no record: staff decides
  return approver >= locker;
}

/**
 * Direct placement of somebody's file into a folder - no approval needed when:
 *   * it is your own personal folder, or
 *   * it is a PUBLIC folder that is not locked (the rule the owner set),
 * or you are the Super Master. Everything else needs a move request.
 */
export function canPlaceDirectly({ actorRole, isOwner, albumType, visibility, locked }) {
  const role = Number(actorRole);
  // A PRIVATE folder is the Super Master's alone: nobody else - staff
  // included - puts a file or a folder inside it.
  if (visibility === 'private' && !isOwner) return false;
  // Staff (Master and above) may put a file anywhere else, locked or not.
  if (role >= ROLE.MASTER) return true;
  if (role < ROLE.NEWBIE) return false; // guests never organise files
  if (albumType === 'share') return false;
  if (albumType === 'personal' && isOwner) return true;
  if (albumType === 'guest' || albumType === 'shared') return false;
  return visibility === 'public' && !locked;
}

export function canDeleteAlbum({ actorRole, isOwner, albumType }) {
  if (Number(actorRole) >= ROLE.MASTER) return true;
  if (!isOwner) return false;
  if (albumType === 'guest' || albumType === 'shared') return false; // system albums survive
  return Number(actorRole) >= ROLE.NEWBIE;
}

/** Deleting an album NEVER deletes remote videos - they fall back to Unorganized. */
export function albumDeletionRemovesVideos() {
  return false;
}

export function canUpload({ role, settings }) {
  if (Number(role) >= ROLE.NEWBIE) return true;
  // guests
  return String(settings && settings.guest_uploads_enabled) === '1';
}

/** Ownership check used by the handlers (kept here so the rule is testable).
 *  `allowSharedOrganize` is passed by the move/rename/metadata handlers only:
 *  cataloguing actions (removal) never get it. */
export function canEditVideoOwned({ actorRole, video, viewer, settings, allowSharedOrganize = false }) {
  const role = Number(actorRole);
  if (role >= ROLE.SUPER_MASTER) return true;
  if (video.source_kind === 'guest') return role >= ROLE.MASTER;
  // Shared-library content: the global lock decides, not ownership - this is
  // what lets a Member reorganize the shared library while it is unlocked and
  // stops them the moment administration locks it.
  if (video.album_type === 'shared' && role < ROLE.MASTER) {
    if (!allowSharedOrganize) return false;
    return canOrganizeSharedLibrary(role, settings);
  }
  const owns = video.owner_id != null && viewer && video.owner_id === viewer.id;
  if (owns && role >= ROLE.NEWBIE) {
    // while the library is locked a Newbie still organises their own files
    return true;
  }
  return role >= ROLE.MASTER;
}

export function canRemoveFromCatalogue(opts) {
  return canEditVideoOwned(opts);
}

// --- uploads ---------------------------------------------------------------
export function guestUploadsRequireApproval(settings) {
  return String(settings && settings.guest_uploads_require_approval) === '1';
}

// --- shares ----------------------------------------------------------------
export function canCreateShare(role) {
  return Number(role) >= ROLE.NEWBIE;
}
/** Only the owner of a share (or a Master+) may revoke it. */
export function canRevokeShare({ actorRole, ownerId, viewerId }) {
  if (Number(actorRole) >= ROLE.MASTER) return true;
  return ownerId != null && ownerId === viewerId;
}
export function canViewShareDashboard(role) {
  return Number(role) >= ROLE.NEWBIE;
}

// --- reports ---------------------------------------------------------------
export function canDecideReports(actorRole) {
  return Number(actorRole) >= ROLE.MASTER;
}

/** Visibility of an album/video to a given viewer. */
export function isVisibleTo({ visibility, owner_id, viewer, role }) {
  if (Number(role) >= ROLE.MASTER) return true;
  if (visibility === 'public') return true;
  if (visibility === 'unlisted') return true; // reachable by link, listed only publicly
  // private
  if (!viewer) return false;
  return owner_id === viewer.id;
}

export function isListedPublicly({ visibility }) {
  return visibility === 'public';
}