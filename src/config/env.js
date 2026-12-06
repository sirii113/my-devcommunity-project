'use strict';

const crypto = require('crypto');
const path = require('path');

const ROOT_DIR = path.resolve(__dirname, '../..');
const NODE_ENV = process.env.NODE_ENV || 'development';
const PORT = Number(process.env.PORT || 5000);
const IS_PROD = NODE_ENV === 'production';
const IS_TEST = NODE_ENV === 'test';

const INSECURE_SECRETS = new Set([
  'devcommunity-local-secret',
  'replace-with-a-long-random-secret',
  'secret',
  'changeme'
]);

function resolveJwtSecret() {
  const raw = (process.env.JWT_SECRET || '').trim();
  if (IS_PROD) {
    if (!raw || raw.length < 32 || INSECURE_SECRETS.has(raw)) {
      throw new Error(
        'FATAL: JWT_SECRET must be set to a strong random string (>= 32 chars) in production.'
      );
    }
    return raw;
  }
  if (!raw || INSECURE_SECRETS.has(raw)) {
    return crypto.randomBytes(32).toString('hex');
  }
  return raw;
}

const JWT_SECRET = resolveJwtSecret();

module.exports = {
  ROOT_DIR,
  PUBLIC_DIR: path.join(ROOT_DIR, 'public'),
  DATA_DIR: path.join(ROOT_DIR, 'src', 'data'),
  UPLOAD_DIR: path.join(ROOT_DIR, 'src', 'uploads'),
  DB_PATH: process.env.DB_PATH || path.join(ROOT_DIR, 'src', 'data', 'devcommunity.db'),
  NODE_ENV,
  IS_PROD,
  IS_TEST,
  PORT,
  APP_URL: (process.env.APP_URL || `http://localhost:${PORT}`).replace(/\/+$/, ''),
  CORS_ORIGINS: (process.env.CORS_ORIGINS || `http://localhost:${PORT}`)
    .split(',')
    .map(s => s.trim())
    .filter(Boolean),
  JWT_SECRET,
  JWT_ISSUER: process.env.JWT_ISSUER || 'devcommunity-api',
  JWT_AUDIENCE: process.env.JWT_AUDIENCE || 'devcommunity-web',
  JWT_EXPIRES_IN: process.env.JWT_EXPIRES_IN || '7d',
  RAZORPAY_KEY_ID: (process.env.RAZORPAY_KEY_ID || '').trim(),
  RAZORPAY_KEY_SECRET: (process.env.RAZORPAY_KEY_SECRET || '').trim(),
  RAZORPAY_WEBHOOK_SECRET: (process.env.RAZORPAY_WEBHOOK_SECRET || '').trim(),
  SMTP_HOST: (process.env.SMTP_HOST || '').trim(),
  SMTP_PORT: Number(process.env.SMTP_PORT || 587),
  SMTP_SECURE: String(process.env.SMTP_SECURE || '').toLowerCase() === 'true',
  SMTP_USER: (process.env.SMTP_USER || '').trim(),
  SMTP_PASS: (process.env.SMTP_PASS || '').trim(),
  SMTP_FROM: (process.env.SMTP_FROM || process.env.SMTP_USER || '').trim()
};
