'use strict';

const express = require('express');
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const env = require('../config/env');
const { issueToken, setAuthCookie } = require('../middleware/auth');
const { createRateLimiter } = require('../middleware/rateLimit');
const { asyncHandler } = require('../middleware/errorHandler');
const { sendMail } = require('../utils/mailer');
const logger = require('../utils/logger');

function createAuthRouter(db, helpers, authMiddleware) {
  const router = express.Router();
  const { auth } = authMiddleware;
  const {
    id,
    cleanText,
    sessionHash,
    deviceKey,
    parseDevice,
    publicUser,
    currentPlan,
    notify
  } = helpers;

  const authLimiter = createRateLimiter({
    windowMs: 15 * 60 * 1000,
    max: 25,
    keyPrefix: 'auth',
    message: 'Too many authentication attempts. Please wait 15 minutes.'
  });

  const otpLimiter = createRateLimiter({
    windowMs: 10 * 60 * 1000,
    max: 10,
    keyPrefix: 'otp',
    message: 'Too many OTP verification attempts. Please try again later.'
  });

  function createSessionAndCookie(req, res, user, meta = {}) {
    const info = parseDevice(req);
    const device = cleanText(meta.device || info.device);
    const browser = cleanText(meta.browser || info.browser);
    const os = cleanText(meta.os || info.os);
    const ip = cleanText(meta.ip || info.ip);
    const location = cleanText(meta.location || info.location);

    const token = issueToken(user);
    setAuthCookie(res, token);

    db.prepare(`
      INSERT INTO login_sessions
      (id, user_id, token_hash, device, browser, os, ip, location, revoked)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0)
    `).run(id(), user.id, sessionHash(token), device, browser, os, ip, location);

    db.prepare(`
      INSERT INTO login_activity
      (id, user_id, device, browser, os, ip, location)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(id(), user.id, device, browser, os, ip, location);

    return { token, device, browser, os, ip };
  }

  router.post(
    '/register',
    authLimiter,
    asyncHandler(async (req, res) => {
      const name = cleanText(req.body.name).trim();
      const email = cleanText(req.body.email).trim().toLowerCase();
      const phone = cleanText(req.body.phone).trim();
      const password = String(req.body.password || '');

      if (!name || !email || !password) {
        return res.status(400).json({ error: 'Name, email and password are required' });
      }
      if (name.length < 2 || name.length > 80) {
        return res.status(400).json({ error: 'Name must be between 2 and 80 characters' });
      }
      if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        return res.status(400).json({ error: 'Invalid email address' });
      }
      if (password.length < 8) {
        return res.status(400).json({ error: 'Password must contain at least 8 characters' });
      }

      const existingEmail = db.prepare(`SELECT id FROM users WHERE email = ?`).get(email);
      if (existingEmail) {
        return res.status(409).json({ error: 'Email is already registered' });
      }

      if (phone) {
        const existingPhone = db.prepare(`SELECT id FROM users WHERE phone = ?`).get(phone);
        if (existingPhone) {
          return res.status(409).json({ error: 'Phone number is already registered' });
        }
      }

      const userId = id();
      const passwordHash = await bcrypt.hash(password, 12);
      const info = parseDevice(req);

      const tx = db.transaction(() => {
        db.prepare(`
          INSERT INTO users (id, name, email, phone, password_hash, reputation, language, role, suspended)
          VALUES (?, ?, ?, ?, ?, 0, 'en', 'user', 0)
        `).run(userId, name, email, phone || null, passwordHash);

        db.prepare(`
          INSERT INTO user_profiles (user_id, bio, website, completed, skills, github_url, location)
          VALUES (?, '', '', 0, '[]', '', '')
        `).run(userId);

        db.prepare(`
          INSERT INTO subscriptions (id, user_id, plan_id, status)
          VALUES (?, ?, 'free', 'active')
        `).run(id(), userId);

        db.prepare(`
          INSERT OR IGNORE INTO trusted_devices (id, user_id, device_key, device)
          VALUES (?, ?, ?, ?)
        `).run(id(), userId, deviceKey(info.device, info.browser, info.os), info.device);
      });
      tx();

      const user = db.prepare(`SELECT * FROM users WHERE id = ?`).get(userId);
      createSessionAndCookie(req, res, user, info);
      notify(user.id, 'welcome', 'Welcome to DevCommunity! Your account is ready.');
      logger.info('User registered', { userId: user.id });

      res.status(201).json({
        user: publicUser(user),
        plan: currentPlan(user.id)
      });
    })
  );

  router.post(
    '/login',
    authLimiter,
    asyncHandler(async (req, res) => {
      const email = cleanText(req.body.email).trim().toLowerCase();
      const password = String(req.body.password || '');

      if (!email || !password) {
        return res.status(400).json({ error: 'Email and password are required' });
      }

      const user = db.prepare(`SELECT * FROM users WHERE email = ?`).get(email);
      if (!user || !(await bcrypt.compare(password, user.password_hash))) {
        return res.status(401).json({ error: 'Invalid credentials' });
      }
      if (user.suspended) {
        return res.status(403).json({ error: 'Account suspended' });
      }

      const info = parseDevice(req);
      const device = cleanText(req.body.device || info.device);
      const browser = cleanText(req.body.browser || info.browser);
      const os = cleanText(req.body.os || info.os);
      const location = cleanText(req.body.location || info.location);
      const key = deviceKey(device, browser, os);

      const trusted = db
        .prepare(`SELECT id FROM trusted_devices WHERE user_id = ? AND device_key = ?`)
        .get(user.id, key);

      const requiresOtp = Boolean(req.body.requireOtp) && !trusted;
      if (requiresOtp) {
        const recentOtp = db
          .prepare(`
            SELECT created_at FROM otp_requests
            WHERE user_id = ? AND purpose = 'login' AND used = 0
            ORDER BY created_at DESC LIMIT 1
          `)
          .get(user.id);

        if (recentOtp) {
          const ageMs = Date.now() - new Date(recentOtp.created_at + 'Z').getTime();
          if (ageMs < 60 * 1000) {
            return res.status(429).json({ error: 'Please wait 60 seconds before requesting another OTP.' });
          }
        }

        const otpCode = String(crypto.randomInt(100000, 999999));
        const expiresAt = new Date(Date.now() + 5 * 60 * 1000).toISOString();
        db.prepare(`
          UPDATE otp_requests SET used = 1 WHERE user_id = ? AND purpose = 'login' AND used = 0
        `).run(user.id);

        db.prepare(`
          INSERT INTO otp_requests (id, user_id, channel, code, purpose, used, attempts, expires_at)
          VALUES (?, ?, 'email', ?, 'login', 0, 0, ?)
        `).run(id(), user.id, otpCode, expiresAt);

        await sendMail(
          user.email,
          'DevCommunity Login Verification Code',
          `Your one-time verification code is: ${otpCode}\n\nThis code expires in 5 minutes.`
        );

        return res.json({
          requiresOtp: true,
          message: 'Verification OTP sent to your registered email.',
          demoOtp: env.IS_PROD ? undefined : otpCode
        });
      }

      if (!trusted) {
        db.prepare(`
          INSERT OR IGNORE INTO trusted_devices (id, user_id, device_key, device)
          VALUES (?, ?, ?, ?)
        `).run(id(), user.id, key, device);
      }

      createSessionAndCookie(req, res, user, { device, browser, os, ip: info.ip, location });
      notify(user.id, 'login', `Successful login from ${device} (${browser})`);

      res.json({
        user: publicUser(user),
        plan: currentPlan(user.id)
      });
    })
  );

  router.post(
    '/login/verify',
    otpLimiter,
    asyncHandler(async (req, res) => {
      const email = cleanText(req.body.email).trim().toLowerCase();
      const password = String(req.body.password || '');
      const otp = cleanText(req.body.otp).trim();

      if (!email || !password || !otp) {
        return res.status(400).json({ error: 'Email, password, and OTP are required' });
      }

      const user = db.prepare(`SELECT * FROM users WHERE email = ?`).get(email);
      if (!user || !(await bcrypt.compare(password, user.password_hash))) {
        return res.status(401).json({ error: 'Invalid credentials' });
      }
      if (user.suspended) {
        return res.status(403).json({ error: 'Account suspended' });
      }

      const record = db
        .prepare(`
          SELECT * FROM otp_requests
          WHERE user_id = ? AND purpose = 'login' AND used = 0
          ORDER BY created_at DESC LIMIT 1
        `)
        .get(user.id);

      if (!record) {
        return res.status(400).json({ error: 'No active OTP found. Please request a new code.' });
      }
      if (Number(record.attempts || 0) >= 5) {
        db.prepare(`UPDATE otp_requests SET used = 1 WHERE id = ?`).run(record.id);
        return res.status(429).json({ error: 'Maximum OTP attempts exceeded. Please sign in again.' });
      }
      if (record.expires_at && new Date(record.expires_at).getTime() < Date.now()) {
        db.prepare(`UPDATE otp_requests SET used = 1 WHERE id = ?`).run(record.id);
        return res.status(400).json({ error: 'OTP has expired. Please sign in again.' });
      }

      const codeMatches =
        record.code.length === otp.length &&
        crypto.timingSafeEqual(Buffer.from(record.code), Buffer.from(otp));

      if (!codeMatches) {
        db.prepare(`UPDATE otp_requests SET attempts = attempts + 1 WHERE id = ?`).run(record.id);
        return res.status(400).json({ error: 'Invalid OTP code' });
      }

      const info = parseDevice(req);
      const device = cleanText(req.body.device || info.device);
      const browser = cleanText(req.body.browser || info.browser);
      const os = cleanText(req.body.os || info.os);
      const location = cleanText(req.body.location || info.location);
      const key = deviceKey(device, browser, os);

      db.transaction(() => {
        db.prepare(`UPDATE otp_requests SET used = 1 WHERE id = ?`).run(record.id);
        db.prepare(`
          INSERT OR IGNORE INTO trusted_devices (id, user_id, device_key, device)
          VALUES (?, ?, ?, ?)
        `).run(id(), user.id, key, device);
      })();

      createSessionAndCookie(req, res, user, { device, browser, os, ip: info.ip, location });
      notify(user.id, 'login', `Verified login from ${device} (${browser})`);

      res.json({
        user: publicUser(user),
        plan: currentPlan(user.id)
      });
    })
  );

  router.post(
    '/logout',
    auth,
    asyncHandler(async (req, res) => {
      db.prepare(`UPDATE login_sessions SET revoked = 1 WHERE id = ?`).run(req.session.id);
      res.clearCookie('token', { path: '/' });
      res.json({ message: 'Logged out successfully' });
    })
  );

  router.get(
    '/me',
    auth,
    asyncHandler(async (req, res) => {
      const profile =
        db.prepare(`SELECT * FROM user_profiles WHERE user_id = ?`).get(req.user.id) || {
          bio: '',
          website: '',
          skills: '[]',
          github_url: '',
          location: '',
          completed: 0
        };
      res.json({
        user: publicUser(req.user),
        plan: currentPlan(req.user.id),
        profile: {
          ...profile,
          skills: (() => {
            try {
              return JSON.parse(profile.skills || '[]');
            } catch {
              return [];
            }
          })()
        }
      });
    })
  );

  router.post(
    '/forgot/request',
    authLimiter,
    asyncHandler(async (req, res) => {
      const email = cleanText(req.body.email).trim().toLowerCase();
      const phone = cleanText(req.body.phone).trim();
      if (!email && !phone) {
        return res.status(400).json({ error: 'Email or phone is required' });
      }

      const user = email
        ? db.prepare(`SELECT * FROM users WHERE email = ?`).get(email)
        : db.prepare(`SELECT * FROM users WHERE phone = ?`).get(phone);

      if (!user) {
        return res.status(404).json({ error: 'User not found' });
      }
      if (user.suspended) {
        return res.status(403).json({ error: 'Account suspended' });
      }

      const today = new Date().toISOString().slice(0, 10);
      const exists = db
        .prepare(`SELECT id FROM password_reset_requests WHERE user_id = ? AND date(created_at) = ?`)
        .get(user.id, today);

      if (exists) {
        return res.status(429).json({ error: 'You can use this option only one time per day.' });
      }

      const token = crypto.randomBytes(24).toString('hex');
      const expiresAt = new Date(Date.now() + 30 * 60 * 1000).toISOString();

      db.transaction(() => {
        db.prepare(`INSERT INTO password_reset_requests (id, user_id) VALUES (?, ?)`).run(id(), user.id);
        db.prepare(`
          INSERT INTO reset_tokens (id, user_id, token, expires_at, used)
          VALUES (?, ?, ?, ?, 0)
        `).run(id(), user.id, token, expiresAt);
      })();

      await sendMail(
        user.email,
        'DevCommunity Password Reset',
        `Use this reset token within 30 minutes to reset your password:\n\n${token}`
      );

      res.json({
        message: 'Password reset instructions sent.',
        resetToken: env.IS_PROD ? undefined : token
      });
    })
  );

  router.post(
    '/forgot/reset',
    authLimiter,
    asyncHandler(async (req, res) => {
      const token = cleanText(req.body.token).trim();
      const newPassword = String(req.body.newPassword || '');
      if (!token || newPassword.length < 8) {
        return res.status(400).json({ error: 'Valid token and password (min 8 chars) are required' });
      }

      const row = db
        .prepare(`SELECT * FROM reset_tokens WHERE token = ? AND used = 0 LIMIT 1`)
        .get(token);

      if (!row || new Date(row.expires_at).getTime() < Date.now()) {
        return res.status(400).json({ error: 'Invalid or expired reset token' });
      }

      const hash = await bcrypt.hash(newPassword, 12);
      db.transaction(() => {
        db.prepare(`UPDATE users SET password_hash = ? WHERE id = ?`).run(hash, row.user_id);
        db.prepare(`UPDATE reset_tokens SET used = 1 WHERE id = ?`).run(row.id);
        db.prepare(`UPDATE login_sessions SET revoked = 1 WHERE user_id = ?`).run(row.user_id);
      })();

      res.json({ message: 'Password reset successfully. Please sign in again.' });
    })
  );

  router.post(
    '/change-password',
    auth,
    asyncHandler(async (req, res) => {
      const currentPassword = String(req.body.currentPassword || '');
      const newPassword = String(req.body.newPassword || '');
      if (newPassword.length < 8) {
        return res.status(400).json({ error: 'New password must contain at least 8 characters' });
      }
      if (!(await bcrypt.compare(currentPassword, req.user.password_hash))) {
        return res.status(401).json({ error: 'Current password is incorrect' });
      }

      const hash = await bcrypt.hash(newPassword, 12);
      db.transaction(() => {
        db.prepare(`UPDATE users SET password_hash = ? WHERE id = ?`).run(hash, req.user.id);
        db.prepare(`UPDATE login_sessions SET revoked = 1 WHERE user_id = ? AND id != ?`).run(
          req.user.id,
          req.session.id
        );
      })();

      res.json({ message: 'Password updated successfully' });
    })
  );

  return router;
}

module.exports = { createAuthRouter };
