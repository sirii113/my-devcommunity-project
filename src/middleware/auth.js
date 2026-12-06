'use strict';

const jwt = require('jsonwebtoken');
const env = require('../config/env');
const { sessionHash } = require('../utils/helpers');

function issueToken(user) {
  return jwt.sign(
    {
      id: user.id,
      email: user.email,
      role: user.role || 'user'
    },
    env.JWT_SECRET,
    {
      algorithm: 'HS256',
      expiresIn: env.JWT_EXPIRES_IN,
      issuer: env.JWT_ISSUER,
      audience: env.JWT_AUDIENCE,
      subject: String(user.id)
    }
  );
}

function setAuthCookie(res, token) {
  res.cookie('token', token, {
    httpOnly: true,
    sameSite: 'lax',
    secure: env.IS_PROD,
    path: '/',
    maxAge: 7 * 24 * 60 * 60 * 1000
  });
}

function verifyToken(token) {
  return jwt.verify(token, env.JWT_SECRET, {
    algorithms: ['HS256'],
    issuer: env.JWT_ISSUER,
    audience: env.JWT_AUDIENCE
  });
}

function createAuthMiddleware(db) {
  function auth(req, res, next) {
    try {
      const token = req.cookies?.token || (req.headers.authorization?.startsWith('Bearer ') ? req.headers.authorization.slice(7) : null);
      if (!token) {
        return res.status(401).json({ error: 'Authentication required' });
      }

      const decoded = verifyToken(token);
      const user = db.prepare(`SELECT * FROM users WHERE id = ?`).get(decoded.id);
      if (!user) {
        res.clearCookie('token');
        return res.status(401).json({ error: 'User not found' });
      }
      if (user.suspended) {
        res.clearCookie('token');
        return res.status(403).json({ error: 'Account suspended' });
      }

      const session = db
        .prepare(`
          SELECT * FROM login_sessions
          WHERE user_id = ? AND token_hash = ? AND revoked = 0
          LIMIT 1
        `)
        .get(user.id, sessionHash(token));

      if (!session) {
        res.clearCookie('token');
        return res.status(401).json({ error: 'Session expired or revoked' });
      }

      db.prepare(`UPDATE login_sessions SET last_seen = CURRENT_TIMESTAMP WHERE id = ?`).run(session.id);

      req.token = token;
      req.user = user;
      req.session = session;
      next();
    } catch {
      res.clearCookie('token');
      return res.status(401).json({ error: 'Invalid or expired session' });
    }
  }

  function optional(req, res, next) {
    try {
      const token = req.cookies?.token || (req.headers.authorization?.startsWith('Bearer ') ? req.headers.authorization.slice(7) : null);
      if (!token) {
        req.user = null;
        return next();
      }
      const decoded = verifyToken(token);
      const user = db.prepare(`SELECT * FROM users WHERE id = ? AND suspended = 0`).get(decoded.id);
      if (!user) {
        req.user = null;
        return next();
      }
      const session = db
        .prepare(`
          SELECT id FROM login_sessions
          WHERE user_id = ? AND token_hash = ? AND revoked = 0
          LIMIT 1
        `)
        .get(user.id, sessionHash(token));
      req.user = session ? user : null;
      next();
    } catch {
      req.user = null;
      next();
    }
  }

  function adminOnly(req, res, next) {
    if (!req.user || req.user.role !== 'admin') {
      return res.status(403).json({ error: 'Admin access required' });
    }
    next();
  }

  return { auth, optional, adminOnly };
}

module.exports = { issueToken, setAuthCookie, verifyToken, createAuthMiddleware };
