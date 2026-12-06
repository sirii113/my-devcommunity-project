'use strict';

const express = require('express');
const { upload } = require('../middleware/upload');
const { asyncHandler } = require('../middleware/errorHandler');

function createPostsRouter(db, helpers, authMiddleware) {
  const router = express.Router();
  const { auth, optional } = authMiddleware;
  const {
    id,
    cleanText,
    normalizeUrl,
    notify,
    rep,
    getPost,
    postForUser,
    syncPostHashtags
  } = helpers;

  router.get(
    '/feed',
    optional,
    asyncHandler(async (req, res) => {
      const page = Math.max(1, Number(req.query.page) || 1);
      const limit = Math.min(50, Math.max(1, Number(req.query.limit) || 10));
      const offset = (page - 1) * limit;
      const userId = req.user?.id || '';
      const tag = cleanText(req.query.tag || '').trim().toLowerCase().replace(/^#/, '');
      const filterMode = cleanText(req.query.mode || '').trim().toLowerCase();
      const wantDrafts = req.query.drafts === 'true' || filterMode === 'drafts';
      const wantBookmarked = req.query.bookmarked === 'true' || filterMode === 'bookmarked';
      const wantFollowing = req.query.following === 'true' || filterMode === 'following';
      const wantPersonalized = req.query.personalized === 'true' || filterMode === 'for-you';

      if (wantDrafts && !userId) {
        return res.status(401).json({ error: 'Authentication required to view drafts' });
      }
      if ((wantBookmarked || wantFollowing) && !userId) {
        return res.status(401).json({ error: 'Authentication required' });
      }

      const where = ['p.deleted = 0'];
      const params = [userId, userId];

      if (wantDrafts) {
        where.push('p.is_draft = 1 AND p.user_id = ?');
        params.push(userId);
      } else {
        where.push('p.is_draft = 0');
      }

      if (wantBookmarked) {
        where.push('EXISTS (SELECT 1 FROM bookmarks b WHERE b.post_id = p.id AND b.user_id = ?)');
        params.push(userId);
      }

      if (wantFollowing) {
        where.push('EXISTS (SELECT 1 FROM follows f WHERE f.following_id = p.user_id AND f.follower_id = ?)');
        params.push(userId);
      }

      if (tag) {
        where.push(`(
          EXISTS (
            SELECT 1 FROM post_hashtags ph
            JOIN hashtags h ON h.id = ph.hashtag_id
            WHERE ph.post_id = p.id AND h.name = ?
          )
          OR LOWER(p.tags) LIKE ?
        )`);
        params.push(tag, `%${tag}%`);
      }

      let orderBy = 'p.created_at DESC';
      if (req.query.trending !== undefined && req.query.trending !== 'false') {
        orderBy = `
          ((SELECT COUNT(*) FROM likes l WHERE l.post_id = p.id) * 3
          + (SELECT COUNT(*) FROM comments c WHERE c.post_id = p.id) * 2
          + COALESCE(p.share_count, 0)) DESC,
          p.created_at DESC
        `;
      } else if (wantPersonalized && userId) {
        // Transparent ranking: +5 if author is followed, +3 per like, +2 per comment, plus recency
        orderBy = `
          (CASE WHEN EXISTS (SELECT 1 FROM follows f WHERE f.following_id = p.user_id AND f.follower_id = ?) THEN 5 ELSE 0 END
          + (SELECT COUNT(*) FROM likes l WHERE l.post_id = p.id) * 3
          + (SELECT COUNT(*) FROM comments c WHERE c.post_id = p.id) * 2) DESC,
          p.created_at DESC
        `;
        params.push(userId);
      }

      params.push(limit, offset);

      const rows = db
        .prepare(`
          SELECT
            p.*,
            u.name,
            u.email,
            (SELECT COUNT(*) FROM likes WHERE post_id = p.id) AS likes,
            (SELECT COUNT(*) FROM comments WHERE post_id = p.id) AS comments,
            (SELECT COUNT(*) FROM bookmarks WHERE post_id = p.id) AS bookmarks,
            EXISTS (SELECT 1 FROM likes WHERE post_id = p.id AND user_id = ?) AS liked,
            EXISTS (SELECT 1 FROM bookmarks WHERE post_id = p.id AND user_id = ?) AS bookmarked
          FROM posts p
          JOIN users u ON u.id = p.user_id
          WHERE ${where.join(' AND ')}
          ORDER BY ${orderBy}
          LIMIT ? OFFSET ?
        `)
        .all(...params);

      const posts = rows.map(r => {
        let parsedTags = [];
        try {
          parsedTags = JSON.parse(r.tags || '[]');
        } catch {
          parsedTags = [];
        }
        return {
          ...r,
          tags: Array.isArray(parsedTags) ? parsedTags : [],
          likes: Number(r.likes || 0),
          comments: Number(r.comments || 0),
          bookmarks: Number(r.bookmarks || 0),
          share_count: Number(r.share_count || 0),
          liked: !!r.liked,
          bookmarked: !!r.bookmarked
        };
      });

      res.json({
        posts,
        page,
        limit,
        hasMore: rows.length === limit
      });
    })
  );

  router.get(
    '/hashtags/trending',
    optional,
    asyncHandler(async (req, res) => {
      const rows = db
        .prepare(`
          SELECT h.name, COUNT(ph.post_id) AS count
          FROM hashtags h
          JOIN post_hashtags ph ON ph.hashtag_id = h.id
          JOIN posts p ON p.id = ph.post_id AND p.deleted = 0 AND p.is_draft = 0
          GROUP BY h.id
          ORDER BY count DESC, h.name ASC
          LIMIT 12
        `)
        .all();
      res.json({ hashtags: rows });
    })
  );

  router.get(
    '/posts/:id',
    optional,
    asyncHandler(async (req, res) => {
      const post = getPost(req.params.id);
      if (!post || post.deleted) {
        return res.status(404).json({ error: 'Post not found' });
      }
      if (post.is_draft && post.user_id !== req.user?.id) {
        return res.status(403).json({ error: 'Draft is private' });
      }
      res.json({ post: postForUser(post, req.user?.id || null) });
    })
  );

  router.post(
    '/posts',
    auth,
    upload.single('image'),
    asyncHandler(async (req, res) => {
      const title = cleanText(req.body.title || '').trim();
      const content = cleanText(req.body.content || '').trim();
      const code = cleanText(req.body.code || '');
      const codeLanguage = cleanText(req.body.code_language || req.body.codeLanguage || 'javascript').trim();
      const projectUrl = normalizeUrl(req.body.project_url || req.body.projectUrl || '');
      const isDraft = req.body.is_draft === true || req.body.is_draft === 'true' ? 1 : 0;

      let extraTags = [];
      if (Array.isArray(req.body.tags)) {
        extraTags = req.body.tags;
      } else if (typeof req.body.tags === 'string' && req.body.tags.trim()) {
        try {
          const parsed = JSON.parse(req.body.tags);
          extraTags = Array.isArray(parsed) ? parsed : req.body.tags.split(',');
        } catch {
          extraTags = req.body.tags.split(',');
        }
      }

      if (!content) {
        return res.status(400).json({ error: 'Post content is required' });
      }
      if (content.length > 10000) {
        return res.status(400).json({ error: 'Post content exceeds 10,000 characters' });
      }

      const image = req.file ? `/uploads/${req.file.filename}` : null;
      const postId = id();

      const tx = db.transaction(() => {
        db.prepare(`
          INSERT INTO posts (id, user_id, title, content, image, code, code_language, project_url, is_draft, tags)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(postId, req.user.id, title, content, image, code, codeLanguage, projectUrl, isDraft, '[]');

        const syncedTags = syncPostHashtags(postId, content, extraTags);
        db.prepare(`UPDATE posts SET tags = ? WHERE id = ?`).run(JSON.stringify(syncedTags), postId);

        if (!isDraft) {
          rep(req.user.id, 5, 'Published a community post', req.user.id);
        }
      });
      tx();

      const created = postForUser(getPost(postId), req.user.id);
      res.status(201).json({ post: created });
    })
  );

  router.put(
    '/posts/:id',
    auth,
    upload.single('image'),
    asyncHandler(async (req, res) => {
      const existing = db.prepare(`SELECT * FROM posts WHERE id = ? AND deleted = 0`).get(req.params.id);
      if (!existing) {
        return res.status(404).json({ error: 'Post not found' });
      }
      if (existing.user_id !== req.user.id && req.user.role !== 'admin') {
        return res.status(403).json({ error: 'Not authorized to edit this post' });
      }

      const title = req.body.title !== undefined ? cleanText(req.body.title).trim() : existing.title || '';
      const content = req.body.content !== undefined ? cleanText(req.body.content).trim() : existing.content;
      const code = req.body.code !== undefined ? cleanText(req.body.code) : existing.code || '';
      const codeLanguage =
        req.body.code_language !== undefined
          ? cleanText(req.body.code_language).trim()
          : existing.code_language || 'javascript';
      const projectUrl =
        req.body.project_url !== undefined ? normalizeUrl(req.body.project_url) : existing.project_url || '';
      const isDraft =
        req.body.is_draft !== undefined
          ? req.body.is_draft === true || req.body.is_draft === 'true'
            ? 1
            : 0
          : existing.is_draft || 0;

      if (!content) {
        return res.status(400).json({ error: 'Post content cannot be empty' });
      }

      const image = req.file ? `/uploads/${req.file.filename}` : existing.image;
      let extraTags = [];
      if (req.body.tags !== undefined) {
        extraTags = Array.isArray(req.body.tags)
          ? req.body.tags
          : String(req.body.tags).split(',');
      } else {
        try {
          extraTags = JSON.parse(existing.tags || '[]');
        } catch {
          extraTags = [];
        }
      }

      db.transaction(() => {
        db.prepare(`
          UPDATE posts
          SET title = ?, content = ?, image = ?, code = ?, code_language = ?, project_url = ?, is_draft = ?, updated_at = CURRENT_TIMESTAMP
          WHERE id = ?
        `).run(title, content, image, code, codeLanguage, projectUrl, isDraft, existing.id);

        const syncedTags = syncPostHashtags(existing.id, content, extraTags);
        db.prepare(`UPDATE posts SET tags = ? WHERE id = ?`).run(JSON.stringify(syncedTags), existing.id);
      })();

      res.json({ post: postForUser(getPost(existing.id), req.user.id) });
    })
  );

  router.delete(
    '/posts/:id',
    auth,
    asyncHandler(async (req, res) => {
      const existing = db.prepare(`SELECT * FROM posts WHERE id = ? AND deleted = 0`).get(req.params.id);
      if (!existing) {
        return res.status(404).json({ error: 'Post not found' });
      }
      if (existing.user_id !== req.user.id && req.user.role !== 'admin') {
        return res.status(403).json({ error: 'Not authorized to delete this post' });
      }

      db.prepare(`UPDATE posts SET deleted = 1, updated_at = CURRENT_TIMESTAMP WHERE id = ?`).run(existing.id);
      res.json({ message: 'Post deleted', id: existing.id });
    })
  );

  router.post(
    '/posts/:id/like',
    auth,
    asyncHandler(async (req, res) => {
      const post = db.prepare(`SELECT * FROM posts WHERE id = ? AND deleted = 0`).get(req.params.id);
      if (!post) return res.status(404).json({ error: 'Post not found' });

      const existing = db
        .prepare(`SELECT id FROM likes WHERE post_id = ? AND user_id = ?`)
        .get(post.id, req.user.id);

      let liked;
      if (existing) {
        db.prepare(`DELETE FROM likes WHERE id = ?`).run(existing.id);
        liked = false;
      } else {
        db.prepare(`INSERT INTO likes (id, user_id, post_id) VALUES (?, ?, ?)`).run(id(), req.user.id, post.id);
        liked = true;
        if (post.user_id !== req.user.id) {
          rep(post.user_id, 2, 'Received a post like', req.user.id);
          notify(post.user_id, 'like', `${req.user.name} liked your post.`);
        }
      }

      const count = db.prepare(`SELECT COUNT(*) AS c FROM likes WHERE post_id = ?`).get(post.id).c;
      res.json({ liked, likes: Number(count) });
    })
  );

  router.post(
    '/posts/:id/bookmark',
    auth,
    asyncHandler(async (req, res) => {
      const post = db.prepare(`SELECT * FROM posts WHERE id = ? AND deleted = 0`).get(req.params.id);
      if (!post) return res.status(404).json({ error: 'Post not found' });

      const existing = db
        .prepare(`SELECT id FROM bookmarks WHERE post_id = ? AND user_id = ?`)
        .get(post.id, req.user.id);

      let bookmarked;
      if (existing) {
        db.prepare(`DELETE FROM bookmarks WHERE id = ?`).run(existing.id);
        bookmarked = false;
      } else {
        db.prepare(`INSERT INTO bookmarks (id, user_id, post_id) VALUES (?, ?, ?)`).run(id(), req.user.id, post.id);
        bookmarked = true;
      }

      const count = db.prepare(`SELECT COUNT(*) AS c FROM bookmarks WHERE post_id = ?`).get(post.id).c;
      res.json({ bookmarked, bookmarks: Number(count) });
    })
  );

  router.post(
    '/posts/:id/share',
    auth,
    asyncHandler(async (req, res) => {
      const post = db.prepare(`SELECT * FROM posts WHERE id = ? AND deleted = 0`).get(req.params.id);
      if (!post) return res.status(404).json({ error: 'Post not found' });

      db.prepare(`UPDATE posts SET share_count = share_count + 1 WHERE id = ?`).run(post.id);
      const updated = db.prepare(`SELECT share_count FROM posts WHERE id = ?`).get(post.id);
      res.json({ share_count: Number(updated.share_count || 0) });
    })
  );

  router.post(
    '/posts/:id/comment',
    auth,
    asyncHandler(async (req, res) => {
      const post = db.prepare(`SELECT * FROM posts WHERE id = ? AND deleted = 0`).get(req.params.id);
      if (!post) return res.status(404).json({ error: 'Post not found' });

      const content = cleanText(req.body.content || '').trim();
      const parentId = cleanText(req.body.parent_id || req.body.parentId || '').trim() || null;
      if (!content) return res.status(400).json({ error: 'Comment content is required' });

      if (parentId) {
        const parent = db.prepare(`SELECT id FROM comments WHERE id = ? AND post_id = ?`).get(parentId, post.id);
        if (!parent) return res.status(404).json({ error: 'Parent comment not found' });
      }

      const cid = id();
      db.prepare(`
        INSERT INTO comments (id, post_id, user_id, content, parent_id)
        VALUES (?, ?, ?, ?, ?)
      `).run(cid, post.id, req.user.id, content, parentId);

      if (post.user_id !== req.user.id) {
        notify(post.user_id, 'comment', `${req.user.name} commented on your post.`);
      }

      const comment = db
        .prepare(`
          SELECT c.*, u.name, u.email
          FROM comments c JOIN users u ON u.id = c.user_id
          WHERE c.id = ?
        `)
        .get(cid);
      res.status(201).json({ comment });
    })
  );

  router.get(
    '/posts/:id/comments',
    optional,
    asyncHandler(async (req, res) => {
      const rows = db
        .prepare(`
          SELECT c.*, u.name, u.email
          FROM comments c
          JOIN users u ON u.id = c.user_id
          WHERE c.post_id = ?
          ORDER BY c.created_at ASC
        `)
        .all(req.params.id);
      res.json({ comments: rows });
    })
  );

  router.delete(
    '/comments/:id',
    auth,
    asyncHandler(async (req, res) => {
      const comment = db.prepare(`SELECT * FROM comments WHERE id = ?`).get(req.params.id);
      if (!comment) return res.status(404).json({ error: 'Comment not found' });
      if (comment.user_id !== req.user.id && req.user.role !== 'admin') {
        return res.status(403).json({ error: 'Not authorized to delete this comment' });
      }
      db.prepare(`DELETE FROM comments WHERE parent_id = ?`).run(comment.id);
      db.prepare(`DELETE FROM comments WHERE id = ?`).run(comment.id);
      res.json({ message: 'Comment deleted' });
    })
  );

  router.post(
    '/posts/:id/report',
    auth,
    asyncHandler(async (req, res) => {
      const post = db.prepare(`SELECT * FROM posts WHERE id = ? AND deleted = 0`).get(req.params.id);
      if (!post) return res.status(404).json({ error: 'Post not found' });

      const reason = cleanText(req.body.reason || '').trim();
      if (!reason || reason.length < 3) {
        return res.status(400).json({ error: 'Please provide a valid report reason' });
      }

      const rid = id();
      db.prepare(`
        INSERT INTO reports (id, post_id, reporter_id, reason, status)
        VALUES (?, ?, ?, ?, 'pending')
      `).run(rid, post.id, req.user.id, reason);

      res.status(201).json({ id: rid, message: 'Report submitted for moderation review' });
    })
  );

  return router;
}

module.exports = { createPostsRouter };
