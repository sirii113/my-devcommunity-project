'use strict';

const express = require('express');
const { asyncHandler } = require('../middleware/errorHandler');

function createUsersRouter(db, helpers, authMiddleware) {
  const router = express.Router();
  const { auth } = authMiddleware;
  const { id, cleanText, normalizeUrl, publicUser, currentPlan, notify } = helpers;

  router.get(
    '/profile/:id',
    auth,
    asyncHandler(async (req, res) => {
      const user = db.prepare(`SELECT * FROM users WHERE id = ?`).get(req.params.id);
      if (!user) return res.status(404).json({ error: 'User not found' });

      const profile =
        db.prepare(`SELECT * FROM user_profiles WHERE user_id = ?`).get(user.id) || {
          user_id: user.id,
          bio: '',
          website: '',
          skills: '[]',
          github_url: '',
          location: '',
          completed: 0
        };

      const followers = db.prepare(`SELECT COUNT(*) AS c FROM follows WHERE following_id = ?`).get(user.id).c;
      const following = db.prepare(`SELECT COUNT(*) AS c FROM follows WHERE follower_id = ?`).get(user.id).c;
      const postsCount = db
        .prepare(`SELECT COUNT(*) AS c FROM posts WHERE user_id = ? AND deleted = 0 AND is_draft = 0`)
        .get(user.id).c;
      const isFollowing = !!db
        .prepare(`SELECT 1 FROM follows WHERE follower_id = ? AND following_id = ?`)
        .get(req.user.id, user.id);

      let parsedSkills = [];
      try {
        parsedSkills = JSON.parse(profile.skills || '[]');
      } catch {
        parsedSkills = [];
      }

      res.json({
        user: publicUser(user),
        profile: {
          ...profile,
          skills: Array.isArray(parsedSkills) ? parsedSkills : []
        },
        plan: currentPlan(user.id),
        stats: {
          followers: Number(followers),
          following: Number(following),
          posts: Number(postsCount)
        },
        isFollowing
      });
    })
  );

  router.put(
    '/profile',
    auth,
    asyncHandler(async (req, res) => {
      const name = req.body.name !== undefined ? cleanText(req.body.name).trim() : req.user.name;
      const bio = cleanText(req.body.bio || '').trim().slice(0, 500);
      const website = normalizeUrl(req.body.website || '');
      const githubUrl = normalizeUrl(req.body.github_url || req.body.githubUrl || '');
      const location = cleanText(req.body.location || '').trim().slice(0, 80);

      let skills = [];
      if (Array.isArray(req.body.skills)) {
        skills = req.body.skills.map(s => cleanText(s).trim()).filter(Boolean).slice(0, 15);
      } else if (typeof req.body.skills === 'string') {
        skills = req.body.skills
          .split(',')
          .map(s => cleanText(s).trim())
          .filter(Boolean)
          .slice(0, 15);
      }

      if (!name || name.length < 2) {
        return res.status(400).json({ error: 'Name must be at least 2 characters' });
      }

      const completed = bio || website || githubUrl || skills.length > 0 ? 1 : 0;

      db.transaction(() => {
        db.prepare(`UPDATE users SET name = ? WHERE id = ?`).run(name, req.user.id);
        db.prepare(`
          INSERT INTO user_profiles (user_id, bio, website, completed, skills, github_url, location, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
          ON CONFLICT(user_id) DO UPDATE SET
            bio = excluded.bio,
            website = excluded.website,
            completed = excluded.completed,
            skills = excluded.skills,
            github_url = excluded.github_url,
            location = excluded.location,
            updated_at = CURRENT_TIMESTAMP
        `).run(req.user.id, bio, website, completed, JSON.stringify(skills), githubUrl, location);
      })();

      const updatedUser = db.prepare(`SELECT * FROM users WHERE id = ?`).get(req.user.id);
      res.json({
        user: publicUser(updatedUser),
        profile: {
          user_id: req.user.id,
          bio,
          website,
          github_url: githubUrl,
          location,
          skills,
          completed
        }
      });
    })
  );

  router.post(
    '/users/:id/follow',
    auth,
    asyncHandler(async (req, res) => {
      const targetId = req.params.id;
      if (targetId === req.user.id) {
        return res.status(400).json({ error: 'You cannot follow yourself' });
      }
      const target = db.prepare(`SELECT id, name FROM users WHERE id = ?`).get(targetId);
      if (!target) return res.status(404).json({ error: 'User not found' });

      const existing = db
        .prepare(`SELECT id FROM follows WHERE follower_id = ? AND following_id = ?`)
        .get(req.user.id, targetId);

      let following;
      if (existing) {
        db.prepare(`DELETE FROM follows WHERE id = ?`).run(existing.id);
        following = false;
      } else {
        db.prepare(`INSERT INTO follows (id, follower_id, following_id) VALUES (?, ?, ?)`).run(
          id(),
          req.user.id,
          targetId
        );
        following = true;
        notify(targetId, 'follow', `${req.user.name} started following you.`);
      }

      const followersCount = db
        .prepare(`SELECT COUNT(*) AS c FROM follows WHERE following_id = ?`)
        .get(targetId).c;

      res.json({ following, followers: Number(followersCount) });
    })
  );

  router.get(
    '/users/:id/followers',
    auth,
    asyncHandler(async (req, res) => {
      const rows = db
        .prepare(`
          SELECT u.id, u.name, u.email, u.reputation
          FROM follows f JOIN users u ON u.id = f.follower_id
          WHERE f.following_id = ?
        `)
        .all(req.params.id);
      res.json({ followers: rows });
    })
  );

  router.get(
    '/users/:id/following',
    auth,
    asyncHandler(async (req, res) => {
      const rows = db
        .prepare(`
          SELECT u.id, u.name, u.email, u.reputation
          FROM follows f JOIN users u ON u.id = f.following_id
          WHERE f.follower_id = ?
        `)
        .all(req.params.id);
      res.json({ following: rows });
    })
  );

  router.get(
    '/users/:id/follow-status',
    auth,
    asyncHandler(async (req, res) => {
      const exists = db
        .prepare(`SELECT 1 FROM follows WHERE follower_id = ? AND following_id = ?`)
        .get(req.user.id, req.params.id);
      res.json({ following: !!exists });
    })
  );

  // Security & session management
  router.get(
    '/security/sessions',
    auth,
    asyncHandler(async (req, res) => {
      const rows = db
        .prepare(`
          SELECT id, device, browser, os, ip, location, created_at, last_seen, revoked
          FROM login_sessions
          WHERE user_id = ? AND revoked = 0
          ORDER BY last_seen DESC
        `)
        .all(req.user.id)
        .map(s => ({ ...s, current: s.id === req.session.id }));
      res.json({ sessions: rows });
    })
  );

  router.delete(
    '/security/sessions/:id',
    auth,
    asyncHandler(async (req, res) => {
      const result = db
        .prepare(`UPDATE login_sessions SET revoked = 1 WHERE id = ? AND user_id = ?`)
        .run(req.params.id, req.user.id);
      if (result.changes === 0) {
        return res.status(404).json({ error: 'Session not found' });
      }
      res.json({ message: 'Session revoked' });
    })
  );

  router.get(
    '/security/trusted-devices',
    auth,
    asyncHandler(async (req, res) => {
      const rows = db
        .prepare(`
          SELECT id, device, created_at
          FROM trusted_devices
          WHERE user_id = ?
          ORDER BY created_at DESC
        `)
        .all(req.user.id);
      res.json({ devices: rows });
    })
  );

  router.post(
    '/auth/trusted-devices/:id/revoke',
    auth,
    asyncHandler(async (req, res) => {
      const result = db
        .prepare(`DELETE FROM trusted_devices WHERE id = ? AND user_id = ?`)
        .run(req.params.id, req.user.id);
      if (result.changes === 0) {
        return res.status(404).json({ error: 'Trusted device not found' });
      }
      res.json({ message: 'Trusted device revoked' });
    })
  );

  router.get(
    '/security/activity',
    auth,
    asyncHandler(async (req, res) => {
      const rows = db
        .prepare(`
          SELECT id, device, browser, os, ip, location, created_at
          FROM login_activity
          WHERE user_id = ?
          ORDER BY created_at DESC
          LIMIT 30
        `)
        .all(req.user.id);
      res.json({ activity: rows });
    })
  );

  return router;
}

module.exports = { createUsersRouter };
