// forum.js - API routes for the forum system: categories, forums, threads, posts

import { json, apiError } from '../http.js';
import { andPart, where } from '../query.js';

// GET /api/forums - List all forums/categories with their threads
export async function listForums(ctx) {
  const viewer = ctx.viewer.user;

  // Base query for forums (categories) - use correct column names from schema
  const forums = await ctx.db.prepare(`
    SELECT f.id, f.name, f.description, f.slug, f.is_hidden, f.min_role_level,
           f.created_at,
           (SELECT COUNT(*) FROM threads t WHERE t.forum_id = f.id AND t.is_locked = 0) AS thread_count
    FROM forums f
    WHERE f.is_hidden = 0
    ORDER BY f.min_role_level ASC, f.created_at ASC
  `).all();

  // For each forum, get its threads
  const forumsWithThreads = await Promise.all((forums.results || []).map(async (forum) => {
    const threads = await ctx.db.prepare(`
      SELECT t.id, t.forum_id, t.title, t.slug, t.is_pinned, t.is_locked,
             t.view_count, t.created_at,
             u.username AS owner_username, u.role_level AS owner_role,
             (SELECT COUNT(*) FROM posts p WHERE p.thread_id = t.id) AS post_count,
             (SELECT COUNT(*) FROM post_read_markers pm WHERE pm.thread_id = t.id AND pm.user_id != ?) AS unread_count
      FROM threads t
      LEFT JOIN users u ON u.id = t.owner_id
      WHERE t.forum_id = ? AND t.is_locked = 0
      ORDER BY t.is_pinned DESC, t.created_at DESC
    `).bind(viewer ? viewer.id : null, forum.id).all();

    return {
      ...forum,
      threads: threads.results || []
    };
  }));

  return json({ ok: true, forums: forumsWithThreads });
}

// GET /api/forums/:forumId/threads - List threads in a forum
export async function listForumThreads(ctx) {
  const forumId = Number(ctx.params.forumId);
  const viewer = ctx.viewer.user;

  const threads = await ctx.db.prepare(`
    SELECT t.id, t.forum_id, t.title, t.slug, t.is_pinned, t.is_locked,
           t.view_count, t.created_at,
           u.username AS owner_username, u.role_level AS owner_role,
           (SELECT COUNT(*) FROM posts p WHERE p.thread_id = t.id) AS post_count,
           (SELECT COUNT(*) FROM post_read_markers pm WHERE pm.thread_id = t.id AND pm.user_id != ?) AS unread_count
    FROM threads t
    LEFT JOIN users u ON u.id = t.owner_id
    WHERE t.forum_id = ? AND t.is_locked = 0
    ORDER BY t.is_pinned DESC, t.created_at DESC
  `).bind(viewer ? viewer.id : null, forumId).all();

  return json({ ok: true, threads: threads.results || [] });
}

// POST /api/forums - Create a new forum/category (moderators+)
export async function createForum(ctx) {
  const user = ctx.viewer.user;
  if (!user || user.role_level < 3) {
    return apiError(403, 'forbidden', 'Moderators and above can create forums.');
  }

  const { name, description } = await ctx.req.json();

  if (!name) {
    return apiError(400, 'bad_request', 'Forum name is required.');
  }

  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

  const result = await ctx.db.prepare(`
    INSERT INTO forums (name, description, slug, is_hidden, min_role_level, position)
    VALUES (?, ?, ?, 0, 1, (SELECT COALESCE(MAX(position), 0) + 1 FROM forums))
  `).bind(name, description || '', slug);

  return json({ ok: true, forum: { id: result.lastInsertRowid, name, description: result.changes ? description : '', slug } });
}

// POST /api/forums/:forumId/threads - Create a new thread in a forum
export async function createThread(ctx) {
  const user = ctx.viewer.user;
  if (!user || user.role_level < 1) {
    return apiError(403, 'forbidden', 'Logged-in users can create threads.');
  }

  const forumId = Number(ctx.params.forumId);
  const body = await ctx.req.json();
  const title = (body.title || '').trim();
  const firstPost = (body.body || '').trim();

  if (!title) {
    return apiError(400, 'bad_request', 'Thread title is required.');
  }

  const slug = title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

  const result = await ctx.db.prepare(`
    INSERT INTO threads (forum_id, title, slug, is_locked, owner_id, last_post_by, last_post_at)
    VALUES (?, ?, ?, 0, ?, ?, datetime('now'))
  `).bind(forumId, title, slug, user.id, user.id);

  const threadId = Number(result.lastInsertRowid);

  // If there's a first post, create it
  if (firstPost) {
    await ctx.db.prepare(`
      INSERT INTO posts (thread_id, user_id, anon_session, body) VALUES (?, ?, '', ?)
    `).bind(threadId, user.id, firstPost);
  }

  return json({ ok: true, thread: { id: threadId, title, forumId, slug } });
}

// GET /api/forums/threads/:threadId - Get a thread with its posts
export async function getThread(ctx) {
  const threadId = Number(ctx.params.threadId);
  const viewer = ctx.viewer.user;

  // Get thread details
  const thread = await ctx.db.prepare(`
    SELECT t.id, t.forum_id, t.title, t.slug, t.is_locked, t.is_pinned,
           t.view_count, t.created_at,
           u.username AS owner_username, u.role_level AS owner_role
    FROM threads t
    LEFT JOIN users u ON u.id = t.owner_id
    WHERE t.id = ?
  `).bind(threadId).first();

  if (!thread) {
    return apiError(404, 'not_found', 'No such thread.');
  }

  // Get posts in this thread - use correct column name 'body' from posts table
  const posts = await ctx.db.prepare(`
    SELECT p.id, p.thread_id, p.user_id, p.anon_session, p.body, p.created_at,
           u.username AS owner_username, u.role_level AS owner_role
    FROM posts p
    LEFT JOIN users u ON u.id = p.user_id
    WHERE p.thread_id = ?
    ORDER BY p.created_at ASC
  `).bind(threadId).all();

  // Mark this thread as read for the viewer
  if (viewer) {
    await ctx.db.prepare(`
      INSERT OR REPLACE INTO post_read_markers (thread_id, user_id, last_read_post_id, updated_at)
      VALUES (?, ?, ?, datetime('now'))
    `).bind(threadId, viewer.id).run();
  }

  return json({ ok: true, thread, posts: posts.results || [] });
}

// POST /api/forums/threads/:threadId/posts - Create a post in a thread
export async function createPost(ctx) {
  const user = ctx.viewer.user;
  if (!user || user.role_level < 1) {
    return apiError(403, 'forbidden', 'Logged-in users can create posts.');
  }

  const threadId = Number(ctx.params.threadId);
  const { body } = await ctx.req.json();

  if (!body) {
    return apiError(400, 'bad_request', 'Post content is required.');
  }

  const result = await ctx.db.prepare(`
    INSERT INTO posts (thread_id, user_id, anon_session, body)
    VALUES (?, ?, ?, ?)
  `).bind(threadId, user.id, '', body);

  return json({ ok: true, post: { id: result.lastInsertRowid, body, threadId, ownerUsername: user.username } });
}

// GET /api/forums/search - Search threads by title
export async function searchThreads(ctx) {
  const q = (ctx.query.get('q') || '').trim();
  const viewer = ctx.viewer.user;

  let parts = [];
  let params = [];

  if (q) {
    parts.push(andPart('t.title LIKE ?', [`%${q}%`]));
    params.push(`%${q}%`);
  }

  const whereSql = parts.length > 0 ? where(parts) : '1=1';
  const bindId = viewer ? viewer.id : null;

  const threads = await ctx.db.prepare(`
    SELECT t.id, t.forum_id, t.title, t.slug, t.is_locked, t.is_pinned,
           t.view_count, t.created_at,
           u.username AS owner_username, u.role_level AS owner_role,
           (SELECT COUNT(*) FROM posts p WHERE p.thread_id = t.id) AS post_count
    FROM threads t
    LEFT JOIN users u ON u.id = t.owner_id
    WHERE ${whereSql}
    ORDER BY t.is_pinned DESC, t.created_at DESC
  `).bind(...params, bindId, bindId).all();

  return json({ ok: true, threads: threads.results || [] });
}