'use strict';

const express = require('express');
const { asyncHandler } = require('../middleware/errorHandler');

function createQuestionsRouter(db, helpers, authMiddleware) {
  const router = express.Router();
  const { auth, optional } = authMiddleware;
  const { id, cleanText, currentPlan, notify, rep } = helpers;

  router.post(
    '/questions',
    auth,
    asyncHandler(async (req, res) => {
      const title = cleanText(req.body.title || '').trim();
      const body = cleanText(req.body.body || '').trim();
      if (!title || title.length < 5) {
        return res.status(400).json({ error: 'Question title must be at least 5 characters' });
      }
      if (!body || body.length < 10) {
        return res.status(400).json({ error: 'Question body must be at least 10 characters' });
      }

      const plan = currentPlan(req.user.id);
      const limit = Number(plan?.question_limit ?? 1);
      if (limit > 0) {
        const today = new Date().toISOString().slice(0, 10);
        const count = db
          .prepare(`SELECT COUNT(*) AS c FROM questions WHERE user_id = ? AND date(created_at) = ? AND deleted = 0`)
          .get(req.user.id, today).c;
        if (count >= limit) {
          return res.status(403).json({
            error: `Daily question limit (${limit}) reached for your ${plan?.name || 'Free'} plan.`
          });
        }
      }

      const qid = id();
      db.prepare(`INSERT INTO questions (id, user_id, title, body, deleted) VALUES (?, ?, ?, ?, 0)`).run(
        qid,
        req.user.id,
        title,
        body
      );
      rep(req.user.id, 2, 'Asked a community question', req.user.id);

      const question = db
        .prepare(`SELECT q.*, u.name, u.email FROM questions q JOIN users u ON u.id = q.user_id WHERE q.id = ?`)
        .get(qid);
      res.status(201).json({ question });
    })
  );

  router.get(
    '/questions',
    optional,
    asyncHandler(async (req, res) => {
      const page = Math.max(1, Number(req.query.page) || 1);
      const limit = Math.min(50, Math.max(1, Number(req.query.limit) || 20));
      const offset = (page - 1) * limit;

      const rows = db
        .prepare(`
          SELECT
            q.*,
            u.name,
            u.email,
            (SELECT COUNT(*) FROM answers a WHERE a.question_id = q.id AND a.deleted = 0) AS answers_count,
            COALESCE((SELECT SUM(v.value) FROM votes v WHERE v.target_type = 'question' AND v.target_id = q.id), 0) AS score
          FROM questions q
          JOIN users u ON u.id = q.user_id
          WHERE q.deleted = 0
          ORDER BY q.created_at DESC
          LIMIT ? OFFSET ?
        `)
        .all(limit, offset);

      res.json({ questions: rows, page, limit });
    })
  );

  router.get(
    '/questions/:id',
    optional,
    asyncHandler(async (req, res) => {
      const question = db
        .prepare(`
          SELECT
            q.*,
            u.name,
            u.email,
            COALESCE((SELECT SUM(v.value) FROM votes v WHERE v.target_type = 'question' AND v.target_id = q.id), 0) AS score
          FROM questions q
          JOIN users u ON u.id = q.user_id
          WHERE q.id = ? AND q.deleted = 0
        `)
        .get(req.params.id);

      if (!question) return res.status(404).json({ error: 'Question not found' });

      const answers = db
        .prepare(`
          SELECT
            a.*,
            u.name,
            u.email,
            COALESCE((SELECT SUM(v.value) FROM votes v WHERE v.target_type = 'answer' AND v.target_id = a.id), 0) AS score
          FROM answers a
          JOIN users u ON u.id = a.user_id
          WHERE a.question_id = ? AND a.deleted = 0
          ORDER BY a.accepted DESC, score DESC, a.created_at ASC
        `)
        .all(question.id);

      res.json({ question, answers });
    })
  );

  router.post(
    '/answers',
    auth,
    asyncHandler(async (req, res) => {
      const questionId = cleanText(req.body.questionId || req.body.question_id || '').trim();
      const body = cleanText(req.body.body || '').trim();
      if (!questionId || !body) {
        return res.status(400).json({ error: 'questionId and answer body are required' });
      }

      const question = db.prepare(`SELECT * FROM questions WHERE id = ? AND deleted = 0`).get(questionId);
      if (!question) return res.status(404).json({ error: 'Question not found' });

      const aid = id();
      db.prepare(`INSERT INTO answers (id, question_id, user_id, body, accepted, deleted) VALUES (?, ?, ?, ?, 0, 0)`).run(
        aid,
        question.id,
        req.user.id,
        body
      );

      if (question.user_id !== req.user.id) {
        notify(question.user_id, 'answer', `${req.user.name} answered your question "${question.title}".`);
      }

      const answer = db
        .prepare(`SELECT a.*, u.name, u.email FROM answers a JOIN users u ON u.id = a.user_id WHERE a.id = ?`)
        .get(aid);
      res.status(201).json({ answer });
    })
  );

  router.post(
    '/answers/:id/accept',
    auth,
    asyncHandler(async (req, res) => {
      const answer = db.prepare(`SELECT * FROM answers WHERE id = ? AND deleted = 0`).get(req.params.id);
      if (!answer) return res.status(404).json({ error: 'Answer not found' });

      const question = db.prepare(`SELECT * FROM questions WHERE id = ? AND deleted = 0`).get(answer.question_id);
      if (!question) return res.status(404).json({ error: 'Question not found' });

      if (question.user_id !== req.user.id && req.user.role !== 'admin') {
        return res.status(403).json({ error: 'Only the question author can accept an answer' });
      }

      db.transaction(() => {
        db.prepare(`UPDATE answers SET accepted = 0 WHERE question_id = ?`).run(question.id);
        db.prepare(`UPDATE answers SET accepted = 1 WHERE id = ?`).run(answer.id);
        if (answer.user_id !== req.user.id) {
          rep(answer.user_id, 15, 'Answer accepted', req.user.id);
          notify(answer.user_id, 'accepted_answer', 'Your answer was marked as accepted! (+15 rep)');
        }
      })();

      res.json({ message: 'Answer accepted', answerId: answer.id });
    })
  );

  router.delete(
    '/answers/:id',
    auth,
    asyncHandler(async (req, res) => {
      const answer = db.prepare(`SELECT * FROM answers WHERE id = ? AND deleted = 0`).get(req.params.id);
      if (!answer) return res.status(404).json({ error: 'Answer not found' });
      if (answer.user_id !== req.user.id && req.user.role !== 'admin') {
        return res.status(403).json({ error: 'Not authorized to delete this answer' });
      }
      db.prepare(`UPDATE answers SET deleted = 1 WHERE id = ?`).run(answer.id);
      res.json({ message: 'Answer deleted' });
    })
  );

  return router;
}

module.exports = { createQuestionsRouter };
