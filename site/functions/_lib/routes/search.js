// routes/search.js - global search across albums, files and users, plus public
// profiles. The Super Master never appears: is_hidden and role_level 4 are
// filtered by one shared helper.

import { json, apiError } from '../http.js';
import { ROLE, rankNameMap } from '../config.js';
import { visibleAlbumsSql, visibleVideosSql, badPage, andPart, where, decodeCursor, encodeCursor, keysetPart } from '../query.js';
import { publicVideo, publicAlbum, publicUser } from '../serialize.js';
import { consume } from '../ratelimit.js';
import { RATE } from '../config.js';

/** One shared helper: no hidden account and no Super Master is ever listed. */
export function publicUserSql(alias = 'u') {
  return { sql: `${alias}.is_hidden = 0 AND ${alias}.role_level < ?`, params: [ROLE.SUPER_MASTER] };
}

export async function search(ctx) {
  const q = (ctx.query.get('q') || '').trim().slice(0, 80);
  const type = ctx.query.get('type') || 'all';
  const sort = ctx.query.get('sort') || 'relevance';
  const { page, size, offset } = badPage(ctx);

  const rl = await consume(ctx.db, `search:${ctx.ipHash}`, RATE.search);
  if (!rl.ok) return apiError(429, 'rate_limited', 'Too many searches. Slow down a little.', { retry_after: rl.retryAfter });

  const out = { videos: [], albums: [], users: [], total: 0, page, page_size: size };

  if (!q) {
    // No query yet: the People tab is the member directory - every account
    // that may be seen publicly, whoever is online right now first.
    if (type === 'users') {
      const pu = publicUserSql('u');
      const w = where([andPart(`(${pu.sql})`, pu.params)]);
      const c = await ctx.db.prepare(`SELECT COUNT(*) AS n FROM users u ${w.sql}`).bind(...w.params).first();
      const res = await ctx.db
        .prepare(
          `SELECT u.id, u.username, u.role_level, u.bio, u.created_at, u.last_seen_at,
                  (SELECT a.id FROM albums a WHERE a.owner_id = u.id AND a.is_default = 1 LIMIT 1) AS default_album_id,
                  (SELECT a.link_token FROM albums a WHERE a.owner_id = u.id AND a.is_default = 1 LIMIT 1) AS default_album_link,
                  (SELECT COUNT(*) FROM albums a WHERE a.owner_id = u.id AND a.visibility = 'public') AS album_count,
                  (SELECT COUNT(*) FROM videos v WHERE v.owner_id = u.id AND v.status = 'active'
                     AND v.is_hidden = 0 AND v.pending_approval = 0) AS video_count
           FROM users u ${w.sql}
           ORDER BY (u.last_seen_at IS NULL), u.last_seen_at DESC, u.normalized_username ASC
           LIMIT ? OFFSET ?`
        )
        .bind(...w.params, size, offset)
        .all();
      out.users = (res.results || []).map((u) => publicUser(u, ctx.viewer.user, rankNameMap(ctx.settings)));
      out.user_total = c ? c.n : 0;
      out.total = out.user_total;
    }
    return json({ ...out, ok: true, query: q, type, sort });
  }

  const like = `%${q}%`;
  // kind=file restricts the "all" search to files, kind=album to folders.
  const kind = ctx.query.get('kind') || '';
  const wantVideos = type === 'all' || type === 'videos';
  const wantAlbums = type === 'all' || type === 'albums';
  const wantUsers = (type === 'all' || type === 'users') && !kind;
  const wantFiles = wantVideos && kind !== 'album';
  const wantFolders = wantAlbums && kind !== 'file';

  // Tag filter: videos can have comma-separated tags
  const tag = ctx.query.get('tag');
  const tagFilter = tag ? andPart('v.tags LIKE ?', [`%,${tag},%`, `%${tag},%`, `%,${tag}`]) : null;

  const order =
    sort === 'filename' ? 'v.original_filename ASC'
      : sort === 'popular' ? 'v.view_count DESC, v.created_at DESC'
        : sort === 'oldest' ? 'v.created_at ASC'
          : sort === 'newest' ? 'v.created_at DESC'
            : 'v.created_at DESC';

  if (wantFiles) {
    const vis = visibleVideosSql(ctx.viewer, 'v');
    const parts = [
      andPart(`(${vis.sql})`, vis.params),
      andPart('(v.title LIKE ? OR v.original_filename LIKE ?)', [like, like]),
    ];
    // "file" filter: filed away in a folder, or still unorganised.
    const where_ = ctx.query.get('where');
    if (where_ === 'foldered') parts.push(andPart('v.album_id IS NOT NULL', []));
    else if (where_ === 'unorganised') parts.push(andPart('v.album_id IS NULL', []));
    const w = where(parts);
    if (tagFilter) parts.push(tagFilter);
    // Cursor paging (optional, single-column sorts only - the multi-column
    // "popular" order keeps the classic OFFSET path).
    const fileCursor = decodeCursor(ctx.query.get('cursor'));
    const fileCursorActive =
      !order.includes(',') && fileCursor && fileCursor.s === sort
        ? keysetPart(order.split(' ')[0], order.split(' ')[1], fileCursor, 'v.id')
        : null;
    const listW = fileCursorActive ? where([...parts, fileCursorActive]) : w;
    const c = await ctx.db
      .prepare(`SELECT COUNT(*) AS n FROM videos v LEFT JOIN albums al ON al.id = v.album_id ${w.sql}`)
      .bind(...w.params)
      .first();
    const res = await ctx.db
      .prepare(
        `SELECT v.*, al.name AS album_name, al.visibility AS album_visibility, al.link_token AS album_link_token, u.username AS owner_username, u.role_level AS owner_role
         FROM videos v
         LEFT JOIN albums al ON al.id = v.album_id
         LEFT JOIN users u ON u.id = v.owner_id
         ${listW.sql}
         ORDER BY ${order}, v.id DESC
         LIMIT ?${fileCursorActive ? '' : ' OFFSET ?'}`
      )
      .bind(...listW.params, size, ...(fileCursorActive ? [] : [offset]))
      .all();
    out.videos = (res.results || []).map((v) => publicVideo(v, ctx.viewer.user));
    out.video_total = c ? c.n : 0;
    const frows = res.results || [];
    const flast = frows[frows.length - 1];
    const ffield = order.split(' ')[0].replace(/^v\./, '');
    out.video_next_cursor =
      frows.length === size && flast && flast[ffield] != null
        ? encodeCursor({ s: sort, d: order.split(' ')[1].toLowerCase(), v: flast[ffield], i: flast.id })
        : null;
  }

  if (wantFolders) {
    const vis = visibleAlbumsSql(ctx.viewer, 'al');
    const parts = [
      andPart(`(${vis.sql})`, vis.params),
      andPart('(al.name LIKE ? OR al.description LIKE ?)', [like, like]),
      // default folders are reached from the member directory, not from search
      andPart('al.is_default = 0', []),
    ];
    // "folder" filter: top level only, or only folders nested inside another.
    const nested = ctx.query.get('nested');
    if (nested === 'top') parts.push(andPart('al.parent_id IS NULL', []));
    else if (nested === 'nested') parts.push(andPart('al.parent_id IS NOT NULL', []));
    const w = where(parts);
    const c = await ctx.db
      .prepare(`SELECT COUNT(*) AS n FROM albums al ${w.sql}`)
      .bind(...w.params)
      .first();
    const res = await ctx.db
      .prepare(
        `SELECT al.*, u.username AS owner_username, u.role_level AS owner_role,
                (SELECT COUNT(*) FROM videos v WHERE v.album_id = al.id AND v.status != 'removed') AS video_count
         FROM albums al LEFT JOIN users u ON u.id = al.owner_id
         ${w.sql}
         ORDER BY al.updated_at DESC LIMIT ? OFFSET ?`
      )
      .bind(...w.params, size, offset)
      .all();
    out.albums = (res.results || []).map((a) => publicAlbum(a, ctx.viewer.user));
    out.album_total = c ? c.n : 0;
  }

  if (wantUsers) {
    const pu = publicUserSql('u');
    const parts = [
      andPart(`(${pu.sql})`, pu.params),
      // partial match, like the album and file searches above
      andPart('u.normalized_username LIKE ?', [`%${q.toLowerCase()}%`]),
    ];
    const w = where(parts);
    const userOrder = sort === 'online'
      ? '(u.last_seen_at IS NULL), u.last_seen_at DESC, u.normalized_username ASC'
      : 'u.normalized_username ASC';
    const c = await ctx.db.prepare(`SELECT COUNT(*) AS n FROM users u ${w.sql}`).bind(...w.params).first();
    const res = await ctx.db
      .prepare(
        `SELECT u.id, u.username, u.role_level, u.bio, u.created_at, u.last_seen_at,
                (SELECT a.id FROM albums a WHERE a.owner_id = u.id AND a.is_default = 1 LIMIT 1) AS default_album_id,
                (SELECT a.link_token FROM albums a WHERE a.owner_id = u.id AND a.is_default = 1 LIMIT 1) AS default_album_link,
                (SELECT COUNT(*) FROM albums a WHERE a.owner_id = u.id AND a.visibility = 'public') AS album_count,
                (SELECT COUNT(*) FROM videos v WHERE v.owner_id = u.id AND v.status = 'active'
                   AND v.is_hidden = 0 AND v.pending_approval = 0) AS video_count
         FROM users u ${w.sql}
         ORDER BY ${userOrder} LIMIT ? OFFSET ?`
      )
      .bind(...w.params, size, offset)
      .all();
    out.users = (res.results || []).map((u) => publicUser(u, ctx.viewer.user, rankNameMap(ctx.settings)));
    out.user_total = c ? c.n : 0;
  }

  out.total = (wantFiles ? out.video_total || 0 : 0) +
    (wantFolders ? out.album_total || 0 : 0) +
    (wantUsers ? out.user_total || 0 : 0);
  return json({ ok: true, query: q, type, sort, ...out });
}

export async function getUserProfile(ctx) {
  const username = String(ctx.params.username || '');
  const pu = publicUserSql('u');
  const user = await ctx.db
    .prepare(
      `SELECT u.username, u.role_level, u.bio, u.created_at, u.id, u.last_seen_at,
              (SELECT COUNT(*) FROM albums a WHERE a.owner_id = u.id AND a.visibility = 'public') AS album_count,
              (SELECT COUNT(*) FROM videos v WHERE v.owner_id = u.id AND v.status = 'active'
                 AND v.is_hidden = 0 AND v.pending_approval = 0) AS video_count
       FROM users u WHERE u.normalized_username = ? AND ${pu.sql}`
    )
    .bind(username.toLowerCase(), ...pu.params)
    .first();
  if (!user) return apiError(404, 'not_found', 'No such profile.');

  // Profile numbers: what this account has published and how it is doing.
  // Only ever counts what a visitor is allowed to see anyway (public, active,
  // approved) - a private or hidden file never shows up in someone's profile.
  const agg = await ctx.db
    .prepare(
      `SELECT COUNT(*) AS videos,
              COALESCE(SUM(v.file_size), 0) AS bytes,
              COALESCE(SUM(v.view_count), 0) AS views,
              COALESCE(SUM(v.download_count), 0) AS downloads
         FROM videos v
        WHERE v.owner_id = ? AND v.status = 'active' AND v.is_hidden = 0 AND v.pending_approval = 0`
    )
    .bind(user.id)
    .first();

  const albums = await ctx.db
    .prepare(
      `SELECT al.*, u.username AS owner_username, u.role_level AS owner_role,
              (SELECT COUNT(*) FROM videos v WHERE v.album_id = al.id AND v.status != 'removed') AS video_count
       FROM albums al LEFT JOIN users u ON u.id = al.owner_id
       WHERE al.owner_id = ? AND al.visibility = 'public' AND al.type != 'share'
       ORDER BY al.updated_at DESC LIMIT 30`
    )
    .bind(user.id)
    .all();

  const videos = await ctx.db
    .prepare(
      `SELECT v.*, al.name AS album_name, al.visibility AS album_visibility, al.link_token AS album_link_token, u.username AS owner_username, u.role_level AS owner_role
       FROM videos v
       LEFT JOIN albums al ON al.id = v.album_id
       LEFT JOIN users u ON u.id = v.owner_id
       WHERE v.owner_id = ? AND v.status = 'active' AND v.is_hidden = 0 AND v.pending_approval = 0
         AND al.visibility = 'public'
       ORDER BY v.created_at DESC LIMIT 24`
    )
    .bind(user.id)
    .all();

  return json({
    ok: true,
    user: { ...publicUser(user, ctx.viewer.user, rankNameMap(ctx.settings)), role_name: rankNameMap(ctx.settings)[user.role_level] || 'Member' },
    stats: {
      videos: Number(agg && agg.videos) || 0,
      folders: Number(user.album_count) || 0,
      bytes: Number(agg && agg.bytes) || 0,
      views: Number(agg && agg.views) || 0,
      downloads: Number(agg && agg.downloads) || 0,
    },
    albums: (albums.results || []).map((a) => publicAlbum(a, ctx.viewer.user)),
    videos: (videos.results || []).map((v) => publicVideo(v, ctx.viewer.user)),
  });
}