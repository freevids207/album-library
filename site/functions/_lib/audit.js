// audit.js - who did what, to whom, when, and whether it worked.
// NEVER stores passwords, vault keys, reset secrets, session tokens or
// provider deletion tokens.

export async function audit(ctx, entry) {
  const {
    actor = null,
    action,
    targetType = null,
    targetId = null,
    targetLabel = null,
    outcome = 'ok',
    detail = null,
  } = entry || {};
  try {
    await ctx.db
      .prepare(
        `INSERT INTO audit_log (actor_id, actor_username, actor_role, action, target_type, target_id,
                                target_label, outcome, detail, ip_hash)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .bind(
        actor ? actor.id : null,
        actor ? String(actor.username).slice(0, 60) : null,
        actor ? actor.role_level : null,
        String(action).slice(0, 60),
        targetType,
        targetId == null ? null : String(targetId).slice(0, 60),
        targetLabel == null ? null : String(targetLabel).slice(0, 120),
        outcome,
        detail == null ? null : String(detail).slice(0, 500),
        ctx.ipHash || null
      )
      .run();
  } catch {
    // An audit failure must not break the action itself, but it is visible in
    // the function logs if it ever happens.
    console.error('audit_write_failed', action);
  }
}

export const AUDIT_ACTIONS = {
  LOGIN_SUCCESS: 'auth.login.success',
  LOGIN_FAILED: 'auth.login.failed',
  LOGIN_THROTTLED: 'auth.login.throttled',
  LOGOUT: 'auth.logout',
  REGISTER: 'auth.register',
  REGISTER_REJECTED: 'auth.register.rejected',
  PASSWORD_SELF_CHANGE: 'password.self_change',
  PASSWORD_REQUEST_CREATE: 'password.request.create',
  PASSWORD_REQUEST_DECIDE: 'password.request.decide',
  PASSWORD_REVEAL: 'password.super_master.view',
  PASSWORD_RESET: 'password.super_master.reset',
  PASSWORD_GENERATE: 'password.super_master.generate',
  PASSWORD_FORCE_CHANGE: 'password.super_master.force_change',
  SESSIONS_REVOKE: 'sessions.revoke_all',
  ROLE_CHANGE: 'user.role_change',
  DIRECTORY_VISIBILITY: 'user.directory_visibility',
  BIN_RESTORE: 'bin.restore',
  BIN_EMPTY: 'bin.empty',
  USER_STATUS: 'user.status_change',
  MASTER_FLAG: 'user.master_permission',
  USER_BAN: 'user.ban',
  USER_UNBAN: 'user.unban',
  INVITE_CREATE: 'invite.create',
  INVITE_REVOKE: 'invite.revoke',
  INVITE_REDEEM: 'invite.redeem',
  REGISTRATION_MODE: 'settings.registration_mode',
  LIBRARY_LOCK: 'settings.library_lock',
  INITIALIZED: 'system.initialized',
  REPORT_CREATE: 'report.create',
  REPORT_DECIDE: 'report.decide',
  DELETION_REQUEST: 'deletion.request',
  DELETION_DECIDE: 'deletion.decide',
  DELETION_EXECUTE: 'deletion.execute',
  REMOTE_DELETE_FAILED: 'deletion.remote_failed',
  NOTICE_CREATE: 'notice.create',
  NOTICE_UPDATE: 'notice.update',
  NOTICE_DELETE: 'notice.delete',
  RULES_UPDATE: 'rules.update',
  SHARE_CREATE: 'share.create',
  SHARE_REVOKE: 'share.revoke',
  BACKUP_EXPORT: 'backup.export',
  UPLOAD_RECORDED: 'upload.recorded',
  ALBUM_CREATE: 'album.create',
  ALBUM_DELETE: 'album.delete',
  ALBUM_UPDATE: 'album.update',
  MOVE_REQUEST_CREATE: 'move_request.create',
  MOVE_REQUEST_DECIDE: 'move_request.decide',
  RENAME_REQUEST_CREATE: 'rename_request.create',
  RENAME_REQUEST_DECIDE: 'rename_request.decide',
  USER_ACCOUNT_DELETE: 'user.account_delete',
  USER_ALBUM_ACCESS: 'user.album_access',
  VIDEO_UPDATE: 'video.update',
  VIDEO_DELETE: 'video.remove',
  SECURITY_EVENT: 'security.event',
};