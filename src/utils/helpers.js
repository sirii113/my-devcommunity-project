'use strict';

const crypto = require('crypto');
const EventEmitter = require('events');
const { v4: uuidv4 } = require('uuid');

const notificationBus = new EventEmitter();
notificationBus.setMaxListeners(200);

function id() {
  return uuidv4();
}

function cleanText(value) {
  return String(value ?? '').replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '');
}

function normalizeUrl(value) {
  const url = cleanText(value).trim();
  if (!url) return '';
  try {
    const parsed = new URL(url);
    if (!['http:', 'https:'].includes(parsed.protocol)) return '';
    return parsed.toString();
  } catch {
    return '';
  }
}

function sessionHash(token) {
  return crypto.createHash('sha256').update(String(token || '')).digest('hex');
}

function deviceKey(device, browser, os) {
  return crypto
    .createHash('sha256')
    .update(`${cleanText(device)}|${cleanText(browser)}|${cleanText(os)}`)
    .digest('hex');
}

function parseDevice(req) {
  const ua = String(req.headers['user-agent'] || '');
  const browser = /edg/i.test(ua)
    ? 'Edge'
    : /chrome|crios/i.test(ua)
      ? 'Chrome'
      : /firefox|fxios/i.test(ua)
        ? 'Firefox'
        : /safari/i.test(ua)
          ? 'Safari'
          : 'Unknown';
  const os = /windows/i.test(ua)
    ? 'Windows'
    : /mac os|macintosh/i.test(ua)
      ? 'macOS'
      : /android/i.test(ua)
        ? 'Android'
        : /iphone|ipad|ios/i.test(ua)
          ? 'iOS'
          : /linux/i.test(ua)
            ? 'Linux'
            : 'Unknown';
  const device = /mobile|android|iphone|ipad/i.test(ua) ? 'Mobile Device' : 'Web Browser';
  const ip =
    cleanText(req.headers['x-forwarded-for'] || req.ip || req.socket?.remoteAddress || '')
      .split(',')[0]
      .trim() || '127.0.0.1';
  return { device, browser, os, ip, location: 'Unavailable' };
}

function extractHashtags(text) {
  const matches = String(text || '').match(/#([a-zA-Z0-9_]{2,40})/g) || [];
  return [...new Set(matches.map(tag => tag.slice(1).toLowerCase()))];
}

function publicUser(user) {
  return {
    id: user.id,
    name: user.name,
    email: user.email,
    phone: user.phone || '',
    reputation: Number(user.reputation || 0),
    language: user.language || 'en',
    role: user.role || 'user'
  };
}

function createHelpers(db) {
  function currentPlan(userId) {
    return (
      db
        .prepare(`
          SELECT p.*, s.renewal_date, s.payment_id
          FROM subscriptions s
          JOIN plans p ON p.id = s.plan_id
          WHERE s.user_id = ? AND s.status = 'active'
          ORDER BY s.created_at DESC
          LIMIT 1
        `)
        .get(userId) ||
      db.prepare(`SELECT * FROM plans WHERE id = 'free' LIMIT 1`).get() ||
      null
    );
  }

  function notify(userId, type, message) {
    const nid = id();
    const cleanType = cleanText(type);
    const cleanMsg = cleanText(message);
    db.prepare(`
      INSERT INTO notifications (id, user_id, type, message)
      VALUES (?, ?, ?, ?)
    `).run(nid, userId, cleanType, cleanMsg);

    notificationBus.emit(`user:${userId}`, {
      id: nid,
      user_id: userId,
      type: cleanType,
      message: cleanMsg,
      read: 0,
      created_at: new Date().toISOString()
    });
  }

  function rep(userId, points, reason, actorId = null) {
    db.prepare(`UPDATE users SET reputation = reputation + ? WHERE id = ?`).run(
      Number(points),
      userId
    );
    db.prepare(`
      INSERT INTO reputation_logs (id, user_id, points, reason, actor_id)
      VALUES (?, ?, ?, ?, ?)
    `).run(id(), userId, Number(points), cleanText(reason), actorId);
  }

  function getPost(postId) {
    return db
      .prepare(`
        SELECT
          p.*,
          u.name,
          u.email,
          (SELECT COUNT(*) FROM likes WHERE post_id = p.id) AS likes,
          (SELECT COUNT(*) FROM comments WHERE post_id = p.id) AS comments,
          (SELECT COUNT(*) FROM bookmarks WHERE post_id = p.id) AS bookmarks
        FROM posts p
        JOIN users u ON u.id = p.user_id
        WHERE p.id = ?
      `)
      .get(postId);
  }

  function postForUser(post, userId) {
    if (!post) return null;
    const liked = userId
      ? db.prepare(`SELECT 1 FROM likes WHERE post_id = ? AND user_id = ?`).get(post.id, userId)
      : null;
    const bookmarked = userId
      ? db.prepare(`SELECT 1 FROM bookmarks WHERE post_id = ? AND user_id = ?`).get(post.id, userId)
      : null;

    let parsedTags = [];
    try {
      parsedTags = JSON.parse(post.tags || '[]');
    } catch {
      parsedTags = [];
    }

    return {
      ...post,
      tags: Array.isArray(parsedTags) ? parsedTags : [],
      likes: Number(post.likes || 0),
      comments: Number(post.comments || 0),
      bookmarks: Number(post.bookmarks || 0),
      share_count: Number(post.share_count || 0),
      liked: !!liked,
      bookmarked: !!bookmarked
    };
  }

  function syncPostHashtags(postId, content, extraTags = []) {
    const tags = [...new Set([...extractHashtags(content), ...extraTags.map(t => cleanText(t).toLowerCase().trim()).filter(Boolean)])];
    db.prepare(`DELETE FROM post_hashtags WHERE post_id = ?`).run(postId);
    for (const tag of tags) {
      let row = db.prepare(`SELECT id FROM hashtags WHERE name = ?`).get(tag);
      if (!row) {
        const hid = id();
        db.prepare(`INSERT OR IGNORE INTO hashtags (id, name) VALUES (?, ?)`).run(hid, tag);
        row = db.prepare(`SELECT id FROM hashtags WHERE name = ?`).get(tag);
      }
      if (row) {
        db.prepare(`INSERT OR IGNORE INTO post_hashtags (post_id, hashtag_id) VALUES (?, ?)`).run(postId, row.id);
      }
    }
    return tags;
  }

  function logAdminAction(adminId, postId, action, details = '') {
    db.prepare(`
      INSERT INTO admin_actions (id, admin_id, post_id, action, details)
      VALUES (?, ?, ?, ?, ?)
    `).run(id(), adminId, postId || null, cleanText(action), cleanText(details));
  }

  return {
    id,
    cleanText,
    normalizeUrl,
    sessionHash,
    deviceKey,
    parseDevice,
    extractHashtags,
    publicUser,
    currentPlan,
    notify,
    rep,
    getPost,
    postForUser,
    syncPostHashtags,
    logAdminAction,
    notificationBus
  };
}

module.exports = {
  id,
  cleanText,
  normalizeUrl,
  sessionHash,
  deviceKey,
  parseDevice,
  extractHashtags,
  publicUser,
  createHelpers,
  notificationBus
};
