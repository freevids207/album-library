// routes/library.js - the global shared-library lock (one shared guard).

import { json, apiError, readJson } from '../http.js';
import { ROLE } from '../config.js';
import { canToggleLibraryLock, isLibraryLocked } from '../perms.js';
import { setSetting } from '../db.js';
import { audit, AUDIT_ACTIONS } from '../audit.js';

async function setLock(ctx, locked) {
  if (!ctx.viewer.user || !canToggleLibraryLock(ctx.viewer.role)) {
    await audit(ctx, {
      actor: ctx.viewer.user,
      action: AUDIT_ACTIONS.LIBRARY_LOCK,
      outcome: 'denied',
      detail: locked ? 'lock' : 'unlock',
    });
    return apiError(403, 'forbidden', 'You do not have permission to do that.');
  }
  await setSetting(ctx.db, 'shared_library_locked', locked ? '1' : '0');
  await audit(ctx, {
    actor: ctx.viewer.user,
    action: AUDIT_ACTIONS.LIBRARY_LOCK,
    targetType: 'settings',
    targetLabel: 'shared_library_locked',
    detail: locked ? 'locked' : 'unlocked',
  });
  return json({ ok: true, shared_library_locked: locked });
}

export async function lockLibrary(ctx) {
  return setLock(ctx, true);
}

export async function unlockLibrary(ctx) {
  return setLock(ctx, false);
}

export async function getLibraryState(ctx) {
  return json({
    ok: true,
    shared_library_locked: isLibraryLocked(ctx.settings),
    can_toggle: Boolean(ctx.viewer.user && ctx.viewer.role >= ROLE.MASTER),
  });
}