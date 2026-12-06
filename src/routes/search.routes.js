'use strict';

const express = require('express');
const { asyncHandler } = require('../middleware/errorHandler');

function createSearchRouter(db, helpers, authMiddleware) {
  const router = express.Router();
  const { auth } = authMiddleware;
  const { cleanText } = helpers;

  router.get(
    '/search',
    auth,
    asyncHandler(async (req, res) => {
      const q = cleanText(req.query.q || '').trim();
      const skill = cleanText(req.query.skill || '').trim();
      const tag = cleanText(req.query.tag || '').trim().toLowerCase().replace(/^#/, '');

      if (!q && !skill && !tag) {
        return res.json({ posts: [], users: [], questions: [] });
      }

      const likeQ = `%${q}%`;
      let posts = [];
      if (q || tag) {
        posts = db
          .prepare(`
            SELECT p.*, u.name, u.email,
              (SELECT COUNT(*) FROM likes WHERE post_id = p.id) AS likes,
              (SELECT COUNT(*) FROM comments WHERE post_id = p.id) AS comments
            FROM posts p
            JOIN users u ON u.id = p.user_id
            WHERE p.deleted = 0 AND p.is_draft = 0
              AND (? = '' OR p.content LIKE ? OR p.title LIKE ? OR p.code LIKE ? OR p.tags LIKE ?)
              AND (? = '' OR LOWER(p.tags) LIKE ?)
            ORDER BY p.created_at DESC
            LIMIT 40
          `)
          .all(q, likeQ, likeQ, likeQ, likeQ, tag, `%${tag}%`);
      }

      const users = db
        .prepare(`
          SELECT u.id, u.name, u.email, u.reputation, u.role, up.skills, up.github_url, up.location
          FROM users u
          LEFT JOIN user_profiles up ON up.user_id = u.id
          WHERE u.suspended = 0
            AND (? = '' OR u.name LIKE ? OR u.email LIKE ? OR up.skills LIKE ?)
            AND (? = '' OR LOWER(COALESCE(up.skills, '')) LIKE ?)
          ORDER BY u.reputation DESC, u.name ASC
          LIMIT 30
        `)
        .all(q, likeQ, likeQ, likeQ, skill, `%${skill.toLowerCase()}%`);

      const questions = q
        ? db
            .prepare(`
              SELECT q.*, u.name
              FROM questions q
              JOIN users u ON u.id = q.user_id
              WHERE q.deleted = 0 AND (q.title LIKE ? OR q.body LIKE ?)
              ORDER BY q.created_at DESC
              LIMIT 25
            `)
            .all(likeQ, likeQ)
        : [];

      res.json({ posts, users, questions });
    })
  );

  return router;
}

module.exports = { createSearchRouter };
