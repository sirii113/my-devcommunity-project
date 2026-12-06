'use strict';

const env = require('../config/env');

function createRateLimiter({ windowMs = 15 * 60 * 1000, max = 20, keyPrefix = 'rl', message = 'Too many requests. Please try again later.' } = {}) {
  const hits = new Map();

  const timer = setInterval(() => {
    const cutoff = Date.now() - windowMs;
    for (const [key, timestamps] of hits.entries()) {
      const valid = timestamps.filter(ts => ts > cutoff);
      if (valid.length === 0) hits.delete(key);
      else hits.set(key, valid);
    }
  }, Math.min(windowMs, 60000));
  if (timer.unref) timer.unref();

  return function rateLimiter(req, res, next) {
    if (env.IS_TEST && process.env.ENABLE_TEST_RATE_LIMIT !== '1') {
      return next();
    }
    const now = Date.now();
    const cutoff = now - windowMs;
    const ip = String(req.headers['x-forwarded-for'] || req.ip || '127.0.0.1').split(',')[0].trim();
    const key = `${keyPrefix}:${ip}`;
    const recent = (hits.get(key) || []).filter(ts => ts > cutoff);

    if (recent.length >= max) {
      const retryAfterSec = Math.ceil((recent[0] + windowMs - now) / 1000);
      res.setHeader('Retry-After', String(Math.max(1, retryAfterSec)));
      return res.status(429).json({ error: message });
    }

    recent.push(now);
    hits.set(key, recent);
    res.setHeader('X-RateLimit-Limit', String(max));
    res.setHeader('X-RateLimit-Remaining', String(Math.max(0, max - recent.length)));
    next();
  };
}

module.exports = { createRateLimiter };
