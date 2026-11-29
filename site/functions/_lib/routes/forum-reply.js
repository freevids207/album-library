// forum-reply.js - POST /api/forums/reply route (post into a thread)

import { json, apiError } from '../http.js';

export async function postReply(ctx) {
  const user = ctx.viewer.user;
  if (!user || user.role_level < 1) {
    return apiError(403, 'forbidden', 'Signed-in members can reply.');
  }

  const body = await ctx.req.json();
  const threadId = Number(body.thread_id);
  const content = (body.body || '').trim();

  if (!threadId || !Number.isInteger(threadId) || threadId <= 0) {
    return apiError(400, 'bad_request', 'Thread ID is required.');
  }
  if (!content) {
    return apiError(400, 'bad_request', 'Post content is required.');
  }

  // Verify thread exists and is not locked
  const thread = await ctx.db.prepare(
    `SELECT id, is_locked FROM threads WHERE id = ?`
  ).bind(threadId).first();

  if (!thread) {
    return apiError(404, 'not_found', 'No thread with that ID.');
  }
  if (Number(thread.is_locked) === 1) {
    return apiError(403, 'locked', 'This thread is locked. No new replies allowed.');
  }

  const result = await ctx.db.prepare(
    `INSERT INTO posts (thread_id, user_id, anon_session, body) VALUES (?, ?, '', ?)`
  ).bind(threadId, user.id, content);

  // Update thread's last_post_at and last_post_by
  await ctx.db.prepare(
    `UPDATE threads SET last_post_at = datetime('now'), last_post_by = ? WHERE id = ?`
  ).bind(user.id, threadId).run();

  return json({ ok: true, post_id: Number(result.lastInsertRowid) });
}
