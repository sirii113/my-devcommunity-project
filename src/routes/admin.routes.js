'use strict';

const express = require('express');
const { asyncHandler } = require('../middleware/errorHandler');

function createAdminRouter(db, helpers, authMiddleware) {
  const router = express.Router();
  const { auth, adminOnly } = authMiddleware;
  const { cleanText, notify, logAdminAction } = helpers;

  router.use('/admin', auth, adminOnly);

  router.get(
    '/admin/reports',
    asyncHandler(async (req, res) => {
      const reports = db
        .prepare(`
          SELECT
            r.*,
            p.content,
            p.image,
            p.deleted,
            reporter.name AS reporter,
            reporter.email AS reporter_email,
            owner.name AS post_owner,
            owner.email AS post_owner_email
          FROM reports r
          JOIN posts p ON p.id = r.post_id
          JOIN users reporter ON reporter.id = r.reporter_id
          JOIN users owner ON owner.id = p.user_id
          ORDER BY r.created_at DESC
        `)
        .all();
      res.json(reports);
    })
  );

  router.patch(
    '/admin/reports/:id',
    asyncHandler(async (req, res) => {
      const report = db.prepare(`SELECT * FROM reports WHERE id = ?`).get(req.params.id);
      if (!report) return res.status(404).json({ error: 'Report not found' });

      const allowedStatuses = ['pending', 'reviewed', 'resolved', 'rejected'];
      const status = cleanText(req.body.status || '').trim().toLowerCase();
      if (!allowedStatuses.includes(status)) {
        return res.status(400).json({ error: 'Invalid report status' });
      }

      db.transaction(() => {
        db.prepare(`UPDATE reports SET status = ? WHERE id = ?`).run(status, report.id);
        logAdminAction(req.user.id, report.post_id, `REPORT_${status.toUpperCase()}`, `Report ${report.id}`);
      })();

      res.json({ message: 'Report status updated', status });
    })
  );

  router.post(
    '/admin/posts/:id/remove',
    asyncHandler(async (req, res) => {
      const post = db.prepare(`SELECT * FROM posts WHERE id = ?`).get(req.params.id);
      if (!post) return res.status(404).json({ error: 'Post not found' });

      db.transaction(() => {
        db.prepare(`UPDATE posts SET deleted = 1, updated_at = CURRENT_TIMESTAMP WHERE id = ?`).run(post.id);
        db.prepare(`UPDATE reports SET status = 'resolved' WHERE post_id = ?`).run(post.id);
        logAdminAction(req.user.id, post.id, 'REMOVE_POST', 'Removed via moderation');
      })();

      notify(post.user_id, 'moderation', 'One of your posts was removed by a moderator.');
      res.json({ message: 'Post removed and reports resolved' });
    })
  );

  router.post(
    '/admin/users/:id/suspend',
    asyncHandler(async (req, res) => {
      if (req.params.id === req.user.id) {
        return res.status(400).json({ error: 'You cannot suspend your own account' });
      }
      const user = db.prepare(`SELECT * FROM users WHERE id = ?`).get(req.params.id);
      if (!user) return res.status(404).json({ error: 'User not found' });

      db.transaction(() => {
        db.prepare(`UPDATE users SET suspended = 1 WHERE id = ?`).run(user.id);
        db.prepare(`UPDATE login_sessions SET revoked = 1 WHERE user_id = ?`).run(user.id);
        logAdminAction(req.user.id, null, 'SUSPEND_USER', `Suspended ${user.email}`);
      })();

      res.json({ message: 'User suspended and active sessions revoked' });
    })
  );

  router.post(
    '/admin/users/:id/unsuspend',
    asyncHandler(async (req, res) => {
      const user = db.prepare(`SELECT * FROM users WHERE id = ?`).get(req.params.id);
      if (!user) return res.status(404).json({ error: 'User not found' });

      db.transaction(() => {
        db.prepare(`UPDATE users SET suspended = 0 WHERE id = ?`).run(user.id);
        logAdminAction(req.user.id, null, 'UNSUSPEND_USER', `Unsuspended ${user.email}`);
      })();

      res.json({ message: 'User unsuspended' });
    })
  );

  router.post(
    '/admin/cleanup-duplicates',
    asyncHandler(async (req, res) => {
      const rows = db
        .prepare(`SELECT id, user_id, content, created_at FROM posts WHERE deleted = 0 ORDER BY created_at ASC`)
        .all();

      const seen = new Set();
      const dupIds = [];
      for (const r of rows) {
        const key = `${r.user_id}:${String(r.content || '').trim().toLowerCase()}`;
        if (seen.has(key)) dupIds.push(r.id);
        else seen.add(key);
      }

      if (dupIds.length > 0) {
        db.transaction(() => {
          const stmt = db.prepare(`UPDATE posts SET deleted = 1 WHERE id = ?`);
          for (const did of dupIds) stmt.run(did);
          logAdminAction(req.user.id, null, 'CLEANUP_DUPLICATES', `Removed ${dupIds.length} duplicate posts`);
        })();
      }

      res.json({ removed: dupIds.length });
    })
  );

  router.get(
    '/admin/users',
    asyncHandler(async (req, res) => {
      const users = db
        .prepare(`
          SELECT id, name, email, phone, reputation, language, role, suspended, created_at
          FROM users
          ORDER BY created_at DESC
        `)
        .all();
      res.json({ users });
    })
  );

  router.get(
    '/admin/stats',
    asyncHandler(async (req, res) => {
      const users = db.prepare(`SELECT COUNT(*) AS c FROM users`).get().c;
      const posts = db.prepare(`SELECT COUNT(*) AS c FROM posts WHERE deleted = 0 AND is_draft = 0`).get().c;
      const pendingReports = db.prepare(`SELECT COUNT(*) AS c FROM reports WHERE status = 'pending'`).get().c;
      const revenue = db
        .prepare(`SELECT COALESCE(SUM(amount), 0) AS total FROM payments WHERE status = 'paid'`)
        .get().total;
      const questions = db.prepare(`SELECT COUNT(*) AS c FROM questions WHERE deleted = 0`).get().c;

      res.json({
        users: Number(users),
        posts: Number(posts),
        pendingReports: Number(pendingReports),
        questions: Number(questions),
        revenue: Number(revenue)
      });
    })
  );

  router.get(
    '/admin/actions',
    asyncHandler(async (req, res) => {
      const actions = db
        .prepare(`
          SELECT a.*, u.name AS admin_name, u.email AS admin_email
          FROM admin_actions a
          JOIN users u ON u.id = a.admin_id
          ORDER BY a.created_at DESC
          LIMIT 100
        `)
        .all();
      res.json({ actions });
    })
  );

  return router;
}

module.exports = { createAdminRouter };
