// routes/index.js - the complete URL map. Read this file to see the API.

import * as config from './config.js';
import * as auth from './auth.js';
import * as albums from './albums.js';
import * as videos from './videos.js';
import * as search from './search.js';
import * as shares from './shares.js';
import * as notices from './notices.js';
import * as library from './library.js';
import * as moves from './moves.js';
import * as moderation from './moderation.js';
import * as admin from './admin.js';
import * as archive from './archive.js';
import * as forum from './forum.js';
import * as forumReply from './forum-reply.js';

export const ROUTES = [
  ['GET', '/config', config.getConfig],
  ['GET', '/health', config.getHealth],

  // auth, registration, own account
  ['POST', '/auth/register', auth.postRegister],
  ['POST', '/auth/login', auth.postLogin],
  ['POST', '/auth/logout', auth.postLogout],
  ['GET', '/auth/me', auth.getMe],
  ['POST', '/auth/password', auth.postChangeOwnPassword],
  ['POST', '/auth/password-request', auth.postPasswordRequest],
  ['GET', '/auth/password-requests', auth.getMyPasswordRequests],
  ['GET', '/auth/invite/:code', auth.getInviteCheck],
  ['POST', '/auth/bio', auth.postBio],
  // the signed-in account's own dashboard summary
  ['GET', '/me/stats', auth.getMyStats],
  // a person deleting their OWN account (files and downloads stay online)
  ['DELETE', '/account', auth.deleteOwnAccount],

  // albums
  ['GET', '/albums', albums.listAlbums],
  ['POST', '/albums', albums.createAlbum],
  ['GET', '/albums/:id', albums.getAlbum],
  ['PATCH', '/albums/:id', albums.updateAlbum],
  ['DELETE', '/albums/:id', albums.deleteAlbum],
  ['GET', '/albums/:id/videos', albums.albumVideos],
  ['POST', '/albums/:id/lock', albums.lockAlbum],
  ['POST', '/albums/:id/unlock', albums.unlockAlbum],

  // move requests (locked / private folders need an approval)
  ['POST', '/move-requests', moves.createMoveRequest],
  ['GET', '/move-requests', moves.listMoveRequests],
  ['POST', '/move-requests/:id/decide', moves.decideMoveRequest],
  ['POST', '/rename-requests', moves.createRenameRequest],
  ['GET', '/rename-requests', moves.listRenameRequests],
  ['POST', '/rename-requests/:id/decide', moves.decideRenameRequest],

  // videos and uploads
  ['GET', '/videos', videos.listVideos],
  ['GET', '/videos/:id', videos.getVideo],
  ['PATCH', '/videos/:id', videos.updateVideo],
  ['DELETE', '/videos/:id', videos.removeVideo],
  ['POST', '/videos/move', videos.moveVideos],
  ['POST', '/videos/bulk', videos.bulkUpdateVideos],
  ['POST', '/videos/:id/permanent-delete', videos.permanentDelete],
  // A video's links on other upload servers (add / replace / remove).
  ['POST', '/videos/:id/mirrors', videos.addMirror],
  ['DELETE', '/videos/:id/mirrors/:mirrorId', videos.deleteMirror],
  // popularity counters (watch / download), used to sort the popular files
  ['POST', '/videos/:id/track', videos.trackVideo],
  ['POST', '/uploads/from-link', videos.uploadFromLink],
  // a list of files that are already on FileDitch (paste links, add them all)
  ['POST', '/uploads/fileditch-links', videos.importFileditchLinks],
  ['POST', '/uploads/node', videos.uploadNode],
  ['POST', '/uploads/node-info', videos.uploadNodeInfo],
  ['POST', '/uploads/relay', videos.uploadRelay],
  ['POST', '/uploads/record', videos.recordUpload],
  ['GET', '/uploads/recovery', videos.listRecovery],
  ['POST', '/uploads/recovery/:id/retry', videos.retryRecovery],

  // search and profiles
  ['GET', '/search', search.search],
  ['GET', '/users/:username', search.getUserProfile],

  // temporary shares
  ['POST', '/shares', shares.createShare],
  ['POST', '/shares/:id/items', shares.addShareItems],
  ['GET', '/shares', shares.listShares],
  ['DELETE', '/shares/:id', shares.revokeShare],
  ['GET', '/public/shares/:token', shares.getShare],
  ['POST', '/public/shares/:token/unlock', shares.unlockShare],

  // notices and rules
  ['GET', '/notices', notices.listNotices],
  ['POST', '/notices', notices.createNotice],
  ['PATCH', '/notices/:id', notices.updateNotice],
  ['DELETE', '/notices/:id', notices.deleteNotice],
  ['POST', '/notices/:id/ack', notices.ackNotice],
  ['GET', '/rules', notices.getRules],
  ['POST', '/rules/ack', notices.ackRules],
  ['PATCH', '/rules', notices.updateRules],

  // forum system
  ['GET', '/forums', forum.listForums],
  ['POST', '/forums/reply', forumReply.postReply],
  ['GET', '/forums/:forumId/threads', forum.listForumThreads],
  ['POST', '/forums', forum.createForum],
  ['POST', '/forums/:forumId/threads', forum.createThread],
  ['GET', '/forums/threads/:threadId', forum.getThread],
  ['POST', '/forums/threads/:threadId/posts', forum.createPost],
  ['GET', '/forums/search', forum.searchThreads],

  // shared library lock
  ['GET', '/library', library.getLibraryState],
  ['POST', '/library/lock', library.lockLibrary],
  ['POST', '/library/unlock', library.unlockLibrary],

  // reports and moderation
  ['POST', '/reports', moderation.createReport],
  ['GET', '/moderation/reports', moderation.listReports],
  ['POST', '/moderation/reports/:id/decide', moderation.decideReport],
  ['GET', '/moderation/deletion-queue', moderation.deletionQueue],
  ['POST', '/moderation/deletion-queue/:id/decide', moderation.decideDeletionTask],
  ['POST', '/moderation/videos/:id/visibility', moderation.setVideoVisibility],
  ['GET', '/moderation/pending-uploads', moderation.pendingUploads],
  ['POST', '/moderation/videos/:id/decide', moderation.decideGuestUpload],

  // administration
  ['GET', '/admin/users', admin.listUsers],
  ['GET', '/admin/users/passwords', admin.listPasswords],
  ['GET', '/admin/users/:id/password', admin.revealPassword],
  ['POST', '/admin/users/:id/password', admin.resetPassword],
  ['POST', '/admin/users/:id/password/generate', admin.generatePassword],
  ['POST', '/admin/users/:id/force-change', admin.forcePasswordChange],
  ['POST', '/admin/users/:id/revoke-sessions', admin.revokeUserSessions],
  ['POST', '/admin/users/:id/directory-hide', admin.setUserDirectoryHide],
  ['GET', '/admin/recycle-bin', admin.listRecycleBin],
  ['POST', '/admin/recycle-bin/restore', admin.restoreFromBin],
  ['POST', '/admin/recycle-bin/empty', admin.emptyBin],
  ['POST', '/admin/users/:id/status', admin.setUserStatus],
  ['POST', '/admin/users/:id/role', admin.setUserRole],
  ['PATCH', '/admin/users/:id/flags', admin.setMasterFlags],
  ['PATCH', '/admin/users/:id/album-access', admin.setAlbumAccess],
  ['DELETE', '/admin/users/:id', admin.deleteAccount],
  ['GET', '/admin/password-requests', admin.listPasswordRequests],
  ['POST', '/admin/password-requests/:id/decide', admin.decidePasswordRequest],
  ['GET', '/admin/invitations', admin.listInvitations],
  ['POST', '/admin/invitations', admin.createInvitation],
  ['DELETE', '/admin/invitations/:id', admin.revokeInvitation],
  ['GET', '/admin/settings', admin.getAdminSettings],
  ['PATCH', '/admin/settings', admin.updateAdminSettings],
  ['GET', '/admin/audit', admin.listAudit],
  ['GET', '/admin/stats', admin.adminStats],
  ['GET', '/admin/backup', admin.exportBackup],

  // the cold store: rarely opened videos parked in Turso
  ['GET', '/archive', archive.listArchive],
  ['GET', '/admin/archive', archive.getArchiveStatus],
  ['POST', '/admin/archive/sweep', archive.runArchiveSweep],
  ['POST', '/admin/archive/restore', archive.restoreArchived],
].map(([method, path, handler]) => ({ method, path, handler }));