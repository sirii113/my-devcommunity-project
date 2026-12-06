'use strict';

const express = require('express');
const crypto = require('crypto');
const env = require('../config/env');
const { createRateLimiter } = require('../middleware/rateLimit');
const { asyncHandler } = require('../middleware/errorHandler');
const { sendMail } = require('../utils/mailer');

const SUPPORTED_LANGUAGES = new Set(['en', 'es', 'fr', 'de', 'hi', 'ja']);

function createLanguageRouter(db, helpers, authMiddleware) {
  const router = express.Router();
  const { auth } = authMiddleware;
  const { id, cleanText, publicUser } = helpers;

  const langLimiter = createRateLimiter({
    windowMs: 10 * 60 * 1000,
    max: 10,
    keyPrefix: 'lang_otp',
    message: 'Too many language verification requests.'
  });

  router.post(
    '/language/request',
    auth,
    langLimiter,
    asyncHandler(async (req, res) => {
      const language = cleanText(req.body.language || '').trim().toLowerCase();
      if (!SUPPORTED_LANGUAGES.has(language)) {
        return res.status(400).json({ error: 'Unsupported language code' });
      }

      const code = String(crypto.randomInt(100000, 999999));
      const expiresAt = new Date(Date.now() + 5 * 60 * 1000).toISOString();

      db.prepare(`
        UPDATE otp_requests SET used = 1 WHERE user_id = ? AND purpose LIKE 'language:%' AND used = 0
      `).run(req.user.id);

      db.prepare(`
        INSERT INTO otp_requests (id, user_id, channel, code, purpose, used, attempts, expires_at)
        VALUES (?, ?, 'email', ?, ?, 0, 0, ?)
      `).run(id(), req.user.id, code, `language:${language}`, expiresAt);

      await sendMail(
        req.user.email,
        'DevCommunity Language Change Verification',
        `Your verification code to switch language to ${language.toUpperCase()} is: ${code}`
      );

      res.json({
        message: 'Verification OTP sent to your email.',
        demoOtp: env.IS_PROD ? undefined : code
      });
    })
  );

  router.post(
    '/language/verify',
    auth,
    langLimiter,
    asyncHandler(async (req, res) => {
      const otp = cleanText(req.body.otp || '').trim();
      const language = cleanText(req.body.language || '').trim().toLowerCase();
      if (!otp || !SUPPORTED_LANGUAGES.has(language)) {
        return res.status(400).json({ error: 'Valid OTP and language code are required' });
      }

      const record = db
        .prepare(`
          SELECT * FROM otp_requests
          WHERE user_id = ? AND purpose = ? AND used = 0
          ORDER BY created_at DESC LIMIT 1
        `)
        .get(req.user.id, `language:${language}`);

      if (!record) return res.status(400).json({ error: 'No active language OTP found' });
      if (Number(record.attempts || 0) >= 5) {
        db.prepare(`UPDATE otp_requests SET used = 1 WHERE id = ?`).run(record.id);
        return res.status(429).json({ error: 'Maximum OTP attempts exceeded' });
      }
      if (record.expires_at && new Date(record.expires_at).getTime() < Date.now()) {
        db.prepare(`UPDATE otp_requests SET used = 1 WHERE id = ?`).run(record.id);
        return res.status(400).json({ error: 'OTP has expired' });
      }

      const matches =
        record.code.length === otp.length &&
        crypto.timingSafeEqual(Buffer.from(record.code), Buffer.from(otp));

      if (!matches) {
        db.prepare(`UPDATE otp_requests SET attempts = attempts + 1 WHERE id = ?`).run(record.id);
        return res.status(400).json({ error: 'Invalid OTP code' });
      }

      db.transaction(() => {
        db.prepare(`UPDATE otp_requests SET used = 1 WHERE id = ?`).run(record.id);
        db.prepare(`UPDATE users SET language = ? WHERE id = ?`).run(language, req.user.id);
      })();

      const updated = db.prepare(`SELECT * FROM users WHERE id = ?`).get(req.user.id);
      res.json({ message: 'Language updated', user: publicUser(updated) });
    })
  );

  return router;
}

module.exports = { createLanguageRouter };
