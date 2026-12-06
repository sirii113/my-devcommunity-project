'use strict';

const express = require('express');
const { asyncHandler } = require('../middleware/errorHandler');

function createReputationRouter(db, helpers, authMiddleware) {
  const router = express.Router();
  const { auth } = authMiddleware;
  const { id, cleanText, notify, rep } = helpers;

  router.post(
    '/reputation/transfer',
    auth,
    asyncHandler(async (req, res) => {
      const receiverId = cleanText(req.body.receiverId || req.body.receiver_id || '').trim();
      const points = Math.floor(Number(req.body.points || 0));
      const reason = cleanText(req.body.reason || 'Community appreciation').trim().slice(0, 200);

      if (!receiverId || points <= 0 || points > 100) {
        return res.status(400).json({ error: 'Valid receiverId and points (1-100) are required' });
      }
      if (receiverId === req.user.id) {
        return res.status(400).json({ error: 'Cannot transfer reputation to yourself' });
      }
      if (Number(req.user.reputation || 0) < points) {
        return res.status(400).json({ error: 'Insufficient reputation points' });
      }

      const receiver = db.prepare(`SELECT id, name FROM users WHERE id = ?`).get(receiverId);
      if (!receiver) return res.status(404).json({ error: 'Recipient user not found' });

      db.transaction(() => {
        rep(req.user.id, -points, `Transferred ${points} pts to ${receiver.name}: ${reason}`, req.user.id);
        rep(receiver.id, points, `Received ${points} pts from ${req.user.name}: ${reason}`, req.user.id);
        db.prepare(`
          INSERT INTO reputation_transfers (id, sender_id, receiver_id, points, reason)
          VALUES (?, ?, ?, ?, ?)
        `).run(id(), req.user.id, receiver.id, points, reason);
      })();

      notify(receiver.id, 'reputation', `${req.user.name} awarded you ${points} reputation points!`);
      res.json({ message: 'Reputation transferred successfully' });
    })
  );

  router.get(
    '/reputation/history/:id',
    auth,
    asyncHandler(async (req, res) => {
      const logs = db
        .prepare(`SELECT * FROM reputation_logs WHERE user_id = ? ORDER BY created_at DESC LIMIT 50`)
        .all(req.params.id);
      res.json({ logs });
    })
  );

  router.get(
    '/reputation/transfers',
    auth,
    asyncHandler(async (req, res) => {
      const transfers = db
        .prepare(`
          SELECT rt.*, s.name AS sender_name, r.name AS receiver_name
          FROM reputation_transfers rt
          JOIN users s ON s.id = rt.sender_id
          JOIN users r ON r.id = rt.receiver_id
          WHERE rt.sender_id = ? OR rt.receiver_id = ?
          ORDER BY rt.created_at DESC
          LIMIT 50
        `)
        .all(req.user.id, req.user.id);
      res.json({ transfers });
    })
  );

  router.get(
    '/reputation/privileges',
    auth,
    asyncHandler(async (req, res) => {
      const score = Number(req.user.reputation || 0);
      const tiers = [
        { name: 'Contributor', min: 0, unlocked: score >= 0 },
        { name: 'Trusted Reviewer', min: 50, unlocked: score >= 50 },
        { name: 'Mentor', min: 200, unlocked: score >= 200 },
        { name: 'Community Steward', min: 500, unlocked: score >= 500 }
      ];
      res.json({ reputation: score, privileges: tiers });
    })
  );

  router.post(
    '/targets/:type/:id/vote',
    auth,
    asyncHandler(async (req, res) => {
      const targetType = cleanText(req.params.type).toLowerCase();
      const targetId = cleanText(req.params.id);
      const value = Number(req.body.value) >= 0 ? 1 : -1;

      if (!['question', 'answer'].includes(targetType)) {
        return res.status(400).json({ error: 'Invalid vote target type' });
      }

      const table = targetType === 'question' ? 'questions' : 'answers';
      const target = db.prepare(`SELECT * FROM ${table} WHERE id = ? AND deleted = 0`).get(targetId);
      if (!target) return res.status(404).json({ error: `${targetType} not found` });

      const existing = db
        .prepare(`SELECT * FROM votes WHERE user_id = ? AND target_type = ? AND target_id = ?`)
        .get(req.user.id, targetType, targetId);

      db.transaction(() => {
        if (existing) {
          if (existing.value === value) {
            db.prepare(`DELETE FROM votes WHERE id = ?`).run(existing.id);
          } else {
            db.prepare(`UPDATE votes SET value = ? WHERE id = ?`).run(value, existing.id);
          }
        } else {
          db.prepare(`
            INSERT INTO votes (id, user_id, target_type, target_id, value)
            VALUES (?, ?, ?, ?, ?)
          `).run(id(), req.user.id, targetType, targetId, value);
          if (target.user_id !== req.user.id && value === 1) {
            rep(target.user_id, 5, `Upvoted ${targetType}`, req.user.id);
          }
        }
      })();

      const score = db
        .prepare(`SELECT COALESCE(SUM(value), 0) AS s FROM votes WHERE target_type = ? AND target_id = ?`)
        .get(targetType, targetId).s;
      res.json({ score: Number(score) });
    })
  );

  return router;
}

module.exports = { createReputationRouter };
