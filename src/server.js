'use strict';

/*
=========================================================
 DEVCOMMUNITY - SERVER.JS
 Corrected Express + SQLite backend
=========================================================
*/

const express = require('express');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const Database = require('better-sqlite3');
const cookieParser = require('cookie-parser');
const jwt = require('jsonwebtoken');
const multer = require('multer');
const { v4: uuidv4 } = require('uuid');

const app = express();
const ROOT_DIR = path.resolve(__dirname, '..');
const PUBLIC_DIR = path.join(ROOT_DIR, 'public');
const DATA_DIR = path.join(__dirname, 'data');
const UPLOAD_DIR = path.join(__dirname, 'uploads');
const DB_PATH = path.join(DATA_DIR, 'devcommunity.db');
const PORT = Number(process.env.PORT || 5000);
const NODE_ENV = process.env.NODE_ENV || 'development';
const SECRET = process.env.JWT_SECRET || 'devcommunity-local-secret';

fs.mkdirSync(DATA_DIR, { recursive: true });
fs.mkdirSync(UPLOAD_DIR, { recursive: true });

const db = new Database(DB_PATH);
const upload = multer({
  dest: UPLOAD_DIR,
  limits: { fileSize: 10 * 1024 * 1024 }
});

app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true, limit: '10mb' }));
app.use(cookieParser());
app.use('/uploads', express.static(UPLOAD_DIR));
app.use(express.static(PUBLIC_DIR));

let Razorpay;
try {
  Razorpay = require('razorpay');
} catch (error) {
  console.warn(
    'Razorpay package is not installed. Payment API will use demo mode.'
  );
}

function id() {
  return uuidv4();
}

function cleanText(value) {
  return String(value ?? '').replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '');
}

function normalizeUrl(value) {
  const url = cleanText(value).trim();

  if (!url) {
    return '';
  }

  try {
    const parsed = new URL(url);

    if (!['http:', 'https:'].includes(parsed.protocol)) {
      return '';
    }

    return parsed.toString();
  } catch {
    return '';
  }
}

function sessionHash(token) {
  return crypto.createHash('sha256').update(token).digest('hex');
}

function deviceKey(device, browser, os) {
  return crypto
    .createHash('sha256')
    .update(`${cleanText(device)}|${cleanText(browser)}|${cleanText(os)}`)
    .digest('hex');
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

function currentPlan(userId) {
  return db.prepare(`
    SELECT p.*, s.renewal_date, s.payment_id
    FROM subscriptions s
    JOIN plans p ON p.id = s.plan_id
    WHERE s.user_id = ? AND s.status = 'active'
    ORDER BY s.created_at DESC
    LIMIT 1
  `).get(userId) || db.prepare(`
    SELECT *
    FROM plans
    WHERE id = 'free'
    LIMIT 1
  `).get() || null;
}

function notify(userId, type, message) {
  db.prepare(`
    INSERT INTO notifications (id, user_id, type, message)
    VALUES (?, ?, ?, ?)
  `).run(id(), userId, cleanText(type), cleanText(message));
}

function rep(userId, points, reason, actorId = null) {
  db.prepare(`
    UPDATE users
    SET reputation = reputation + ?
    WHERE id = ?
  `).run(Number(points), userId);

  db.prepare(`
    INSERT INTO reputation_logs (id, user_id, points, reason, actor_id)
    VALUES (?, ?, ?, ?, ?)
  `).run(id(), userId, Number(points), cleanText(reason), actorId);
}

const RAZORPAY_KEY_ID = process.env.RAZORPAY_KEY_ID || '';
const RAZORPAY_KEY_SECRET = process.env.RAZORPAY_KEY_SECRET || '';

function getRazorpayClient() {
  if (!Razorpay || !RAZORPAY_KEY_ID || !RAZORPAY_KEY_SECRET) {
    return null;
  }

  return new Razorpay({
    key_id: RAZORPAY_KEY_ID,
    key_secret: RAZORPAY_KEY_SECRET
  });
}

app.get('/api/payment/config', (req, res) => {
  res.json({
    demoMode: !getRazorpayClient(),
    keyId: RAZORPAY_KEY_ID || null
  });
});

app.post('/api/payment/create-order', auth, async (req, res) => {
  try {
    const planId = cleanText(
      req.body.planId || req.body.plan_id || ''
    );

    const plan = db.prepare(`
      SELECT *
      FROM plans
      WHERE id=?
      LIMIT 1
    `).get(planId);

    if (!plan) {
      return res.status(404).json({
        error: 'Plan not found'
      });
    }

    if (Number(plan.price) <= 0) {
      return res.status(400).json({
        error: 'Selected plan does not require payment'
      });
    }

    const amount = Math.round(Number(plan.price) * 100);
    const client = getRazorpayClient();

    if (!client) {
      return res.json({
        demoMode: true,
        order: {
          id: `demo_order_${crypto.randomBytes(8).toString('hex')}`,
          amount,
          currency: 'INR',
          status: 'created'
        },
        plan: {
          id: plan.id,
          name: plan.name,
          price: Number(plan.price)
        }
      });
    }

    const order = await client.orders.create({
      amount,
      currency: 'INR',
      receipt: `receipt_${Date.now()}`,
      notes: {
        userId: req.user.id,
        planId: plan.id
      }
    });

    res.json({
      demoMode: false,
      keyId: RAZORPAY_KEY_ID,
      order,
      plan: {
        id: plan.id,
        name: plan.name,
        price: Number(plan.price)
      }
    });
  } catch (error) {
    console.error('Create payment order error:', error);

    res.status(500).json({
      error: 'Failed to create payment order',
      details:
        NODE_ENV === 'development'
          ? error.message
          : undefined
    });
  }
});

app.post('/api/payment/verify', auth, (req, res) => {
  try {
    const {
      razorpay_order_id,
      razorpay_payment_id,
      razorpay_signature,
      planId,
      demoMode
    } = req.body;

    if (demoMode === true || demoMode === 'true') {
      return res.json({
        success: true,
        demoMode: true,
        message: 'Demo payment verified'
      });
    }

    if (
      !razorpay_order_id ||
      !razorpay_payment_id ||
      !razorpay_signature
    ) {
      return res.status(400).json({
        error: 'Razorpay payment details are required'
      });
    }

    if (!RAZORPAY_KEY_SECRET) {
      return res.status(503).json({
        error: 'Razorpay is not configured'
      });
    }

    const expectedSignature = crypto
      .createHmac('sha256', RAZORPAY_KEY_SECRET)
      .update(
        `${razorpay_order_id}|${razorpay_payment_id}`
      )
      .digest('hex');

    const signaturesMatch =
      expectedSignature.length === razorpay_signature.length &&
      crypto.timingSafeEqual(
        Buffer.from(expectedSignature),
        Buffer.from(razorpay_signature)
      );

    if (!signaturesMatch) {
      return res.status(400).json({
        error: 'Invalid Razorpay signature'
      });
    }

    const plan = db.prepare(`
      SELECT *
      FROM plans
      WHERE id=?
      LIMIT 1
    `).get(
      cleanText(planId)
    );

    if (!plan) {
      return res.status(404).json({
        error: 'Plan not found'
      });
    }

    const paymentId = id();
    const invoiceNo =
      `INV-${Date.now()}-${crypto.randomBytes(4).toString('hex').toUpperCase()}`;

    const transaction = db.transaction(() => {
      db.prepare(`
        UPDATE subscriptions
        SET status='expired'
        WHERE user_id=?
          AND status='active'
      `).run(req.user.id);

      db.prepare(`
        INSERT INTO subscriptions
        (
          id,
          user_id,
          plan_id,
          status,
          renewal_date,
          payment_id
        )
        VALUES(?,?,?,?,?,?)
      `).run(
        id(),
        req.user.id,
        plan.id,
        'active',
        new Date(
          Date.now() + 30 * 864e5
        ).toISOString(),
        razorpay_payment_id
      );

      db.prepare(`
        INSERT INTO payments
        (
          id,
          user_id,
          plan_id,
          amount,
          status,
          invoice_no
        )
        VALUES(?,?,?,?,?,?)
      `).run(
        paymentId,
        req.user.id,
        plan.id,
        Number(plan.price),
        'paid',
        invoiceNo
      );
    });

    transaction();

    res.json({
      success: true,
      demoMode: false,
      message: 'Payment verified successfully',
      paymentId: razorpay_payment_id,
      invoiceNo
    });
  } catch (error) {
    console.error('Payment verification error:', error);

    res.status(500).json({
      error: 'Payment verification failed',
      details:
        NODE_ENV === 'development'
          ? error.message
          : undefined
    });
  }
});


/* ======================================================
   EMAIL
====================================================== */

async function sendMail(to, subject, text) {
  if (
    process.env.SMTP_HOST &&
    process.env.SMTP_USER &&
    process.env.SMTP_PASS
  ) {
    try {
      const nodemailer = require('nodemailer');
      const transporter = nodemailer.createTransport({
        host: process.env.SMTP_HOST,
        port: Number(process.env.SMTP_PORT || 587),
        secure: String(process.env.SMTP_SECURE || '').toLowerCase() === 'true',
        auth: {
          user: process.env.SMTP_USER,
          pass: process.env.SMTP_PASS
        }
      });

      await transporter.sendMail({
        from: process.env.SMTP_FROM || process.env.SMTP_USER,
        to,
        subject,
        text
      });

      return true;
    } catch (error) {
      console.error('Email sending failed:', error.message);
      return false;
    }
  }

  // Demo mode - log to console
  console.log('[OTP DEMO]', { to, subject, code: text.split(' ')[4] });
  return false;
}

/* ======================================================
   POST HELPERS
====================================================== */

function getPost(postId) {
  return db.prepare(`
    SELECT
      p.*,
      u.name,
      u.email,

      (
        SELECT COUNT(*)
        FROM likes
        WHERE post_id=p.id
      ) AS likes,

      (
        SELECT COUNT(*)
        FROM comments
        WHERE post_id=p.id
      ) AS comments,

      (
        SELECT COUNT(*)
        FROM bookmarks
        WHERE post_id=p.id
      ) AS bookmarks

    FROM posts p

    JOIN users u
      ON u.id=p.user_id

    WHERE p.id=?
  `).get(postId);
}

function postForUser(post, userId) {
  if (!post) {
    return null;
  }

  const liked = db.prepare(`
    SELECT 1
    FROM likes
    WHERE post_id=? AND user_id=?
  `).get(post.id, userId);

  const bookmarked = db.prepare(`
    SELECT 1
    FROM bookmarks
    WHERE post_id=? AND user_id=?
  `).get(post.id, userId);

  return {
    ...post,
    likes: Number(post.likes || 0),
    comments: Number(post.comments || 0),
    bookmarks: Number(post.bookmarks || 0),
    share_count: Number(post.share_count || 0),
    liked: !!liked,
    bookmarked: !!bookmarked
  };
}

/* ======================================================
   AUTH MIDDLEWARE
====================================================== */

function auth(req, res, next) {
  try {
    const token = req.cookies?.token;

    if (!token) {
      return res.status(401).json({
        error: 'Authentication required'
      });
    }

    const decoded = jwt.verify(token, SECRET);

    const user = db.prepare(`
      SELECT *
      FROM users
      WHERE id=?
    `).get(decoded.id);

    if (!user) {
      res.clearCookie('token');

      return res.status(401).json({
        error: 'User not found'
      });
    }

    if (user.suspended) {
      res.clearCookie('token');

      return res.status(403).json({
        error: 'Account suspended'
      });
    }

    const session = db.prepare(`
      SELECT *
      FROM login_sessions
      WHERE user_id=?
        AND token_hash=?
        AND revoked=0
      LIMIT 1
    `).get(
      user.id,
      sessionHash(token)
    );

    if (!session) {
      res.clearCookie('token');

      return res.status(401).json({
        error: 'Session expired or revoked'
      });
    }

    db.prepare(`
      UPDATE login_sessions
      SET last_seen=CURRENT_TIMESTAMP
      WHERE id=?
    `).run(session.id);

    req.token = token;
    req.user = user;
    req.session = session;

    next();
  } catch (error) {
    res.clearCookie('token');

    return res.status(401).json({
      error: 'Invalid or expired session'
    });
  }
}

/* ======================================================
   OPTIONAL AUTH
====================================================== */

function optional(req, res, next) {
  try {
    const token = req.cookies?.token;

    if (!token) {
      req.user = null;
      return next();
    }

    const decoded = jwt.verify(token, SECRET);

    const user = db.prepare(`
      SELECT *
      FROM users
      WHERE id=?
    `).get(decoded.id);

    req.user = user || null;

    next();
  } catch {
    req.user = null;
    next();
  }
}

/* ======================================================
   SESSION
====================================================== */

function issueSession(user, token, info = {}) {
  db.prepare(`
    INSERT INTO login_sessions
    (
      id,
      user_id,
      token_hash,
      device,
      browser,
      os,
      ip,
      location,
      revoked
    )
    VALUES(?,?,?,?,?,?,?,?,0)
  `).run(
    id(),
    user.id,
    sessionHash(token),
    cleanText(info.device || 'Web Browser'),
    cleanText(info.browser || 'Unknown'),
    cleanText(info.os || 'Unknown'),
    cleanText(info.ip || ''),
    cleanText(info.location || 'Unavailable')
  );
}

/* ======================================================
   HEALTH CHECK
====================================================== */

app.get('/api/health', (req, res) => {
  res.json({
    ok: true,
    service: 'DevCommunity API',
    timestamp: new Date().toISOString()
  });
});

/* ======================================================
   ROOT
====================================================== */

app.get('/api', (req, res) => {
  res.json({
    message: 'DevCommunity API is running',
    status: 'ok'
  });
});

app.get('/', (req, res) => {
  const indexPath = path.join(PUBLIC_DIR, 'index.html');

  if (fs.existsSync(indexPath)) {
    return res.sendFile(indexPath);
  }

  res.json({
    message: 'DevCommunity API is running',
    status: 'ok'
  });
});

app.get('/forgot-password', (req, res) => {
  res.sendFile(path.join(PUBLIC_DIR, 'index.html'));
});
/* ======================================================
   DATABASE SCHEMA
====================================================== */

db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    email TEXT NOT NULL UNIQUE,
    phone TEXT UNIQUE,
    password_hash TEXT NOT NULL,
    reputation INTEGER NOT NULL DEFAULT 0,
    language TEXT NOT NULL DEFAULT 'en',
    role TEXT NOT NULL DEFAULT 'user',
    suspended INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS posts (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    content TEXT NOT NULL,
    image TEXT,
    code TEXT DEFAULT '',
    project_url TEXT DEFAULT '',
    share_count INTEGER NOT NULL DEFAULT 0,
    deleted INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TEXT,

    FOREIGN KEY(user_id)
      REFERENCES users(id)
  );

  CREATE TABLE IF NOT EXISTS likes (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    post_id TEXT NOT NULL,

    UNIQUE(user_id, post_id),

    FOREIGN KEY(user_id)
      REFERENCES users(id),

    FOREIGN KEY(post_id)
      REFERENCES posts(id)
  );

  CREATE TABLE IF NOT EXISTS bookmarks (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    post_id TEXT NOT NULL,

    UNIQUE(user_id, post_id),

    FOREIGN KEY(user_id)
      REFERENCES users(id),

    FOREIGN KEY(post_id)
      REFERENCES posts(id)
  );

  CREATE TABLE IF NOT EXISTS comments (
    id TEXT PRIMARY KEY,
    post_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    content TEXT NOT NULL,
    parent_id TEXT,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,

    FOREIGN KEY(post_id)
      REFERENCES posts(id),

    FOREIGN KEY(user_id)
      REFERENCES users(id),

    FOREIGN KEY(parent_id)
      REFERENCES comments(id)
  );

  CREATE TABLE IF NOT EXISTS follows (
    id TEXT PRIMARY KEY,
    follower_id TEXT NOT NULL,
    following_id TEXT NOT NULL,

    UNIQUE(follower_id, following_id),

    FOREIGN KEY(follower_id)
      REFERENCES users(id),

    FOREIGN KEY(following_id)
      REFERENCES users(id)
  );

  CREATE TABLE IF NOT EXISTS notifications (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    type TEXT NOT NULL,
    message TEXT NOT NULL,
    read INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,

    FOREIGN KEY(user_id)
      REFERENCES users(id)
  );

  CREATE TABLE IF NOT EXISTS otp_requests (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    channel TEXT NOT NULL,
    code TEXT NOT NULL,
    purpose TEXT NOT NULL,
    used INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,

    FOREIGN KEY(user_id)
      REFERENCES users(id)
  );

  CREATE TABLE IF NOT EXISTS trusted_devices (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    device_key TEXT NOT NULL,
    device TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,

    UNIQUE(user_id, device_key),

    FOREIGN KEY(user_id)
      REFERENCES users(id)
  );

  CREATE TABLE IF NOT EXISTS login_sessions (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    token_hash TEXT NOT NULL,
    device TEXT,
    browser TEXT,
    os TEXT,
    ip TEXT,
    location TEXT,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    last_seen TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    revoked INTEGER NOT NULL DEFAULT 0,

    FOREIGN KEY(user_id)
      REFERENCES users(id)
  );

  CREATE TABLE IF NOT EXISTS login_activity (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    device TEXT,
    browser TEXT,
    os TEXT,
    ip TEXT,
    location TEXT,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,

    FOREIGN KEY(user_id)
      REFERENCES users(id)
  );

  CREATE TABLE IF NOT EXISTS password_reset_requests (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,

    FOREIGN KEY(user_id)
      REFERENCES users(id)
  );

  CREATE TABLE IF NOT EXISTS reset_tokens (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    token TEXT NOT NULL UNIQUE,
    expires_at TEXT NOT NULL,
    used INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,

    FOREIGN KEY(user_id)
      REFERENCES users(id)
  );

  CREATE TABLE IF NOT EXISTS hashtags (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL UNIQUE
  );

  CREATE TABLE IF NOT EXISTS post_hashtags (
    post_id TEXT NOT NULL,
    hashtag_id TEXT NOT NULL,

    PRIMARY KEY(post_id, hashtag_id),

    FOREIGN KEY(post_id)
      REFERENCES posts(id),

    FOREIGN KEY(hashtag_id)
      REFERENCES hashtags(id)
  );

  CREATE TABLE IF NOT EXISTS reports (
    id TEXT PRIMARY KEY,
    post_id TEXT NOT NULL,
    reporter_id TEXT NOT NULL,
    reason TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,

    FOREIGN KEY(post_id)
      REFERENCES posts(id),

    FOREIGN KEY(reporter_id)
      REFERENCES users(id)
  );

  CREATE TABLE IF NOT EXISTS admin_actions (
    id TEXT PRIMARY KEY,
    admin_id TEXT NOT NULL,
    post_id TEXT,
    action TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,

    FOREIGN KEY(admin_id)
      REFERENCES users(id),

    FOREIGN KEY(post_id)
      REFERENCES posts(id)
  );

  CREATE TABLE IF NOT EXISTS plans (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    price REAL NOT NULL DEFAULT 0,
    badge TEXT DEFAULT '',
    features TEXT DEFAULT '[]',
    question_limit INTEGER NOT NULL DEFAULT 5,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS user_profiles (
    user_id TEXT PRIMARY KEY,
    bio TEXT DEFAULT '',
    website TEXT DEFAULT '',
    completed INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,

    FOREIGN KEY(user_id)
      REFERENCES users(id)
  );

  CREATE TABLE IF NOT EXISTS subscriptions (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    plan_id TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'active',
    renewal_date TEXT,
    payment_id TEXT,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,

    FOREIGN KEY(user_id)
      REFERENCES users(id),

    FOREIGN KEY(plan_id)
      REFERENCES plans(id)
  );

  CREATE TABLE IF NOT EXISTS payments (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    plan_id TEXT NOT NULL,
    amount REAL NOT NULL DEFAULT 0,
    status TEXT NOT NULL,
    invoice_no TEXT NOT NULL UNIQUE,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,

    FOREIGN KEY(user_id)
      REFERENCES users(id),

    FOREIGN KEY(plan_id)
      REFERENCES plans(id)
  );

  CREATE TABLE IF NOT EXISTS questions (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    title TEXT NOT NULL,
    body TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,

    FOREIGN KEY(user_id)
      REFERENCES users(id)
  );

  CREATE TABLE IF NOT EXISTS answers (
    id TEXT PRIMARY KEY,
    question_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    body TEXT NOT NULL,
    accepted INTEGER NOT NULL DEFAULT 0,
    deleted INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,

    FOREIGN KEY(question_id)
      REFERENCES questions(id),

    FOREIGN KEY(user_id)
      REFERENCES users(id)
  );

  CREATE TABLE IF NOT EXISTS reputation_logs (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    points INTEGER NOT NULL,
    reason TEXT NOT NULL,
    actor_id TEXT,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,

    FOREIGN KEY(user_id)
      REFERENCES users(id),

    FOREIGN KEY(actor_id)
      REFERENCES users(id)
  );

  CREATE TABLE IF NOT EXISTS reputation_transfers (
    id TEXT PRIMARY KEY,
    sender_id TEXT NOT NULL,
    receiver_id TEXT NOT NULL,
    points INTEGER NOT NULL,
    reason TEXT DEFAULT '',
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,

    FOREIGN KEY(sender_id)
      REFERENCES users(id),

    FOREIGN KEY(receiver_id)
      REFERENCES users(id)
  );

  CREATE TABLE IF NOT EXISTS votes (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    target_type TEXT NOT NULL,
    target_id TEXT NOT NULL,
    value INTEGER NOT NULL,

    UNIQUE(user_id, target_type, target_id),

    FOREIGN KEY(user_id)
      REFERENCES users(id)
  );
`);

const questionColumns = db.prepare(`PRAGMA table_info(questions)`).all();
if (!questionColumns.some(column => column.name === 'deleted')) {
  db.exec(`ALTER TABLE questions ADD COLUMN deleted INTEGER NOT NULL DEFAULT 0`);
}

/* ======================================================
   DATABASE INDEXES
====================================================== */

db.exec(`
  CREATE INDEX IF NOT EXISTS idx_posts_created
  ON posts(created_at);

  CREATE INDEX IF NOT EXISTS idx_posts_user
  ON posts(user_id);

  CREATE INDEX IF NOT EXISTS idx_comments_post
  ON comments(post_id);

  CREATE INDEX IF NOT EXISTS idx_likes_post
  ON likes(post_id);

  CREATE INDEX IF NOT EXISTS idx_bookmarks_post
  ON bookmarks(post_id);

  CREATE INDEX IF NOT EXISTS idx_notifications_user
  ON notifications(user_id, created_at);

  CREATE INDEX IF NOT EXISTS idx_sessions_user
  ON login_sessions(user_id);

  CREATE INDEX IF NOT EXISTS idx_login_activity_user
  ON login_activity(user_id, created_at);

  CREATE INDEX IF NOT EXISTS idx_questions_user
  ON questions(user_id);

  CREATE INDEX IF NOT EXISTS idx_answers_question
  ON answers(question_id);

  CREATE INDEX IF NOT EXISTS idx_reputation_user
  ON reputation_logs(user_id, created_at);

  CREATE INDEX IF NOT EXISTS idx_votes_target
  ON votes(target_type, target_id);
`);

/* ======================================================
   SEED SUBSCRIPTION PLANS
====================================================== */

const planCount = db.prepare(`
  SELECT COUNT(*) AS count
  FROM plans
`).get().count;

if (planCount === 0) {
  const insertPlan = db.prepare(`
    INSERT INTO plans
    (
      id,
      name,
      price,
      badge,
      features,
      question_limit
    )
    VALUES(?,?,?,?,?,?)
  `);

  insertPlan.run(
    'free',
    'Free',
    0,
    '',
    JSON.stringify([
      'Community feed',
      'Like and bookmark posts',
      'Follow developers',
      '5 questions per day'
    ]),
    5
  );

  insertPlan.run(
    'bronze',
    'Bronze',
    99,
    'BRONZE',
    JSON.stringify([
      'Bronze profile badge',
      'Advanced search filters',
      '5 questions per day'
    ]),
    5
  );

  insertPlan.run(
    'silver',
    'Silver',
    299,
    'SILVER',
    JSON.stringify([
      'Silver profile badge',
      'Priority support',
      'Enhanced profile visibility',
      'Unlimited bookmarks',
      '15 questions per day'
    ]),
    15
  );

  insertPlan.run(
    'gold',
    'Gold',
    999,
    'GOLD',
    JSON.stringify([
      'Unlimited questions',
      'Highest search priority',
      'Featured profile visibility',
      'Exclusive community features'
    ]),
    -1
  );
}

/* Normalize plans created by earlier versions of the demo. */
const migrateLegacyPlans = db.transaction(() => {
  db.prepare(`
    INSERT OR IGNORE INTO plans (id, name, price, badge, features, question_limit)
    VALUES ('bronze', 'Bronze', 99, 'BRONZE', '[]', 5)
  `).run();
  db.prepare(`
    INSERT OR IGNORE INTO plans (id, name, price, badge, features, question_limit)
    VALUES ('gold', 'Gold', 999, 'GOLD', '[]', -1)
  `).run();
  db.prepare(`UPDATE subscriptions SET plan_id='bronze' WHERE plan_id='pro'`).run();
  db.prepare(`UPDATE subscriptions SET plan_id='gold' WHERE plan_id='premium'`).run();
  db.prepare(`UPDATE payments SET plan_id='bronze' WHERE plan_id='pro'`).run();
  db.prepare(`UPDATE payments SET plan_id='gold' WHERE plan_id='premium'`).run();
  db.prepare(`DELETE FROM plans WHERE id IN ('pro', 'premium')`).run();
});
migrateLegacyPlans();

const requiredPlans = [
  ['free', 'Free', 0, '', ['Community feed', 'Basic search', '1 question per day'], 1],
  ['bronze', 'Bronze', 99, 'BRONZE', ['Bronze profile badge', 'Advanced search filters', '5 questions per day'], 5],
  ['silver', 'Silver', 299, 'SILVER', ['Silver profile badge', 'Priority support', 'Enhanced profile visibility', 'Unlimited bookmarks', '15 questions per day'], 15],
  ['gold', 'Gold', 999, 'GOLD', ['Unlimited questions', 'Highest search priority', 'Featured profile visibility', 'Exclusive community features'], -1]
];
const upsertPlan = db.prepare(`
  INSERT INTO plans (id, name, price, badge, features, question_limit)
  VALUES (?, ?, ?, ?, ?, ?)
  ON CONFLICT(id) DO UPDATE SET
    name=excluded.name,
    price=excluded.price,
    badge=excluded.badge,
    features=excluded.features,
    question_limit=excluded.question_limit
`);
for (const [planId, name, price, badge, features, questionLimit] of requiredPlans) {
  upsertPlan.run(planId, name, price, badge, JSON.stringify(features), questionLimit);
}

/* ======================================================
   REGISTRATION
====================================================== */

app.post('/api/auth/register', async (req, res) => {
  try {
    const name = cleanText(req.body.name);
    const email = cleanText(req.body.email)
      .toLowerCase();

    const phone = cleanText(req.body.phone);

    const password =
      String(req.body.password || '');

    if (!name || !email || !password) {
      return res.status(400).json({
        error: 'Name, email and password are required'
      });
    }

    if (name.length < 2) {
      return res.status(400).json({
        error: 'Name must contain at least 2 characters'
      });
    }

    if (email.length > 254) {
      return res.status(400).json({
        error: 'Invalid email address'
      });
    }

    const emailPattern =
      /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

    if (!emailPattern.test(email)) {
      return res.status(400).json({
        error: 'Invalid email address'
      });
    }

    if (password.length < 8) {
      return res.status(400).json({
        error: 'Password must contain at least 8 characters'
      });
    }

    const existingEmail = db.prepare(`
      SELECT id
      FROM users
      WHERE email=?
    `).get(email);

    if (existingEmail) {
      return res.status(409).json({
        error: 'Email is already registered'
      });
    }

    if (phone) {
      const existingPhone = db.prepare(`
        SELECT id
        FROM users
        WHERE phone=?
      `).get(phone);

      if (existingPhone) {
        return res.status(409).json({
          error: 'Phone number is already registered'
        });
      }
    }

    const userId = id();

    const passwordHash =
      await bcrypt.hash(password, 12);

    const transaction = db.transaction(() => {
      db.prepare(`
        INSERT INTO users
        (
          id,
          name,
          email,
          phone,
          password_hash,
          reputation,
          language,
          role,
          suspended
        )
        VALUES(?,?,?,?,?,?,?,?,0)
      `).run(
        userId,
        name,
        email,
        phone || null,
        passwordHash,
        0,
        'en',
        'user'
      );

      db.prepare(`
        INSERT INTO subscriptions
        (
          id,
          user_id,
          plan_id,
          status,
          renewal_date
        )
        VALUES(?,?,?,?,?)
      `).run(
        id(),
        userId,
        'free',
        'active',
        new Date(
          Date.now() + 365 * 864e5
        ).toISOString()
      );
    });

    transaction();

    const user = db.prepare(`
      SELECT *
      FROM users
      WHERE id=?
    `).get(userId);

    res.status(201).json({
      message: 'Registration successful',
      user: publicUser(user)
    });

  } catch (error) {
    console.error(
      'Registration error:',
      error
    );

    res.status(500).json({
      error: 'Registration failed'
    });
  }
});

app.get('/api/plans', auth, (req, res) => {
  try {
    const plans = db.prepare(`
      SELECT *
      FROM plans
      ORDER BY price ASC
    `).all();

    res.json(plans);
  } catch (error) {
    console.error('Plans error:', error);
    res.status(500).json({ error: 'Failed to load plans' });
  }
});

app.get('/api/subscription', auth, (req, res) => {
  try {
    const current = currentPlan(req.user.id);
    const active = db.prepare(`
      SELECT s.*, p.name AS plan_name
      FROM subscriptions s
      JOIN plans p ON p.id = s.plan_id
      WHERE s.user_id = ?
      ORDER BY s.created_at DESC
      LIMIT 20
    `).all(req.user.id);

    res.json({
      current: current || null,
      active,
      plan: current || null
    });
  } catch (error) {
    console.error('Subscription error:', error);
    res.status(500).json({ error: 'Failed to load subscription' });
  }
});

app.post('/api/subscription/checkout', auth, async (req, res) => {
  try {
    const planId = cleanText(req.body.planId || req.body.plan_id || '').trim();

    if (!planId) {
      return res.status(400).json({ error: 'Plan ID is required' });
    }

    const plan = db.prepare(`
      SELECT *
      FROM plans
      WHERE id = ?
      LIMIT 1
    `).get(planId);

    if (!plan) {
      return res.status(404).json({ error: 'Plan not found' });
    }

    if (Number(plan.price) <= 0) {
      return res.json({
        gateway: 'demo',
        message: 'Free plan is active automatically.',
        plan
      });
    }

    const amount = Math.round(Number(plan.price) * 100);
    const demoMode = !getRazorpayClient();

    if (demoMode) {
      db.prepare(`
        UPDATE subscriptions
        SET status='expired'
        WHERE user_id=? AND status='active'
      `).run(req.user.id);

      const invoiceNo = `INV-DEMO-${Date.now()}-${crypto.randomBytes(4).toString('hex').toUpperCase()}`;

      db.prepare(`
        INSERT INTO subscriptions
        (id, user_id, plan_id, status, renewal_date, payment_id)
        VALUES(?,?,?,?,?,?)
      `).run(
        id(),
        req.user.id,
        plan.id,
        'active',
        new Date(Date.now() + 30 * 864e5).toISOString(),
        `demo_${Date.now()}`
      );

      db.prepare(`
        INSERT INTO payments
        (id, user_id, plan_id, amount, status, invoice_no)
        VALUES(?,?,?,?,?,?)
      `).run(
        id(),
        req.user.id,
        plan.id,
        Number(plan.price),
        'paid',
        invoiceNo
      );

      sendMail(
        req.user.email,
        `DevCommunity ${plan.name} subscription confirmed`,
        `Your ${plan.name} subscription is active until ${new Date(Date.now() + 30 * 864e5).toISOString()}.

Invoice: ${invoiceNo}
Amount: INR ${Number(plan.price).toFixed(2)}
Download invoice: http://localhost:${PORT}/api/invoices/${invoiceNo}`
      );

      return res.json({
        gateway: 'demo',
        message: `Demo payment successful for ${plan.name}.`,
        plan,
        invoiceNo
      });
    }

    const order = await getRazorpayClient().orders.create({
      amount,
      currency: 'INR',
      receipt: `receipt_${Date.now()}`,
      notes: { userId: req.user.id, planId: plan.id }
    });

    return res.json({
      gateway: 'razorpay',
      keyId: RAZORPAY_KEY_ID,
      amount,
      currency: 'INR',
      orderId: order.id,
      plan,
      message: 'Razorpay checkout ready.'
    });
  } catch (error) {
    console.error('Subscription checkout error:', error);
    res.status(500).json({ error: 'Failed to create checkout session' });
  }
});

app.post('/api/subscription/razorpay/verify', auth, (req, res) => {
  try {
    const planId = cleanText(req.body.planId || req.body.plan_id || '').trim();
    const plan = db.prepare(`
      SELECT *
      FROM plans
      WHERE id = ?
      LIMIT 1
    `).get(planId);

    if (!plan) {
      return res.status(404).json({ error: 'Plan not found' });
    }

    const orderId = cleanText(req.body.razorpay_order_id || '');
    const paymentId = cleanText(req.body.razorpay_payment_id || '');
    const signature = cleanText(req.body.razorpay_signature || '');
    const expectedSignature = crypto
      .createHmac('sha256', RAZORPAY_KEY_SECRET)
      .update(`${orderId}|${paymentId}`)
      .digest('hex');

    if (!orderId || !paymentId || !signature || !RAZORPAY_KEY_SECRET ||
      expectedSignature.length !== signature.length ||
      !crypto.timingSafeEqual(Buffer.from(expectedSignature), Buffer.from(signature))) {
      return res.status(400).json({ error: 'Invalid Razorpay signature' });
    }

    const invoiceNo = `INV-${Date.now()}-${crypto.randomBytes(4).toString('hex').toUpperCase()}`;

    db.prepare(`
      UPDATE subscriptions
      SET status = 'expired'
      WHERE user_id = ? AND status = 'active'
    `).run(req.user.id);

    db.prepare(`
      INSERT INTO subscriptions
      (id, user_id, plan_id, status, renewal_date, payment_id)
      VALUES(?,?,?,?,?,?)
    `).run(
      id(),
      req.user.id,
      plan.id,
      'active',
      new Date(Date.now() + 30 * 864e5).toISOString(),
      paymentId
    );

    db.prepare(`
      INSERT INTO payments
      (id, user_id, plan_id, amount, status, invoice_no)
      VALUES(?,?,?,?,?,?)
    `).run(
      id(),
      req.user.id,
      plan.id,
      Number(plan.price),
      'paid',
      invoiceNo
    );

    sendMail(
      req.user.email,
      `DevCommunity ${plan.name} subscription confirmed`,
      `Your ${plan.name} subscription is active until ${new Date(Date.now() + 30 * 864e5).toISOString()}.

Invoice: ${invoiceNo}
Amount: INR ${Number(plan.price).toFixed(2)}
Download invoice: ${`http://localhost:${PORT}/api/invoices/${invoiceNo}`}`
    );

    res.json({
      success: true,
      message: 'Payment verified successfully',
      invoiceNo
    });
  } catch (error) {
    console.error('Subscription verify error:', error);
    res.status(500).json({ error: 'Failed to verify payment' });
  }
});

app.get('/api/payments', auth, (req, res) => {
  try {
    const rows = db.prepare(`
      SELECT p.*, pl.name AS plan_name
      FROM payments p
      JOIN plans pl ON pl.id = p.plan_id
      WHERE p.user_id = ?
      ORDER BY p.created_at DESC
      LIMIT 200
    `).all(req.user.id);

    res.json(rows);
  } catch (error) {
    console.error('Payments error:', error);
    res.status(500).json({ error: 'Failed to load payment history' });
  }
});

app.get('/api/invoices/:invoiceNo', auth, (req, res) => {
  try {
    const payment = db.prepare(`
      SELECT p.*, pl.name AS plan_name, u.name AS user_name, u.email AS user_email
      FROM payments p
      JOIN plans pl ON pl.id = p.plan_id
      JOIN users u ON u.id = p.user_id
      WHERE p.invoice_no = ? AND p.user_id = ?
      LIMIT 1
    `).get(req.params.invoiceNo, req.user.id);

    if (!payment) {
      return res.status(404).json({ error: 'Invoice not found' });
    }

    res.type('html');
    res.send(`<!doctype html><html><head><title>Invoice ${payment.invoice_no}</title></head><body style="font-family:sans-serif;padding:32px;max-width:680px;margin:auto;"><h2>DevCommunity Invoice</h2><p><b>Invoice:</b> ${payment.invoice_no}</p><p><b>Customer:</b> ${payment.user_name} (${payment.user_email})</p><p><b>Plan:</b> ${payment.plan_name}</p><p><b>Status:</b> ${payment.status}</p><p><b>Amount:</b> ₹${Number(payment.amount).toFixed(2)}</p><p><b>Date:</b> ${payment.created_at}</p></body></html>`);
  } catch (error) {
    console.error('Invoice error:', error);
    res.status(500).json({ error: 'Failed to load invoice' });
  }
});

app.get('/api/profile/:id', auth, (req, res) => {
  try {
    if (req.params.id !== req.user.id && req.user.role !== 'admin') {
      return res.status(403).json({ error: 'You can only view your own profile' });
    }

    const user = db.prepare(`
      SELECT id, name, email, phone, reputation, language, role, suspended
      FROM users
      WHERE id = ?
      LIMIT 1
    `).get(req.params.id);

    if (!user) {
      return res.status(404).json({ error: 'User not found' });
    }

    const profile = db.prepare(`
      SELECT bio, website, completed
      FROM user_profiles
      WHERE user_id = ?
      LIMIT 1
    `).get(req.params.id) || {};

    res.json({
      id: user.id,
      name: user.name,
      email: user.email,
      phone: user.phone || '',
      reputation: Number(user.reputation || 0),
      language: user.language || 'en',
      role: user.role || 'user',
      profile: {
        bio: profile.bio || '',
        website: profile.website || '',
        completed: Number(profile.completed || 0) === 1
      }
    });
  } catch (error) {
    console.error('Profile fetch error:', error);
    res.status(500).json({ error: 'Failed to load profile' });
  }
});

app.put('/api/profile', auth, (req, res) => {
  try {
    const name = cleanText(req.body.name || req.user.name || '').trim();
    const bio = cleanText(req.body.bio || '').trim();
    const website = cleanText(req.body.website || '').trim();
    const completed = req.body.completed === true || req.body.completed === 'true' ? 1 : 0;

    if (!name) {
      return res.status(400).json({ error: 'Name is required' });
    }

    db.prepare(`
      UPDATE users
      SET name = ?, language = COALESCE(language, 'en')
      WHERE id = ?
    `).run(name, req.user.id);

    db.prepare(`
      INSERT INTO user_profiles (user_id, bio, website, completed, updated_at)
      VALUES (?, ?, ?, ?, CURRENT_TIMESTAMP)
      ON CONFLICT(user_id) DO UPDATE SET
        bio = excluded.bio,
        website = excluded.website,
        completed = excluded.completed,
        updated_at = CURRENT_TIMESTAMP
    `).run(req.user.id, bio, website, completed);

    if (completed) {
      const alreadyAwarded = db.prepare(`
        SELECT 1
        FROM reputation_logs
        WHERE user_id=? AND reason='Completed mandatory profile'
        LIMIT 1
      `).get(req.user.id);

      if (!alreadyAwarded) {
        rep(req.user.id, 10, 'Completed mandatory profile', req.user.id);
      }
    }

    res.json({ message: 'Profile updated' });
  } catch (error) {
    console.error('Profile update error:', error);
    res.status(500).json({ error: 'Failed to update profile' });
  }
});

app.get('/api/security/sessions', auth, (req, res) => {
  try {
    const sessions = db.prepare(`
      SELECT *
      FROM login_sessions
      WHERE user_id = ?
      ORDER BY created_at DESC
      LIMIT 100
    `).all(req.user.id);

    res.json(sessions);
  } catch (error) {
    console.error('Security sessions error:', error);
    res.status(500).json({ error: 'Failed to load sessions' });
  }
});

app.delete('/api/security/sessions/:id', auth, (req, res) => {
  try {
    const result = db.prepare(`
      UPDATE login_sessions
      SET revoked = 1
      WHERE id = ? AND user_id = ?
    `).run(req.params.id, req.user.id);

    if (!result.changes) {
      return res.status(404).json({ error: 'Session not found' });
    }

    res.json({ message: 'Session revoked' });
  } catch (error) {
    console.error('Revoke session error:', error);
    res.status(500).json({ error: 'Failed to revoke session' });
  }
});

app.get('/api/security/trusted-devices', auth, (req, res) => {
  try {
    const devices = db.prepare(`
      SELECT *
      FROM trusted_devices
      WHERE user_id = ?
      ORDER BY created_at DESC
      LIMIT 100
    `).all(req.user.id);

    res.json(devices);
  } catch (error) {
    console.error('Trusted devices error:', error);
    res.status(500).json({ error: 'Failed to load trusted devices' });
  }
});

app.post('/api/auth/trusted-devices/:id/revoke', auth, (req, res) => {
  try {
    const result = db.prepare(`
      DELETE FROM trusted_devices
      WHERE id = ? AND user_id = ?
    `).run(req.params.id, req.user.id);

    if (!result.changes) {
      return res.status(404).json({ error: 'Trusted device not found' });
    }

    res.json({ message: 'Trusted device removed' });
  } catch (error) {
    console.error('Revoke trusted device error:', error);
    res.status(500).json({ error: 'Failed to revoke trusted device' });
  }
});

app.get('/api/security/activity', auth, (req, res) => {
  try {
    const activity = db.prepare(`
      SELECT *
      FROM login_activity
      WHERE user_id = ?
      ORDER BY created_at DESC
      LIMIT 100
    `).all(req.user.id);

    res.json(activity);
  } catch (error) {
    console.error('Security activity error:', error);
    res.status(500).json({ error: 'Failed to load activity' });
  }
});

/* ======================================================
   PREMIUM / PLAN / PAYMENT ENDPOINTS
====================================================== */

app.get('/api/plans', auth, (req, res) => {
  try {
    const plans = db.prepare(`
      SELECT *
      FROM plans
      ORDER BY price ASC
    `).all();

    res.json(plans);
  } catch (error) {
    console.error('Plans error:', error);
    res.status(500).json({ error: 'Failed to load plans' });
  }
});

app.get('/api/subscription', auth, (req, res) => {
  try {
    const current = currentPlan(req.user.id);
    const active = db.prepare(`
      SELECT s.*, p.name AS plan_name
      FROM subscriptions s
      JOIN plans p ON p.id = s.plan_id
      WHERE s.user_id = ?
      ORDER BY s.created_at DESC
      LIMIT 20
    `).all(req.user.id);

    res.json({
      current: current || null,
      active,
      plan: current || null
    });
  } catch (error) {
    console.error('Subscription error:', error);
    res.status(500).json({ error: 'Failed to load subscription' });
  }
});

app.post('/api/subscription/checkout', auth, (req, res) => {
  try {
    const planId = cleanText(req.body.planId || req.body.plan_id || '').trim();

    if (!planId) {
      return res.status(400).json({ error: 'Plan ID is required' });
    }

    const plan = db.prepare(`
      SELECT *
      FROM plans
      WHERE id = ?
      LIMIT 1
    `).get(planId);

    if (!plan) {
      return res.status(404).json({ error: 'Plan not found' });
    }

    if (Number(plan.price) <= 0) {
      return res.json({
        gateway: 'demo',
        message: 'Free plan is active automatically.',
        plan
      });
    }

    const amount = Math.round(Number(plan.price) * 100);
    const demoMode = !getRazorpayClient();

    if (demoMode) {
      db.prepare(`
        UPDATE subscriptions
        SET status='expired'
        WHERE user_id=? AND status='active'
      `).run(req.user.id);

      const invoiceNo = `INV-DEMO-${Date.now()}-${crypto.randomBytes(4).toString('hex').toUpperCase()}`;

      db.prepare(`
        INSERT INTO subscriptions
        (id, user_id, plan_id, status, renewal_date, payment_id)
        VALUES(?,?,?,?,?,?)
      `).run(
        id(),
        req.user.id,
        plan.id,
        'active',
        new Date(Date.now() + 30 * 864e5).toISOString(),
        `demo_${Date.now()}`
      );

      db.prepare(`
        INSERT INTO payments
        (id, user_id, plan_id, amount, status, invoice_no)
        VALUES(?,?,?,?,?,?)
      `).run(
        id(),
        req.user.id,
        plan.id,
        Number(plan.price),
        'paid',
        invoiceNo
      );

      return res.json({
        gateway: 'demo',
        message: `Demo payment successful for ${plan.name}.`,
        plan,
        invoiceNo
      });
    }

    return res.json({
      gateway: 'razorpay',
      keyId: RAZORPAY_KEY_ID,
      amount,
      currency: 'INR',
      orderId: `demo_order_${Date.now()}`,
      plan,
      message: 'Razorpay checkout ready.'
    });
  } catch (error) {
    console.error('Subscription checkout error:', error);
    res.status(500).json({ error: 'Failed to create checkout session' });
  }
});

app.post('/api/subscription/razorpay/verify', auth, (req, res) => {
  try {
    const planId = cleanText(req.body.planId || req.body.plan_id || '').trim();
    const plan = db.prepare(`
      SELECT *
      FROM plans
      WHERE id = ?
      LIMIT 1
    `).get(planId);

    if (!plan) {
      return res.status(404).json({ error: 'Plan not found' });
    }

    const invoiceNo = `INV-${Date.now()}-${crypto.randomBytes(4).toString('hex').toUpperCase()}`;

    db.prepare(`
      UPDATE subscriptions
      SET status = 'expired'
      WHERE user_id = ? AND status = 'active'
    `).run(req.user.id);

    db.prepare(`
      INSERT INTO subscriptions
      (id, user_id, plan_id, status, renewal_date, payment_id)
      VALUES(?,?,?,?,?,?)
    `).run(
      id(),
      req.user.id,
      plan.id,
      'active',
      new Date(Date.now() + 30 * 864e5).toISOString(),
      `demo_${Date.now()}`
    );

    db.prepare(`
      INSERT INTO payments
      (id, user_id, plan_id, amount, status, invoice_no)
      VALUES(?,?,?,?,?,?)
    `).run(
      id(),
      req.user.id,
      plan.id,
      Number(plan.price),
      'paid',
      invoiceNo
    );

    res.json({
      success: true,
      message: 'Payment verified successfully',
      invoiceNo
    });
  } catch (error) {
    console.error('Subscription verify error:', error);
    res.status(500).json({ error: 'Failed to verify payment' });
  }
});

app.get('/api/payments', auth, (req, res) => {
  try {
    const rows = db.prepare(`
      SELECT p.*, pl.name AS plan_name
      FROM payments p
      JOIN plans pl ON pl.id = p.plan_id
      WHERE p.user_id = ?
      ORDER BY p.created_at DESC
      LIMIT 200
    `).all(req.user.id);

    res.json(rows);
  } catch (error) {
    console.error('Payments error:', error);
    res.status(500).json({ error: 'Failed to load payment history' });
  }
});

app.get('/api/invoices/:invoiceNo', auth, (req, res) => {
  try {
    const payment = db.prepare(`
      SELECT p.*, pl.name AS plan_name, u.name AS user_name, u.email AS user_email
      FROM payments p
      JOIN plans pl ON pl.id = p.plan_id
      JOIN users u ON u.id = p.user_id
      WHERE p.invoice_no = ? AND p.user_id = ?
      LIMIT 1
    `).get(req.params.invoiceNo, req.user.id);

    if (!payment) {
      return res.status(404).json({ error: 'Invoice not found' });
    }

    res.type('html');
    res.send(`<!doctype html><html><head><title>Invoice ${payment.invoice_no}</title></head><body style="font-family:sans-serif;padding:32px;max-width:680px;margin:auto;"><h2>DevCommunity Invoice</h2><p><b>Invoice:</b> ${payment.invoice_no}</p><p><b>Customer:</b> ${payment.user_name} (${payment.user_email})</p><p><b>Plan:</b> ${payment.plan_name}</p><p><b>Status:</b> ${payment.status}</p><p><b>Amount:</b> ₹${Number(payment.amount).toFixed(2)}</p><p><b>Date:</b> ${payment.created_at}</p></body></html>`);
  } catch (error) {
    console.error('Invoice error:', error);
    res.status(500).json({ error: 'Failed to load invoice' });
  }
});

app.get('/api/profile/:id', auth, (req, res) => {
  try {
    if (req.params.id !== req.user.id && req.user.role !== 'admin') {
      return res.status(403).json({ error: 'You can only view your own profile' });
    }

    const user = db.prepare(`
      SELECT id, name, email, phone, reputation, language, role, suspended
      FROM users
      WHERE id = ?
      LIMIT 1
    `).get(req.params.id);

    if (!user) {
      return res.status(404).json({ error: 'User not found' });
    }

    const profile = db.prepare(`
      SELECT bio, website, completed
      FROM user_profiles
      WHERE user_id = ?
      LIMIT 1
    `).get(req.params.id) || {};

    res.json({
      id: user.id,
      name: user.name,
      email: user.email,
      phone: user.phone || '',
      reputation: Number(user.reputation || 0),
      language: user.language || 'en',
      role: user.role || 'user',
      profile: {
        bio: profile.bio || '',
        website: profile.website || '',
        completed: Number(profile.completed || 0) === 1
      }
    });
  } catch (error) {
    console.error('Profile fetch error:', error);
    res.status(500).json({ error: 'Failed to load profile' });
  }
});

app.put('/api/profile', auth, (req, res) => {
  try {
    const name = cleanText(req.body.name || req.user.name || '').trim();
    const bio = cleanText(req.body.bio || '').trim();
    const website = cleanText(req.body.website || '').trim();
    const completed = req.body.completed === true || req.body.completed === 'true' ? 1 : 0;

    if (!name) {
      return res.status(400).json({ error: 'Name is required' });
    }

    db.prepare(`
      UPDATE users
      SET name = ?, language = COALESCE(language, 'en')
      WHERE id = ?
    `).run(name, req.user.id);

    db.prepare(`
      INSERT INTO user_profiles (user_id, bio, website, completed, updated_at)
      VALUES (?, ?, ?, ?, CURRENT_TIMESTAMP)
      ON CONFLICT(user_id) DO UPDATE SET
        bio = excluded.bio,
        website = excluded.website,
        completed = excluded.completed,
        updated_at = CURRENT_TIMESTAMP
    `).run(req.user.id, bio, website, completed);

    res.json({ message: 'Profile updated' });
  } catch (error) {
    console.error('Profile update error:', error);
    res.status(500).json({ error: 'Failed to update profile' });
  }
});

app.get('/api/security/sessions', auth, (req, res) => {
  try {
    const sessions = db.prepare(`
      SELECT *
      FROM login_sessions
      WHERE user_id = ?
      ORDER BY created_at DESC
      LIMIT 100
    `).all(req.user.id);

    res.json(sessions);
  } catch (error) {
    console.error('Security sessions error:', error);
    res.status(500).json({ error: 'Failed to load sessions' });
  }
});

app.delete('/api/security/sessions/:id', auth, (req, res) => {
  try {
    const result = db.prepare(`
      UPDATE login_sessions
      SET revoked = 1
      WHERE id = ? AND user_id = ?
    `).run(req.params.id, req.user.id);

    if (!result.changes) {
      return res.status(404).json({ error: 'Session not found' });
    }

    res.json({ message: 'Session revoked' });
  } catch (error) {
    console.error('Revoke session error:', error);
    res.status(500).json({ error: 'Failed to revoke session' });
  }
});

app.get('/api/security/trusted-devices', auth, (req, res) => {
  try {
    const devices = db.prepare(`
      SELECT *
      FROM trusted_devices
      WHERE user_id = ?
      ORDER BY created_at DESC
      LIMIT 100
    `).all(req.user.id);

    res.json(devices);
  } catch (error) {
    console.error('Trusted devices error:', error);
    res.status(500).json({ error: 'Failed to load trusted devices' });
  }
});

app.post('/api/auth/trusted-devices/:id/revoke', auth, (req, res) => {
  try {
    const result = db.prepare(`
      DELETE FROM trusted_devices
      WHERE id = ? AND user_id = ?
    `).run(req.params.id, req.user.id);

    if (!result.changes) {
      return res.status(404).json({ error: 'Trusted device not found' });
    }

    res.json({ message: 'Trusted device removed' });
  } catch (error) {
    console.error('Revoke trusted device error:', error);
    res.status(500).json({ error: 'Failed to revoke trusted device' });
  }
});

app.get('/api/security/activity', auth, (req, res) => {
  try {
    const activity = db.prepare(`
      SELECT *
      FROM login_activity
      WHERE user_id = ?
      ORDER BY created_at DESC
      LIMIT 100
    `).all(req.user.id);

    res.json(activity);
  } catch (error) {
    console.error('Security activity error:', error);
    res.status(500).json({ error: 'Failed to load activity' });
  }
});

/* ======================================================
   LOGIN
====================================================== */

app.post('/api/auth/login', async (req, res) => {
  try {
    const email = cleanText(req.body.email)
      .toLowerCase();

    const password =
      String(req.body.password || '');

    const device =
      cleanText(
        req.body.device || 'Web Browser'
      );

    const browser =
      cleanText(
        req.body.browser || 'Unknown'
      );

    const os =
      cleanText(
        req.body.os || 'Unknown'
      );

    const location =
      cleanText(
        req.body.location || 'Unavailable'
      );

    const user = db.prepare(`
      SELECT *
      FROM users
      WHERE email=?
    `).get(email);

    if (
      !user ||
      !(await bcrypt.compare(
        password,
        user.password_hash
      ))
    ) {
      return res.status(401).json({
        error: 'Invalid credentials'
      });
    }

    if (user.suspended) {
      return res.status(403).json({
        error: 'Account suspended'
      });
    }

    const key =
      deviceKey(
        device,
        browser,
        os
      );

    const trusted =
      db.prepare(`
        SELECT id
        FROM trusted_devices
        WHERE user_id=?
          AND device_key=?
      `).get(
        user.id,
        key
      );

    /*
      If this is a new device and no OTP was supplied,
      generate and send a login OTP.
    */

    if (!trusted && !req.body.otp) {
      const code = String(
        crypto.randomInt(
          100000,
          1000000
        )
      );

      db.prepare(`
        INSERT INTO otp_requests
        (
          id,
          user_id,
          channel,
          code,
          purpose,
          used
        )
        VALUES(?,?,?,?,?,0)
      `).run(
        id(),
        user.id,
        'email',
        code,
        'login'
      );

      await sendMail(
        user.email,
        'New device login verification',
        `Your DevCommunity login OTP is ${code}.

Device: ${device}
Browser: ${browser}
OS: ${os}

This OTP is valid for this login request.`
      );

      return res.status(202).json({
        requiresOtp: true,

        message:
          'Unrecognized device. Verification OTP sent to your registered email.',

        demoOtp:
          NODE_ENV === 'production'
            ? undefined
            : code
      });
    }

    /*
      If OTP was supplied for a new device,
      verify it here.
    */

    if (!trusted && req.body.otp) {
      const record = db.prepare(`
        SELECT *
        FROM otp_requests
        WHERE user_id=?
          AND purpose='login'
          AND used=0
        ORDER BY created_at DESC
        LIMIT 1
      `).get(user.id);

      if (
        !record ||
        record.code !==
          String(req.body.otp)
      ) {
        return res.status(400).json({
          error: 'Invalid login OTP'
        });
      }

      db.prepare(`
        UPDATE otp_requests
        SET used=1
        WHERE id=?
      `).run(record.id);

      db.prepare(`
        INSERT OR IGNORE INTO trusted_devices
        (
          id,
          user_id,
          device_key,
          device
        )
        VALUES(?,?,?,?)
      `).run(
        id(),
        user.id,
        key,
        device
      );

      await sendMail(
        user.email,
        'New device login detected',
        `A new device signed in to your DevCommunity account.

Device: ${device}
Browser: ${browser}
OS: ${os}
IP: ${req.ip}`
      );
    }

    /*
      Create JWT session.
    */

    const token = jwt.sign(
      {
        id: user.id
      },
      SECRET,
      {
        expiresIn: '7d'
      }
    );

    res.cookie(
      'token',
      token,
      {
        httpOnly: true,
        sameSite: 'lax',
        secure:
          NODE_ENV === 'production',
        maxAge: 7 * 864e5
      }
    );

    issueSession(
      user,
      token,
      {
        device,
        browser,
        os,
        ip: req.ip,
        location
      }
    );

    db.prepare(`
      INSERT INTO login_activity
      (
        id,
        user_id,
        device,
        browser,
        os,
        ip,
        location
      )
      VALUES(?,?,?,?,?,?,?)
    `).run(
      id(),
      user.id,
      device,
      browser,
      os,
      req.ip,
      location
    );

    notify(
      user.id,
      'login',
      `Successful login from ${device}`
    );

    res.json({
      user: publicUser(user)
    });

  } catch (error) {
    console.error(
      'Login error:',
      error
    );

    res.status(500).json({
      error: 'Login failed'
    });
  }
});

/* ======================================================
   LOGIN OTP VERIFY
====================================================== */

app.post(
  '/api/auth/login/verify',
  async (req, res) => {
    try {
      const email =
        cleanText(req.body.email)
          .toLowerCase();

      const password =
        String(req.body.password || '');

      const otp =
        String(req.body.otp || '');

      const user = db.prepare(`
        SELECT *
        FROM users
        WHERE email=?
      `).get(email);

      if (
        !user ||
        !(await bcrypt.compare(
          password,
          user.password_hash
        ))
      ) {
        return res.status(401).json({
          error: 'Invalid credentials'
        });
      }

      if (user.suspended) {
        return res.status(403).json({
          error: 'Account suspended'
        });
      }

      if (!otp) {
        return res.status(400).json({
          error: 'OTP is required'
        });
      }

      const device =
        cleanText(
          req.body.device ||
          'Web Browser'
        );

      const browser =
        cleanText(
          req.body.browser ||
          'Unknown'
        );

      const os =
        cleanText(
          req.body.os ||
          'Unknown'
        );

      const location =
        cleanText(
          req.body.location ||
          'Unavailable'
        );

      const key =
        deviceKey(
          device,
          browser,
          os
        );

      const record = db.prepare(`
        SELECT *
        FROM otp_requests
        WHERE user_id=?
          AND purpose='login'
          AND used=0
        ORDER BY created_at DESC
        LIMIT 1
      `).get(user.id);

      if (
        !record ||
        record.code !== otp
      ) {
        return res.status(400).json({
          error: 'Invalid login OTP'
        });
      }

      db.prepare(`
        UPDATE otp_requests
        SET used=1
        WHERE id=?
      `).run(record.id);

      db.prepare(`
        INSERT OR IGNORE INTO trusted_devices
        (
          id,
          user_id,
          device_key,
          device
        )
        VALUES(?,?,?,?)
      `).run(
        id(),
        user.id,
        key,
        device
      );

      await sendMail(
        user.email,
        'New device login detected',
        `A new device signed in to your DevCommunity account.

Device: ${device}
Browser: ${browser}
OS: ${os}
IP: ${req.ip}`
      );

      const token = jwt.sign(
        {
          id: user.id
        },
        SECRET,
        {
          expiresIn: '7d'
        }
      );

      res.cookie(
        'token',
        token,
        {
          httpOnly: true,
          sameSite: 'lax',
          secure:
            NODE_ENV === 'production',
          maxAge: 7 * 864e5
        }
      );

      issueSession(
        user,
        token,
        {
          device,
          browser,
          os,
          ip: req.ip,
          location
        }
      );

      db.prepare(`
        INSERT INTO login_activity
        (
          id,
          user_id,
          device,
          browser,
          os,
          ip,
          location
        )
        VALUES(?,?,?,?,?,?,?)
      `).run(
        id(),
        user.id,
        device,
        browser,
        os,
        req.ip,
        location
      );

      notify(
        user.id,
        'login',
        `Successful login from ${device}`
      );

      res.json({
        user: publicUser(user)
      });

    } catch (error) {
      console.error(
        'Login verification error:',
        error
      );

      res.status(500).json({
        error: 'Login verification failed'
      });
    }
  }
);

/* ======================================================
   LOGOUT
====================================================== */

app.post(
  '/api/auth/logout',
  auth,
  (req, res) => {
    db.prepare(`
      UPDATE login_sessions
      SET revoked=1
      WHERE user_id=?
        AND token_hash=?
    `).run(
      req.user.id,
      sessionHash(req.token)
    );

    res.clearCookie('token');

    res.json({
      message: 'Logged out'
    });
  }
);

/* ======================================================
   CURRENT USER
====================================================== */

app.get(
  '/api/auth/me',
  auth,
  (req, res) => {
    res.json({
      user: publicUser(req.user)
    });
  }
);

/* ======================================================
   PASSWORD RESET - REQUEST
====================================================== */

app.post(
  '/api/auth/forgot/request',
  async (req, res) => {
    try {
      const email =
        cleanText(req.body.email)
          .toLowerCase();

      const phone =
        cleanText(req.body.phone);

      if (!email && !phone) {
        return res.status(400).json({
          error: 'Email or phone is required'
        });
      }

      let user = null;

      if (email) {
        user = db.prepare(`
          SELECT *
          FROM users
          WHERE email=?
        `).get(email);
      }

      if (!user && phone) {
        user = db.prepare(`
          SELECT *
          FROM users
          WHERE phone=?
        `).get(phone);
      }

      if (!user) {
        return res.status(404).json({
          error: 'User not found'
        });
      }

      if (user.suspended) {
        return res.status(403).json({
          error: 'Account suspended'
        });
      }

      const today =
        new Date()
          .toISOString()
          .slice(0, 10);

      const exists =
        db.prepare(`
          SELECT id
          FROM password_reset_requests
          WHERE user_id=?
            AND date(created_at)=?
        `).get(
          user.id,
          today
        );

      if (exists) {
        return res.status(429).json({
          error:
            'You can use this option only one time per day.'
        });
      }

      const requestId = id();

      db.prepare(`
        INSERT INTO password_reset_requests
        (
          id,
          user_id
        )
        VALUES(?,?)
      `).run(
        requestId,
        user.id
      );

      const token =
        crypto.randomBytes(32)
          .toString('hex');

      const expiresAt =
        new Date(
          Date.now() + 15 * 60000
        ).toISOString();

      db.prepare(`
        INSERT INTO reset_tokens
        (
          id,
          user_id,
          token,
          expires_at,
          used
        )
        VALUES(?,?,?,?,0)
      `).run(
        id(),
        user.id,
        token,
        expiresAt
      );

      await sendMail(
        user.email,
        'DevCommunity password reset',
        `Your password reset token is:

${token}

This token expires in 15 minutes.`
      );

      res.json({
        message:
          'Reset request created. Check your registered email for the reset token.',

        ...(NODE_ENV === 'production'
          ? {}
          : {
              resetToken: token
            })
      });

    } catch (error) {
      console.error(
        'Password reset request error:',
        error
      );

      res.status(500).json({
        error:
          'Unable to create password reset request'
      });
    }
  }
);

/* ======================================================
   PASSWORD RESET
====================================================== */

app.post(
  '/api/auth/forgot/reset',
  async (req, res) => {
    try {
      const token =
        cleanText(req.body.token);

      if (!token) {
        return res.status(400).json({
          error: 'Reset token is required'
        });
      }

      const reset =
        db.prepare(`
          SELECT *
          FROM reset_tokens
          WHERE token=?
            AND used=0
          LIMIT 1
        `).get(token);

      if (!reset) {
        return res.status(400).json({
          error:
            'Invalid or expired reset token'
        });
      }

      if (
        new Date(reset.expires_at)
          .getTime() < Date.now()
      ) {
        db.prepare(`
          UPDATE reset_tokens
          SET used=1
          WHERE id=?
        `).run(reset.id);

        return res.status(400).json({
          error:
            'Invalid or expired reset token'
        });
      }

      /* Generate a temporary password using letters only. */

      const chars =
        'ABCDEFGHIJKLMNOPQRSTUVWXYZ' +
        'abcdefghijklmnopqrstuvwxyz';

      let password = '';

      for (let i = 0; i < 12; i++) {
        password +=
          chars[
            crypto.randomInt(
              0,
              chars.length
            )
          ];
      }

      const passwordHash =
        await bcrypt.hash(
          password,
          12
        );

      const transaction =
        db.transaction(() => {
          db.prepare(`
            UPDATE users
            SET password_hash=?
            WHERE id=?
          `).run(
            passwordHash,
            reset.user_id
          );

          db.prepare(`
            UPDATE reset_tokens
            SET used=1
            WHERE id=?
          `).run(reset.id);

          /*
            Revoke all existing sessions
            after password reset.
          */

          db.prepare(`
            UPDATE login_sessions
            SET revoked=1
            WHERE user_id=?
          `).run(reset.user_id);
        });

      transaction();

      const resetUser =
        db.prepare(`
          SELECT email
          FROM users
          WHERE id=?
        `).get(reset.user_id);

      if (resetUser) {
        await sendMail(
          resetUser.email,
          'Your new DevCommunity password',
          `Your password has been reset.

Your new temporary password is:

${password}

Please log in and change your password after signing in.`
        );
      }

      res.json({
        message:
          'Password reset successful',

        /*
          Demo mode returns the generated password.
          In production, it is sent only by email.
        */

        ...(NODE_ENV === 'production'
          ? {}
          : {
              generatedPassword: password
            })
      });

    } catch (error) {
      console.error(
        'Password reset error:',
        error
      );

      res.status(500).json({
        error:
          'Password reset failed'
      });
    }
  }
);
/* =========================================================
   PART 3
   FEED
   POSTS
   LIKES
   BOOKMARKS
   SHARES
   COMMENTS
   FOLLOW
========================================================= */

/* =========================
   FEED
========================= */

app.get('/api/feed', optional, (req, res) => {
  try {
    const page = Math.max(1, Number(req.query.page) || 1);
    const limit = Math.min(
      50,
      Math.max(1, Number(req.query.limit) || 10)
    );

    const offset = (page - 1) * limit;
    const userId = req.user?.id || '';

    let orderBy = 'p.created_at DESC';

    if (
      req.query.trending !== undefined &&
      req.query.trending !== 'false'
    ) {
      orderBy = `
        (
          (
            SELECT COUNT(*)
            FROM likes l
            WHERE l.post_id = p.id
          ) * 3
          +
          (
            SELECT COUNT(*)
            FROM comments c
            WHERE c.post_id = p.id
          ) * 2
          +
          COALESCE(p.share_count, 0)
        ) DESC,
        p.created_at DESC
      `;
    }

    const rows = db.prepare(`
      SELECT
        p.*,
        u.name,
        u.email,

        (
          SELECT COUNT(*)
          FROM likes
          WHERE post_id = p.id
        ) AS likes,

        (
          SELECT COUNT(*)
          FROM comments
          WHERE post_id = p.id
        ) AS comments,

        (
          SELECT COUNT(*)
          FROM bookmarks
          WHERE post_id = p.id
        ) AS bookmarks,

        EXISTS (
          SELECT 1
          FROM likes
          WHERE post_id = p.id
          AND user_id = ?
        ) AS liked,

        EXISTS (
          SELECT 1
          FROM bookmarks
          WHERE post_id = p.id
          AND user_id = ?
        ) AS bookmarked

      FROM posts p
      JOIN users u
        ON u.id = p.user_id

      WHERE p.deleted = 0

      ORDER BY ${orderBy}

      LIMIT ?
      OFFSET ?
    `).all(
      userId,
      userId,
      limit,
      offset
    );

    res.json({
      posts: rows,
      page,
      limit,
      hasMore: rows.length === limit
    });
  } catch (error) {
    console.error('Feed error:', error);

    res.status(500).json({
      error: 'Failed to load feed'
    });
  }
});


/* =========================
   GET SINGLE POST
========================= */

app.get('/api/posts/:id', optional, (req, res) => {
  try {
    const post = db.prepare(`
      SELECT
        p.*,
        u.name,
        u.email
      FROM posts p
      JOIN users u
        ON u.id = p.user_id
      WHERE p.id = ?
      AND p.deleted = 0
    `).get(req.params.id);

    if (!post) {
      return res.status(404).json({
        error: 'Post not found'
      });
    }

    res.json({
      post: postForUser(
        getPost(post.id),
        req.user?.id || null
      )
    });
  } catch (error) {
    console.error('Get post error:', error);

    res.status(500).json({
      error: 'Failed to load post'
    });
  }
});


/* =========================
   CREATE POST
========================= */

app.post(
  '/api/posts',
  auth,
  upload.single('image'),
  (req, res) => {
    try {
      const content = cleanText(
        req.body.content || ''
      ).trim();

      const code = cleanText(
        req.body.code || ''
      );

      const projectUrl = normalizeUrl(
        req.body.project_url || ''
      );

      if (!content) {
        if (req.file) {
          fs.unlink(req.file.path, () => {});
        }

        return res.status(400).json({
          error: 'Content required'
        });
      }

      const postId = id();

      db.prepare(`
        INSERT INTO posts
        (
          id,
          user_id,
          content,
          image,
          code,
          project_url
        )
        VALUES (?, ?, ?, ?, ?, ?)
      `).run(
        postId,
        req.user.id,
        content,
        req.file
          ? `/uploads/${req.file.filename}`
          : null,
        code,
        projectUrl
      );


      /* =========================
         HASHTAGS
      ========================= */

      const tags = [
        ...content.matchAll(
          /#([A-Za-z0-9_]+)/g
        )
      ].map(match =>
        match[1].toLowerCase()
      );

      for (const tag of [
        ...new Set(tags)
      ]) {
        db.prepare(`
          INSERT OR IGNORE INTO hashtags
          (
            id,
            name
          )
          VALUES (?, ?)
        `).run(
          id(),
          tag
        );

        const hashtag = db.prepare(`
          SELECT id
          FROM hashtags
          WHERE name = ?
        `).get(tag);

        if (hashtag) {
          db.prepare(`
            INSERT OR IGNORE INTO post_hashtags
            (
              post_id,
              hashtag_id
            )
            VALUES (?, ?)
          `).run(
            postId,
            hashtag.id
          );
        }
      }


      /* =========================
         MENTIONS
      ========================= */

      for (const match of content.matchAll(
        /@([A-Za-z0-9_.-]+)/g
      )) {
        const mention = match[1];

        const mentionedUser = db.prepare(`
          SELECT id
          FROM users
          WHERE email = ?
             OR name = ?
          LIMIT 1
        `).get(
          mention,
          mention
        );

        if (
          mentionedUser &&
          mentionedUser.id !== req.user.id
        ) {
          notify(
            mentionedUser.id,
            'mention',
            `${req.user.name} mentioned you in a post`
          );
        }
      }


      /* =========================
         RESPONSE
      ========================= */

      const createdPost = getPost(postId);

      res.status(201).json({
        message: 'Post created',
        id: postId,
        post: postForUser(
          createdPost,
          req.user.id
        )
      });

    } catch (error) {
      if (req.file) {
        fs.unlink(
          req.file.path,
          () => {}
        );
      }

      console.error(
        'Create post error:',
        error
      );

      res.status(500).json({
        error: 'Failed to create post'
      });
    }
  }
);


/* =========================
   UPDATE POST
========================= */

app.put(
  '/api/posts/:id',
  auth,
  (req, res) => {
    try {
      if (
        Number(req.user.reputation || 0) < 100
      ) {
        return res.status(403).json({
          error:
            'Editing community posts requires 100 reputation points'
        });
      }

      const post = db.prepare(`
        SELECT *
        FROM posts
        WHERE id = ?
      `).get(req.params.id);

      if (!post) {
        return res.status(404).json({
          error: 'Post not found'
        });
      }

      if (
        post.user_id !== req.user.id
      ) {
        return res.status(403).json({
          error:
            'Only your own posts can be edited'
        });
      }

      if (post.deleted) {
        return res.status(400).json({
          error: 'Cannot edit a deleted post'
        });
      }

      const content =
        req.body.content !== undefined
          ? cleanText(
              req.body.content
            ).trim()
          : post.content;

      const code =
        req.body.code !== undefined
          ? cleanText(
              req.body.code
            )
          : (post.code || '');

      const projectUrl =
        req.body.project_url !== undefined
          ? normalizeUrl(
              req.body.project_url
            )
          : (post.project_url || '');

      if (!content) {
        return res.status(400).json({
          error: 'Content required'
        });
      }

      db.prepare(`
        UPDATE posts
        SET
          content = ?,
          code = ?,
          project_url = ?,
          updated_at = CURRENT_TIMESTAMP
        WHERE id = ?
      `).run(
        content,
        code,
        projectUrl,
        post.id
      );

      res.json({
        message: 'Updated',
        post: postForUser(
          getPost(post.id),
          req.user.id
        )
      });

    } catch (error) {
      console.error(
        'Update post error:',
        error
      );

      res.status(500).json({
        error: 'Failed to update post'
      });
    }
  }
);


/* =========================
   DELETE POST
========================= */

app.delete(
  '/api/posts/:id',
  auth,
  (req, res) => {
    try {
      const post = db.prepare(`
        SELECT *
        FROM posts
        WHERE id = ?
      `).get(req.params.id);

      if (!post) {
        return res.status(404).json({
          error: 'Post not found'
        });
      }

      const isOwner =
        post.user_id === req.user.id;

      const isAdmin =
        req.user.role === 'admin';

      if (!isOwner && !isAdmin) {
        return res.status(403).json({
          error:
            'You cannot delete this post'
        });
      }

      if (post.deleted) {
        return res.status(400).json({
          error: 'Post already deleted'
        });
      }

      db.prepare(`
        UPDATE posts
        SET deleted = 1,
            updated_at = CURRENT_TIMESTAMP
        WHERE id = ?
      `).run(post.id);

      res.json({
        message: 'Deleted'
      });

    } catch (error) {
      console.error(
        'Delete post error:',
        error
      );

      res.status(500).json({
        error: 'Failed to delete post'
      });
    }
  }
);


/* =========================
   LIKE / UNLIKE
========================= */

app.post(
  '/api/posts/:id/like',
  auth,
  (req, res) => {
    try {
      const post = db.prepare(`
        SELECT *
        FROM posts
        WHERE id = ?
        AND deleted = 0
      `).get(req.params.id);

      if (!post) {
        return res.status(404).json({
          error: 'Post not found'
        });
      }

      const existing = db.prepare(`
        SELECT 1
        FROM likes
        WHERE user_id = ?
        AND post_id = ?
      `).get(
        req.user.id,
        post.id
      );

      let liked;

      if (existing) {
        db.prepare(`
          DELETE FROM likes
          WHERE user_id = ?
          AND post_id = ?
        `).run(
          req.user.id,
          post.id
        );

        liked = false;
      } else {
        db.prepare(`
          INSERT INTO likes
          (
            user_id,
            post_id
          )
          VALUES (?, ?)
        `).run(
          req.user.id,
          post.id
        );

        liked = true;

        if (
          post.user_id !== req.user.id
        ) {
          notify(
            post.user_id,
            'like',
            `${req.user.name} liked your post`
          );
        }
      }

      const likes = db.prepare(`
        SELECT COUNT(*) AS count
        FROM likes
        WHERE post_id = ?
      `).get(
        post.id
      ).count;

      res.json({
        liked,
        likes
      });

    } catch (error) {
      console.error(
        'Like error:',
        error
      );

      res.status(500).json({
        error: 'Failed to update like'
      });
    }
  }
);


/* =========================
   BOOKMARK / UNBOOKMARK
========================= */

app.post(
  '/api/posts/:id/bookmark',
  auth,
  (req, res) => {
    try {
      const post = db.prepare(`
        SELECT id
        FROM posts
        WHERE id = ?
        AND deleted = 0
      `).get(req.params.id);

      if (!post) {
        return res.status(404).json({
          error: 'Post not found'
        });
      }

      const existing = db.prepare(`
        SELECT 1
        FROM bookmarks
        WHERE user_id = ?
        AND post_id = ?
      `).get(
        req.user.id,
        post.id
      );

      let bookmarked;

      if (existing) {
        db.prepare(`
          DELETE FROM bookmarks
          WHERE user_id = ?
          AND post_id = ?
        `).run(
          req.user.id,
          post.id
        );

        bookmarked = false;
      } else {
        db.prepare(`
          INSERT INTO bookmarks
          (
            user_id,
            post_id
          )
          VALUES (?, ?)
        `).run(
          req.user.id,
          post.id
        );

        bookmarked = true;
      }

      const bookmarks = db.prepare(`
        SELECT COUNT(*) AS count
        FROM bookmarks
        WHERE post_id = ?
      `).get(
        post.id
      ).count;

      res.json({
        bookmarked,
        bookmarks
      });

    } catch (error) {
      console.error(
        'Bookmark error:',
        error
      );

      res.status(500).json({
        error: 'Failed to update bookmark'
      });
    }
  }
);


/* =========================
   SHARE
========================= */

app.post(
  '/api/posts/:id/share',
  auth,
  (req, res) => {
    try {
      const post = db.prepare(`
        SELECT id
        FROM posts
        WHERE id = ?
        AND deleted = 0
      `).get(req.params.id);

      if (!post) {
        return res.status(404).json({
          error: 'Post not found'
        });
      }

      db.prepare(`
        UPDATE posts
        SET share_count =
          COALESCE(share_count, 0) + 1
        WHERE id = ?
      `).run(
        post.id
      );

      const shareCount = db.prepare(`
        SELECT COALESCE(share_count, 0)
        AS share_count
        FROM posts
        WHERE id = ?
      `).get(
        post.id
      ).share_count;

      res.json({
        message: 'Share recorded',
        shareCount
      });

    } catch (error) {
      console.error(
        'Share error:',
        error
      );

      res.status(500).json({
        error: 'Failed to record share'
      });
    }
  }
);


/* =========================
   COMMENTS
========================= */

app.post(
  '/api/posts/:id/comment',
  auth,
  (req, res) => {
    try {
      if (
        Number(req.user.reputation || 0) < 50
      ) {
        return res.status(403).json({
          error:
            'Commenting requires 50 reputation points'
        });
      }

      const content = cleanText(
        req.body.content || ''
      ).trim();

      if (!content) {
        return res.status(400).json({
          error: 'Comment required'
        });
      }

      const post = db.prepare(`
        SELECT *
        FROM posts
        WHERE id = ?
        AND deleted = 0
      `).get(req.params.id);

      if (!post) {
        return res.status(404).json({
          error: 'Post not found'
        });
      }

      let parentId =
        req.body.parent_id || null;

      /*
       * Verify parent comment belongs
       * to the same post.
       */
      if (parentId) {
        const parent = db.prepare(`
          SELECT id
          FROM comments
          WHERE id = ?
          AND post_id = ?
        `).get(
          parentId,
          post.id
        );

        if (!parent) {
          return res.status(400).json({
            error:
              'Invalid parent comment'
          });
        }
      }

      const commentId = id();

      db.prepare(`
        INSERT INTO comments
        (
          id,
          post_id,
          user_id,
          content,
          parent_id
        )
        VALUES (?, ?, ?, ?, ?)
      `).run(
        commentId,
        post.id,
        req.user.id,
        content,
        parentId
      );

      if (
        post.user_id !== req.user.id
      ) {
        notify(
          post.user_id,
          'comment',
          `${req.user.name} commented on your post`
        );
      }

      const comment = db.prepare(`
        SELECT
          c.*,
          u.name,
          u.email
        FROM comments c
        JOIN users u
          ON u.id = c.user_id
        WHERE c.id = ?
      `).get(commentId);

      res.status(201).json({
        id: commentId,
        comment
      });

    } catch (error) {
      console.error(
        'Comment error:',
        error
      );

      res.status(500).json({
        error: 'Failed to add comment'
      });
    }
  }
);


/* =========================
   GET COMMENTS
========================= */

app.get(
  '/api/posts/:id/comments',
  (req, res) => {
    try {
      const post = db.prepare(`
        SELECT id
        FROM posts
        WHERE id = ?
        AND deleted = 0
      `).get(req.params.id);

      if (!post) {
        return res.status(404).json({
          error: 'Post not found'
        });
      }

      const comments = db.prepare(`
        SELECT
          c.*,
          u.name,
          u.email
        FROM comments c
        JOIN users u
          ON u.id = c.user_id
        WHERE c.post_id = ?
        ORDER BY
          c.created_at ASC
      `).all(
        post.id
      );

      res.json(comments);

    } catch (error) {
      console.error(
        'Get comments error:',
        error
      );

      res.status(500).json({
        error: 'Failed to load comments'
      });
    }
  }
);


/* =========================
   DELETE COMMENT
========================= */

app.delete(
  '/api/comments/:id',
  auth,
  (req, res) => {
    try {
      const comment = db.prepare(`
        SELECT *
        FROM comments
        WHERE id = ?
      `).get(req.params.id);

      if (!comment) {
        return res.status(404).json({
          error: 'Comment not found'
        });
      }

      const allowed =
        comment.user_id === req.user.id ||
        req.user.role === 'admin';

      if (!allowed) {
        return res.status(403).json({
          error:
            'You cannot delete this comment'
        });
      }

      db.prepare(`
        DELETE FROM comments
        WHERE id = ?
      `).run(
        comment.id
      );

      res.json({
        message: 'Comment deleted'
      });

    } catch (error) {
      console.error(
        'Delete comment error:',
        error
      );

      res.status(500).json({
        error: 'Failed to delete comment'
      });
    }
  }
);


/* =========================
   FOLLOW / UNFOLLOW
========================= */

app.post(
  '/api/users/:id/follow',
  auth,
  (req, res) => {
    try {
      const targetId =
        String(req.params.id);

      if (
        targetId === req.user.id
      ) {
        return res.status(400).json({
          error:
            'Cannot follow yourself'
        });
      }

      const target = db.prepare(`
        SELECT id, name, suspended
        FROM users
        WHERE id = ?
      `).get(targetId);

      if (
        !target ||
        target.suspended
      ) {
        return res.status(404).json({
          error: 'User not found'
        });
      }

      const existing = db.prepare(`
        SELECT 1
        FROM follows
        WHERE follower_id = ?
        AND following_id = ?
      `).get(
        req.user.id,
        target.id
      );

      let following;

      if (existing) {
        db.prepare(`
          DELETE FROM follows
          WHERE follower_id = ?
          AND following_id = ?
        `).run(
          req.user.id,
          target.id
        );

        following = false;
      } else {
        db.prepare(`
          INSERT INTO follows
          (
            follower_id,
            following_id
          )
          VALUES (?, ?)
        `).run(
          req.user.id,
          target.id
        );

        following = true;

        notify(
          target.id,
          'follow',
          `${req.user.name} started following you`
        );
      }

      const followers = db.prepare(`
        SELECT COUNT(*) AS count
        FROM follows
        WHERE following_id = ?
      `).get(
        target.id
      ).count;

      res.json({
        following,
        followers
      });

    } catch (error) {
      console.error(
        'Follow error:',
        error
      );

      res.status(500).json({
        error: 'Failed to update follow'
      });
    }
  }
);


/* =========================
   GET USER FOLLOWERS
========================= */

app.get(
  '/api/users/:id/followers',
  (req, res) => {
    try {
      const followers = db.prepare(`
        SELECT
          u.id,
          u.name,
          u.email,
          u.reputation
        FROM follows f
        JOIN users u
          ON u.id = f.follower_id
        WHERE f.following_id = ?
        AND u.suspended = 0
        ORDER BY u.name ASC
      `).all(
        req.params.id
      );

      res.json({
        followers
      });

    } catch (error) {
      console.error(
        'Followers error:',
        error
      );

      res.status(500).json({
        error: 'Failed to load followers'
      });
    }
  }
);


/* =========================
   GET FOLLOWING
========================= */

app.get(
  '/api/users/:id/following',
  (req, res) => {
    try {
      const following = db.prepare(`
        SELECT
          u.id,
          u.name,
          u.email,
          u.reputation
        FROM follows f
        JOIN users u
          ON u.id = f.following_id
        WHERE f.follower_id = ?
        AND u.suspended = 0
        ORDER BY u.name ASC
      `).all(
        req.params.id
      );

      res.json({
        following
      });

    } catch (error) {
      console.error(
        'Following error:',
        error
      );

      res.status(500).json({
        error: 'Failed to load following'
      });
    }
  }
);


/* =========================
   FOLLOW STATUS
========================= */

app.get(
  '/api/users/:id/follow-status',
  optional,
  (req, res) => {
    try {
      if (!req.user) {
        return res.json({
          following: false
        });
      }

      if (
        req.params.id === req.user.id
      ) {
        return res.json({
          following: false,
          self: true
        });
      }

      const exists = db.prepare(`
        SELECT 1
        FROM follows
        WHERE follower_id = ?
        AND following_id = ?
      `).get(
        req.user.id,
        req.params.id
      );

      res.json({
        following: !!exists,
        self: false
      });

    } catch (error) {
      console.error(
        'Follow status error:',
        error
      );

      res.status(500).json({
        error:
          'Failed to check follow status'
      });
    }
  }
);
/* =========================================================
   PART 4
   REPORTS
   ADMIN
   NOTIFICATIONS
========================================================= */


/* =========================
   REPORT POST
========================= */

app.post(
  '/api/posts/:id/report',
  auth,
  (req, res) => {
    try {
      const post = db.prepare(`
        SELECT
          id,
          user_id,
          deleted
        FROM posts
        WHERE id = ?
      `).get(req.params.id);

      if (!post || post.deleted) {
        return res.status(404).json({
          error: 'Post not found'
        });
      }

      /*
       * Prevent users from reporting
       * the same post repeatedly.
       */
      const existingReport = db.prepare(`
        SELECT id
        FROM reports
        WHERE post_id = ?
        AND reporter_id = ?
      `).get(
        post.id,
        req.user.id
      );

      if (existingReport) {
        return res.status(409).json({
          error:
            'You have already reported this post'
        });
      }

      const reason = cleanText(
        req.body.reason ||
        'Inappropriate content'
      ).trim();

      if (!reason) {
        return res.status(400).json({
          error: 'Report reason is required'
        });
      }

      db.prepare(`
        INSERT INTO reports
        (
          id,
          post_id,
          reporter_id,
          reason,
          status
        )
        VALUES (?, ?, ?, ?, ?)
      `).run(
        id(),
        post.id,
        req.user.id,
        reason,
        'pending'
      );

      /*
       * Notify administrators.
       */
      const admins = db.prepare(`
        SELECT id
        FROM users
        WHERE role = 'admin'
        AND suspended = 0
      `).all();

      for (const admin of admins) {
        if (admin.id !== req.user.id) {
          notify(
            admin.id,
            'report',
            `${req.user.name} reported a post`
          );
        }
      }

      res.status(201).json({
        message: 'Report submitted'
      });

    } catch (error) {
      console.error(
        'Report error:',
        error
      );

      res.status(500).json({
        error: 'Failed to submit report'
      });
    }
  }
);


/* =========================
   ADMIN MIDDLEWARE
========================= */

function adminOnly(req, res, next) {
  if (
    !req.user ||
    req.user.role !== 'admin'
  ) {
    return res.status(403).json({
      error: 'Admin only'
    });
  }

  next();
}


/* =========================
   ADMIN - REPORTS
========================= */

app.get(
  '/api/admin/reports',
  auth,
  adminOnly,
  (req, res) => {
    try {
      const reports = db.prepare(`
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

        JOIN posts p
          ON p.id = r.post_id

        JOIN users reporter
          ON reporter.id = r.reporter_id

        JOIN users owner
          ON owner.id = p.user_id

        ORDER BY
          r.created_at DESC
      `).all();

      res.json(reports);

    } catch (error) {
      console.error(
        'Admin reports error:',
        error
      );

      res.status(500).json({
        error: 'Failed to load reports'
      });
    }
  }
);


/* =========================
   ADMIN - UPDATE REPORT
========================= */

app.patch(
  '/api/admin/reports/:id',
  auth,
  adminOnly,
  (req, res) => {
    try {
      const report = db.prepare(`
        SELECT *
        FROM reports
        WHERE id = ?
      `).get(req.params.id);

      if (!report) {
        return res.status(404).json({
          error: 'Report not found'
        });
      }

      const allowedStatuses = [
        'pending',
        'reviewed',
        'resolved',
        'rejected'
      ];

      const status = String(
        req.body.status || ''
      ).trim().toLowerCase();

      if (
        !allowedStatuses.includes(status)
      ) {
        return res.status(400).json({
          error:
            'Invalid report status'
        });
      }

      db.prepare(`
        UPDATE reports
        SET status = ?
        WHERE id = ?
      `).run(
        status,
        report.id
      );

      res.json({
        message:
          'Report status updated',
        status
      });

    } catch (error) {
      console.error(
        'Update report error:',
        error
      );

      res.status(500).json({
        error:
          'Failed to update report'
      });
    }
  }
);


/* =========================
   ADMIN - REMOVE POST
========================= */

app.post(
  '/api/admin/posts/:id/remove',
  auth,
  adminOnly,
  (req, res) => {
    try {
      const post = db.prepare(`
        SELECT *
        FROM posts
        WHERE id = ?
      `).get(req.params.id);

      if (!post) {
        return res.status(404).json({
          error: 'Post not found'
        });
      }

      if (post.deleted) {
        return res.status(400).json({
          error: 'Post is already removed'
        });
      }

      db.prepare(`
        UPDATE posts
        SET
          deleted = 1,
          updated_at = CURRENT_TIMESTAMP
        WHERE id = ?
      `).run(post.id);

      /*
       * Deduct reputation from
       * the post owner.
       */
      rep(
        post.user_id,
        -10,
        'Content removed by administrator',
        req.user.id
      );

      /*
       * Record admin action.
       */
      db.prepare(`
        INSERT INTO admin_actions
        (
          id,
          admin_id,
          post_id,
          action
        )
        VALUES (?, ?, ?, ?)
      `).run(
        id(),
        req.user.id,
        post.id,
        'remove'
      );

      /*
       * Notify post owner.
       */
      if (
        post.user_id !== req.user.id
      ) {
        notify(
          post.user_id,
          'admin',
          'Your post was removed by an administrator'
        );
      }

      res.json({
        message:
          'Post removed and reputation deducted'
      });

    } catch (error) {
      console.error(
        'Admin remove post error:',
        error
      );

      res.status(500).json({
        error:
          'Failed to remove post'
      });
    }
  }
);


/* =========================
   ADMIN - SUSPEND USER
========================= */

app.post(
  '/api/admin/users/:id/suspend',
  auth,
  adminOnly,
  (req, res) => {
    try {
      const user = db.prepare(`
        SELECT
          id,
          name,
          role,
          suspended
        FROM users
        WHERE id = ?
      `).get(req.params.id);

      if (!user) {
        return res.status(404).json({
          error: 'User not found'
        });
      }

      /*
       * Prevent an administrator from
       * accidentally suspending themselves.
       */
      if (
        user.id === req.user.id
      ) {
        return res.status(400).json({
          error:
            'You cannot suspend yourself'
        });
      }

      /*
       * Prevent suspension of another admin.
       */
      if (
        user.role === 'admin'
      ) {
        return res.status(403).json({
          error:
            'Administrators cannot be suspended from this endpoint'
        });
      }

      if (user.suspended) {
        return res.status(400).json({
          error:
            'User is already suspended'
        });
      }

      db.prepare(`
        UPDATE users
        SET suspended = 1
        WHERE id = ?
      `).run(user.id);

      /*
       * Revoke all active sessions.
       */
      db.prepare(`
        UPDATE login_sessions
        SET revoked = 1
        WHERE user_id = ?
      `).run(user.id);

      notify(
        user.id,
        'account',
        'Your DevCommunity account has been suspended by an administrator'
      );

      res.json({
        message: 'User suspended'
      });

    } catch (error) {
      console.error(
        'Suspend user error:',
        error
      );

      res.status(500).json({
        error:
          'Failed to suspend user'
      });
    }
  }
);


/* =========================
   ADMIN - UNSUSPEND USER
========================= */

app.post(
  '/api/admin/users/:id/unsuspend',
  auth,
  adminOnly,
  (req, res) => {
    try {
      const user = db.prepare(`
        SELECT
          id,
          suspended
        FROM users
        WHERE id = ?
      `).get(req.params.id);

      if (!user) {
        return res.status(404).json({
          error: 'User not found'
        });
      }

      if (!user.suspended) {
        return res.status(400).json({
          error:
            'User is not suspended'
        });
      }

      db.prepare(`
        UPDATE users
        SET suspended = 0
        WHERE id = ?
      `).run(user.id);

      notify(
        user.id,
        'account',
        'Your DevCommunity account has been restored'
      );

      res.json({
        message: 'User unsuspended'
      });

    } catch (error) {
      console.error(
        'Unsuspend user error:',
        error
      );

      res.status(500).json({
        error:
          'Failed to unsuspend user'
      });
    }
  }
);


/* =========================
   ADMIN - CLEAN DUPLICATE POSTS
========================= */

app.post(
  '/api/admin/cleanup-duplicates',
  auth,
  adminOnly,
  (req, res) => {
    try {
      const duplicates = db.prepare(`
        SELECT
          user_id,
          content,
          code,
          project_url,
          image,
          COUNT(*) AS total
        FROM posts
        WHERE deleted = 0
        GROUP BY
          user_id,
          content,
          code,
          project_url,
          image
        HAVING COUNT(*) > 1
      `).all();

      let removed = 0;

      const transaction = db.transaction(() => {
        for (const group of duplicates) {
          const posts = db.prepare(`
            SELECT id
            FROM posts
            WHERE user_id = ?
              AND content = ?
              AND COALESCE(code, '') =
                  COALESCE(?, '')
              AND COALESCE(project_url, '') =
                  COALESCE(?, '')
              AND COALESCE(image, '') =
                  COALESCE(?, '')
              AND deleted = 0
            ORDER BY
              created_at ASC,
              rowid ASC
          `).all(
            group.user_id,
            group.content,
            group.code,
            group.project_url,
            group.image
          );

          /*
           * Keep the oldest copy.
           * Delete the remaining duplicates.
           */
          for (
            let i = 1;
            i < posts.length;
            i++
          ) {
            db.prepare(`
              UPDATE posts
              SET
                deleted = 1,
                updated_at = CURRENT_TIMESTAMP
              WHERE id = ?
            `).run(
              posts[i].id
            );

            removed++;
          }
        }
      });

      transaction();

      res.json({
        message:
          'Duplicate cleanup completed',
        removed
      });

    } catch (error) {
      console.error(
        'Duplicate cleanup error:',
        error
      );

      res.status(500).json({
        error:
          'Failed to clean duplicate posts'
      });
    }
  }
);


/* =========================
   ADMIN - LIST USERS
========================= */

app.get(
  '/api/admin/users',
  auth,
  adminOnly,
  (req, res) => {
    try {
      const users = db.prepare(`
        SELECT
          id,
          name,
          email,
          phone,
          role,
          reputation,
          suspended,
          language,
          created_at
        FROM users
        ORDER BY
          created_at DESC
      `).all();

      res.json(users);

    } catch (error) {
      console.error(
        'Admin users error:',
        error
      );

      res.status(500).json({
        error:
          'Failed to load users'
      });
    }
  }
);


/* =========================
   ADMIN - STATISTICS
========================= */

app.get(
  '/api/admin/stats',
  auth,
  adminOnly,
  (req, res) => {
    try {
      const users = db.prepare(`
        SELECT COUNT(*) AS c
        FROM users
      `).get().c;

      const posts = db.prepare(`
        SELECT COUNT(*) AS c
        FROM posts
        WHERE deleted = 0
      `).get().c;

      const comments = db.prepare(`
        SELECT COUNT(*) AS c
        FROM comments
      `).get().c;

      const reports = db.prepare(`
        SELECT COUNT(*) AS c
        FROM reports
        WHERE status = 'pending'
      `).get().c;

      const activeSubscriptions =
        db.prepare(`
          SELECT COUNT(*) AS c
          FROM subscriptions
          WHERE status = 'active'
          AND plan_id != 'free'
        `).get().c;

      const likes = db.prepare(`
        SELECT COUNT(*) AS c
        FROM likes
      `).get().c;

      const follows = db.prepare(`
        SELECT COUNT(*) AS c
        FROM follows
      `).get().c;

      res.json({
        users,
        posts,
        comments,
        reports,
        subscriptions:
          activeSubscriptions,
        likes,
        follows
      });

    } catch (error) {
      console.error(
        'Admin stats error:',
        error
      );

      res.status(500).json({
        error:
          'Failed to load statistics'
      });
    }
  }
);


/* =========================
   ADMIN - ACTION HISTORY
========================= */

app.get(
  '/api/admin/actions',
  auth,
  adminOnly,
  (req, res) => {
    try {
      const actions = db.prepare(`
        SELECT
          a.*,
          u.name AS admin_name,
          p.content AS post_content
        FROM admin_actions a

        JOIN users u
          ON u.id = a.admin_id

        LEFT JOIN posts p
          ON p.id = a.post_id

        ORDER BY
          a.created_at DESC
        LIMIT 200
      `).all();

      res.json(actions);

    } catch (error) {
      console.error(
        'Admin actions error:',
        error
      );

      res.status(500).json({
        error:
          'Failed to load admin actions'
      });
    }
  }
);


/* =========================================================
   NOTIFICATIONS
========================================================= */


/* =========================
   GET NOTIFICATIONS
========================= */

app.get(
  '/api/notifications',
  auth,
  (req, res) => {
    try {
      const notifications = db.prepare(`
        SELECT *
        FROM notifications
        WHERE user_id = ?
        ORDER BY
          created_at DESC
        LIMIT 100
      `).all(
        req.user.id
      );

      res.json(
        notifications
      );

    } catch (error) {
      console.error(
        'Notifications error:',
        error
      );

      res.status(500).json({
        error:
          'Failed to load notifications'
      });
    }
  }
);


/* =========================
   GET UNREAD NOTIFICATIONS
========================= */

app.get(
  '/api/notifications/unread',
  auth,
  (req, res) => {
    try {
      const notifications = db.prepare(`
        SELECT *
        FROM notifications
        WHERE user_id = ?
        AND read = 0
        ORDER BY
          created_at DESC
        LIMIT 100
      `).all(
        req.user.id
      );

      res.json({
        notifications,
        count: notifications.length
      });

    } catch (error) {
      console.error(
        'Unread notifications error:',
        error
      );

      res.status(500).json({
        error:
          'Failed to load unread notifications'
      });
    }
  }
);


/* =========================
   MARK ALL NOTIFICATIONS READ
========================= */

app.post(
  '/api/notifications/read',
  auth,
  (req, res) => {
    try {
      db.prepare(`
        UPDATE notifications
        SET read = 1
        WHERE user_id = ?
      `).run(
        req.user.id
      );

      res.json({
        message:
          'Notifications marked as read'
      });

    } catch (error) {
      console.error(
        'Mark notifications read error:',
        error
      );

      res.status(500).json({
        error:
          'Failed to mark notifications as read'
      });
    }
  }
);


/* =========================
   MARK ONE NOTIFICATION READ
========================= */

app.post(
  '/api/notifications/:id/read',
  auth,
  (req, res) => {
    try {
      const result = db.prepare(`
        UPDATE notifications
        SET read = 1
        WHERE id = ?
        AND user_id = ?
      `).run(
        req.params.id,
        req.user.id
      );

      if (!result.changes) {
        return res.status(404).json({
          error:
            'Notification not found'
        });
      }

      res.json({
        message:
          'Notification marked as read'
      });

    } catch (error) {
      console.error(
        'Mark notification read error:',
        error
      );

      res.status(500).json({
        error:
          'Failed to mark notification as read'
      });
    }
  }
);


/* =========================
   DELETE NOTIFICATION
========================= */

app.delete(
  '/api/notifications/:id',
  auth,
  (req, res) => {
    try {
      const result = db.prepare(`
        DELETE FROM notifications
        WHERE id = ?
        AND user_id = ?
      `).run(
        req.params.id,
        req.user.id
      );

      if (!result.changes) {
        return res.status(404).json({
          error:
            'Notification not found'
        });
      }

      res.json({
        message:
          'Notification deleted'
      });

    } catch (error) {
      console.error(
        'Delete notification error:',
        error
      );

      res.status(500).json({
        error:
          'Failed to delete notification'
      });
    }
  }
);
/* =========================================================
   QUESTIONS / ANSWERS
========================================================= */

app.post('/api/questions', auth, (req, res) => {
  try {
    const plan = currentPlan(req.user.id);

    const title = cleanText(req.body.title || '').trim();
    const body = cleanText(req.body.body || '').trim();

    if (!title || !body) {
      return res.status(400).json({
        error: 'Title and body are required'
      });
    }

    const start = new Date();
    start.setHours(0, 0, 0, 0);

    const countRow = db.prepare(`
      SELECT COUNT(*) AS c
      FROM questions
      WHERE user_id=? AND created_at>=?
    `).get(
      req.user.id,
      start.toISOString()
    );

    const count = Number(countRow?.c || 0);

    if (
      plan &&
      plan.question_limit !== -1 &&
      count >= Number(plan.question_limit)
    ) {
      return res.status(403).json({
        error: `Daily question limit reached for ${plan.name} plan`
      });
    }

    const questionId = id();

    db.prepare(`
      INSERT INTO questions
      (id, user_id, title, body)
      VALUES (?, ?, ?, ?)
    `).run(
      questionId,
      req.user.id,
      title,
      body
    );

    res.status(201).json({
      message: 'Question created',
      id: questionId
    });

  } catch (error) {
    console.error('Create question error:', error);

    res.status(500).json({
      error: 'Failed to create question'
    });
  }
});


/* =========================================================
   GET QUESTIONS
========================================================= */

app.get('/api/questions', optional, (req, res) => {
  try {
    const page = Math.max(
      1,
      Number(req.query.page) || 1
    );

    const limit = Math.min(
      50,
      Math.max(
        1,
        Number(req.query.limit) || 20
      )
    );

    const offset = (page - 1) * limit;

    const questions = db.prepare(`
      SELECT
        q.*,
        u.name AS author_name,
        u.email AS author_email,

        (
          SELECT COUNT(*)
          FROM answers a
          WHERE a.question_id=q.id
            AND a.deleted=0
        ) AS answer_count,

        (
          SELECT COUNT(*)
          FROM votes v
          WHERE v.target_type='question'
            AND v.target_id=q.id
            AND v.value=1
        ) AS upvotes,

        (
          SELECT COUNT(*)
          FROM votes v
          WHERE v.target_type='question'
            AND v.target_id=q.id
            AND v.value=-1
        ) AS downvotes

      FROM questions q
      JOIN users u ON u.id=q.user_id
      WHERE COALESCE(q.deleted,0)=0
      ORDER BY q.created_at DESC
      LIMIT ? OFFSET ?
    `).all(
      limit,
      offset
    );

    res.json({
      questions,
      page,
      hasMore: questions.length === limit
    });

  } catch (error) {
    console.error('Get questions error:', error);

    res.status(500).json({
      error: 'Failed to load questions'
    });
  }
});


/* =========================================================
   GET SINGLE QUESTION
========================================================= */

app.get('/api/questions/:id', optional, (req, res) => {
  try {
    const question = db.prepare(`
      SELECT
        q.*,
        u.name AS author_name,
        u.email AS author_email
      FROM questions q
      JOIN users u ON u.id=q.user_id
      WHERE q.id=?
        AND COALESCE(q.deleted,0)=0
    `).get(req.params.id);

    if (!question) {
      return res.status(404).json({
        error: 'Question not found'
      });
    }

    const answers = db.prepare(`
      SELECT
        a.*,
        u.name AS author_name,
        u.email AS author_email
      FROM answers a
      JOIN users u ON u.id=a.user_id
      WHERE a.question_id=?
        AND COALESCE(a.deleted,0)=0
      ORDER BY
        a.accepted DESC,
        a.created_at ASC
    `).all(req.params.id);

    res.json({
      question,
      answers
    });

  } catch (error) {
    console.error('Get question error:', error);

    res.status(500).json({
      error: 'Failed to load question'
    });
  }
});


/* =========================================================
   CREATE ANSWER
========================================================= */

app.post('/api/answers', auth, (req, res) => {
  try {
    const questionId = String(
      req.body.questionId ||
      req.body.question_id ||
      ''
    ).trim();

    const body = cleanText(
      req.body.body || ''
    ).trim();

    if (!questionId) {
      return res.status(400).json({
        error: 'Question ID is required'
      });
    }

    if (!body) {
      return res.status(400).json({
        error: 'Answer body is required'
      });
    }

    // Find question
    const question = db.prepare(`
      SELECT *
      FROM questions
      WHERE id=?
    `).get(questionId);

    if (!question) {
      return res.status(404).json({
        error: 'Question not found'
      });
    }

    const answerId = id();

    // Create answer
    db.prepare(`
      INSERT INTO answers
      (
        id,
        question_id,
        user_id,
        body,
        accepted
      )
      VALUES (?, ?, ?, ?, 0)
    `).run(
      answerId,
      questionId,
      req.user.id,
      body
    );

    // Give reputation
    rep(
      req.user.id,
      5,
      'Posted an answer'
    );

    // Notify question owner
    if (question.user_id !== req.user.id) {
      notify(
        question.user_id,
        'answer',
        `${req.user.name} answered your question`
      );
    }

    // Get created answer
    const answer = db.prepare(`
      SELECT
        a.*,
        u.name AS author_name
      FROM answers a
      JOIN users u ON u.id=a.user_id
      WHERE a.id=?
    `).get(answerId);

    res.status(201).json({
      message: 'Answer posted',
      id: answerId,
      answer
    });

  } catch (error) {
    console.error('Create answer error:', error);

    res.status(500).json({
      error: 'Failed to create answer'
    });
  }
});

/* =========================================================
   ACCEPT ANSWER
========================================================= */

app.post('/api/answers/:id/accept', auth, (req, res) => {
  try {
    const answer = db.prepare(`
      SELECT *
      FROM answers
      WHERE id=?
        AND COALESCE(deleted,0)=0
    `).get(req.params.id);

    if (!answer) {
      return res.status(404).json({
        error: 'Answer not found'
      });
    }

    const question = db.prepare(`
      SELECT *
      FROM questions
      WHERE id=?
        AND COALESCE(deleted,0)=0
    `).get(answer.question_id);

    if (!question) {
      return res.status(404).json({
        error: 'Question not found'
      });
    }

    if (question.user_id !== req.user.id) {
      return res.status(403).json({
        error: 'Only the question owner can accept an answer'
      });
    }

    if (answer.accepted) {
      return res.status(400).json({
        error: 'Answer is already accepted'
      });
    }

    const transaction = db.transaction(() => {

      /* Remove previous accepted answer */
      const previous = db.prepare(`
        SELECT *
        FROM answers
        WHERE question_id=?
          AND accepted=1
          AND COALESCE(deleted,0)=0
        LIMIT 1
      `).get(question.id);

      if (previous && previous.id !== answer.id) {
        db.prepare(`
          UPDATE answers
          SET accepted=0
          WHERE id=?
        `).run(previous.id);

        rep(
          previous.user_id,
          -10,
          'Accepted answer status removed',
          req.user.id
        );
      }

      /* Accept selected answer */
      db.prepare(`
        UPDATE answers
        SET accepted=1
        WHERE id=?
      `).run(answer.id);

      rep(
        answer.user_id,
        10,
        'Answer marked accepted',
        req.user.id
      );
    });

    transaction();

    if (answer.user_id !== req.user.id) {
      notify(
        answer.user_id,
        'accepted',
        `${req.user.name} accepted your answer`
      );
    }

    res.json({
      message: 'Answer accepted'
    });

  } catch (error) {
    console.error('Accept answer error:', error);

    res.status(500).json({
      error: 'Failed to accept answer'
    });
  }
});


/* =========================================================
   DELETE ANSWER
========================================================= */

app.delete('/api/answers/:id', auth, (req, res) => {
  try {
    const answer = db.prepare(`
      SELECT *
      FROM answers
      WHERE id=?
        AND COALESCE(deleted,0)=0
    `).get(req.params.id);

    if (!answer) {
      return res.status(404).json({
        error: 'Answer not found'
      });
    }

    if (
      answer.user_id !== req.user.id &&
      req.user.role !== 'admin'
    ) {
      return res.status(403).json({
        error: 'You can only delete your own answer'
      });
    }

    db.prepare(`
      UPDATE answers
      SET deleted=1
      WHERE id=?
    `).run(answer.id);

    /*
     * Only deduct reputation if the user deletes
     * their own answer. Admin deletion should not
     * unexpectedly punish the author twice.
     */
    if (answer.user_id === req.user.id) {
      rep(
        answer.user_id,
        -5,
        'Answer deleted by user',
        req.user.id
      );
    }

    res.json({
      message: 'Answer deleted'
    });

  } catch (error) {
    console.error('Delete answer error:', error);

    res.status(500).json({
      error: 'Failed to delete answer'
    });
  }
});


/* =========================================================
   REPUTATION TRANSFER
========================================================= */

app.post('/api/reputation/transfer', auth, (req, res) => {
  try {
    const points = Number(req.body.points);

    if (!Number.isInteger(points)) {
      return res.status(400).json({
        error: 'Points must be a whole number'
      });
    }

    if (req.user.reputation <= 50) {
      return res.status(403).json({
        error: 'You need more than 50 reputation points to transfer'
      });
    }

    if (points < 1 || points > 50) {
      return res.status(400).json({
        error: 'Maximum 50 points per transaction'
      });
    }

    if (points > req.user.reputation) {
      return res.status(400).json({
        error: 'Insufficient reputation'
      });
    }

    const receiverId = String(
      req.body.receiverId ||
      req.body.receiver_id ||
      ''
    ).trim();

    if (!receiverId) {
      return res.status(400).json({
        error: 'Receiver ID is required'
      });
    }

    if (receiverId === req.user.id) {
      return res.status(400).json({
        error: 'Cannot transfer reputation to yourself'
      });
    }

    const receiver = db.prepare(`
      SELECT *
      FROM users
      WHERE id=?
        AND suspended=0
    `).get(receiverId);

    if (!receiver) {
      return res.status(404).json({
        error: 'Receiver not found'
      });
    }

    const day = new Date()
      .toISOString()
      .slice(0, 10);

    const totalRow = db.prepare(`
      SELECT COALESCE(SUM(points),0) AS s
      FROM reputation_transfers
      WHERE sender_id=?
        AND date(created_at)=?
    `).get(
      req.user.id,
      day
    );

    const total = Number(totalRow?.s || 0);

    if (total + points > 100) {
      return res.status(400).json({
        error: 'Maximum 100 points per day'
      });
    }

    const reason = cleanText(
      req.body.reason ||
      'Community reputation transfer'
    ).trim();

    const transaction = db.transaction(() => {

      rep(
        req.user.id,
        -points,
        'Reputation transfer',
        req.user.id
      );

      rep(
        receiver.id,
        points,
        'Reputation received',
        req.user.id
      );

      db.prepare(`
        INSERT INTO reputation_transfers
        (
          id,
          sender_id,
          receiver_id,
          points,
          reason
        )
        VALUES (?, ?, ?, ?, ?)
      `).run(
        id(),
        req.user.id,
        receiver.id,
        points,
        reason
      );
    });

    transaction();

    notify(
      receiver.id,
      'reputation',
      `${req.user.name} transferred ${points} reputation points to you`
    );

    res.json({
      message: 'Transfer completed',
      points,
      receiverId: receiver.id
    });

  } catch (error) {
    console.error('Reputation transfer error:', error);

    res.status(500).json({
      error: 'Failed to transfer reputation'
    });
  }
});


/* =========================================================
   REPUTATION HISTORY
========================================================= */

app.get('/api/reputation/history/:id', auth, (req, res) => {
  try {
    /*
     * Users can view their own history.
     * Admins can view anyone's history.
     */
    if (
      req.params.id !== req.user.id &&
      req.user.role !== 'admin'
    ) {
      return res.status(403).json({
        error: 'You can only view your own reputation history'
      });
    }

    const history = db.prepare(`
      SELECT *
      FROM reputation_logs
      WHERE user_id=?
      ORDER BY created_at DESC
      LIMIT 500
    `).all(req.params.id);

    res.json(history);

  } catch (error) {
    console.error('Reputation history error:', error);

    res.status(500).json({
      error: 'Failed to load reputation history'
    });
  }
});


/* =========================================================
   LANGUAGE CHANGE REQUEST
========================================================= */

app.post('/api/language/request', auth, async (req, res) => {
  try {
    const language = String(
      req.body.language || ''
    ).trim().toLowerCase();

    const supportedLanguages = [
      'en',
      'es',
      'hi',
      'pt',
      'zh',
      'fr'
    ];

    if (!supportedLanguages.includes(language)) {
      return res.status(400).json({
        error: 'Unsupported language'
      });
    }

    const channel =
      language === 'fr'
        ? 'email'
        : 'sms';

    const code = String(
      crypto.randomInt(100000, 1000000)
    );

    /*
     * Invalidate previous unused language OTPs.
     */
    db.prepare(`
      UPDATE otp_requests
      SET used=1
      WHERE user_id=?
        AND purpose='language'
        AND used=0
    `).run(req.user.id);

    db.prepare(`
      INSERT INTO otp_requests
      (
        id,
        user_id,
        channel,
        code,
        purpose
      )
      VALUES (?, ?, ?, ?, ?)
    `).run(
      id(),
      req.user.id,
      channel,
      code,
      'language'
    );

    if (channel === 'email') {

      await sendMail(
        req.user.email,
        'Language verification OTP',
        `Your DevCommunity language verification OTP is ${code}.`
      );

    } else {

      /*
       * SMS provider can be integrated later.
       * Do not expose OTP in production responses.
       */
      console.log(
        `[SMS DEMO] ${req.user.phone || 'No phone'}: ${code}`
      );
    }

    res.json({
      message: 'OTP sent',
      channel,
      ...(process.env.NODE_ENV === 'production'
        ? {}
        : { demoOtp: code })
    });

  } catch (error) {
    console.error('Language OTP request error:', error);

    res.status(500).json({
      error: 'Failed to send language verification OTP'
    });
  }
});


/* =========================================================
   LANGUAGE OTP VERIFY
========================================================= */

app.post('/api/language/verify', auth, (req, res) => {
  try {
    const language = String(
      req.body.language || ''
    ).trim().toLowerCase();

    const otp = String(
      req.body.otp || ''
    ).trim();

    const supportedLanguages = [
      'en',
      'es',
      'hi',
      'pt',
      'zh',
      'fr'
    ];

    if (!supportedLanguages.includes(language)) {
      return res.status(400).json({
        error: 'Unsupported language'
      });
    }

    if (!/^\d{6}$/.test(otp)) {
      return res.status(400).json({
        error: 'Invalid OTP'
      });
    }

    const record = db.prepare(`
      SELECT *
      FROM otp_requests
      WHERE user_id=?
        AND purpose='language'
        AND used=0
      ORDER BY created_at DESC
      LIMIT 1
    `).get(req.user.id);

    if (!record || record.code !== otp) {
      return res.status(400).json({
        error: 'Invalid OTP'
      });
    }

    /*
     * OTP expires after 10 minutes.
     */
    const createdAt = new Date(record.created_at);

    if (
      Number.isNaN(createdAt.getTime()) ||
      Date.now() - createdAt.getTime() > 10 * 60 * 1000
    ) {
      db.prepare(`
        UPDATE otp_requests
        SET used=1
        WHERE id=?
      `).run(record.id);

      return res.status(400).json({
        error: 'OTP expired'
      });
    }

    db.prepare(`
      UPDATE otp_requests
      SET used=1
      WHERE id=?
    `).run(record.id);

    db.prepare(`
      UPDATE users
      SET language=?
      WHERE id=?
    `).run(
      language,
      req.user.id
    );

    res.json({
      message: 'Language changed',
      language
    });

  } catch (error) {
    console.error('Language verification error:', error);

    res.status(500).json({
      error: 'Failed to verify language OTP'
    });
  }
});


/* =========================================================
   REPUTATION VOTING
========================================================= */

app.post('/api/targets/:type/:id/vote', auth, (req, res) => {
  try {
    const type = String(
      req.params.type || ''
    ).trim();

    const value = Number(
      req.body.value
    );

    if (
      !['answer', 'question'].includes(type) ||
      ![1, -1].includes(value)
    ) {
      return res.status(400).json({
        error: 'Invalid vote'
      });
    }

    /*
     * Table name cannot be parameterized in SQLite,
     * so we use a fixed whitelist above.
     */
    const table =
      type === 'answer'
        ? 'answers'
        : 'questions';

    const target = db.prepare(`
      SELECT *
      FROM ${table}
      WHERE id=?
    `).get(req.params.id);

    if (!target) {
      return res.status(404).json({
        error: 'Target not found'
      });
    }

    if (
      type === 'answer' &&
      Number(target.deleted || 0) === 1
    ) {
      return res.status(404).json({
        error: 'Target not found'
      });
    }

    if (
      type === 'question' &&
      Number(target.deleted || 0) === 1
    ) {
      return res.status(404).json({
        error: 'Target not found'
      });
    }

    const ownerId = target.user_id;

    if (ownerId === req.user.id) {
      return res.status(400).json({
        error: 'Cannot vote on your own content'
      });
    }

    const oldVote = db.prepare(`
      SELECT value
      FROM votes
      WHERE user_id=?
        AND target_type=?
        AND target_id=?
    `).get(
      req.user.id,
      type,
      req.params.id
    );

    /*
     * Remove existing vote if same vote is clicked.
     */
    if (
      oldVote &&
      Number(oldVote.value) === value
    ) {

      db.prepare(`
        DELETE FROM votes
        WHERE user_id=?
          AND target_type=?
          AND target_id=?
      `).run(
        req.user.id,
        type,
        req.params.id
      );

      if (value === -1) {
        rep(
          ownerId,
          2,
          'Downvote removed',
          req.user.id
        );
      } else {
        rep(
          ownerId,
          -1,
          'Upvote removed',
          req.user.id
        );
      }

    } else if (oldVote) {

      /*
       * Change vote.
       */
      const oldValue = Number(
        oldVote.value
      );

      db.prepare(`
        UPDATE votes
        SET value=?
        WHERE user_id=?
          AND target_type=?
          AND target_id=?
      `).run(
        value,
        req.user.id,
        type,
        req.params.id
      );

      /*
       * Reverse the old reputation effect
       * and apply the new effect.
       */
      let reputationChange = 0;

      if (oldValue === 1 && value === -1) {
        reputationChange = -3;
      } else if (
        oldValue === -1 &&
        value === 1
      ) {
        reputationChange = 3;
      }

      if (reputationChange !== 0) {
        rep(
          ownerId,
          reputationChange,
          'Vote changed',
          req.user.id
        );
      }

    } else {

      /*
       * New vote.
       */
      db.prepare(`
        INSERT INTO votes
        (
          id,
          user_id,
          target_type,
          target_id,
          value
        )
        VALUES (?, ?, ?, ?, ?)
      `).run(
        id(),
        req.user.id,
        type,
        req.params.id,
        value
      );

      if (value === -1) {
        rep(
          ownerId,
          -2,
          'Received downvote',
          req.user.id
        );
      } else {
        rep(
          ownerId,
          1,
          'Received upvote',
          req.user.id
        );
      }
    }

    /*
     * Achievement:
     * Answer reaches 5 upvotes.
     */
    if (type === 'answer') {

      const countRow = db.prepare(`
        SELECT COUNT(*) AS c
        FROM votes
        WHERE target_type='answer'
          AND target_id=?
          AND value=1
      `).get(req.params.id);

      const count = Number(
        countRow?.c || 0
      );

      const reason =
        `Answer reached 5 upvotes:${req.params.id}`;

      if (count >= 5) {

        const alreadyAwarded = db.prepare(`
          SELECT 1
          FROM reputation_logs
          WHERE user_id=?
            AND reason=?
          LIMIT 1
        `).get(
          ownerId,
          reason
        );

        if (!alreadyAwarded) {
          rep(
            ownerId,
            5,
            reason,
            req.user.id
          );
        }
      }
    }

    /*
     * Achievement:
     * Question reaches 10 upvotes.
     */
    if (type === 'question') {

      const countRow = db.prepare(`
        SELECT COUNT(*) AS c
        FROM votes
        WHERE target_type='question'
          AND target_id=?
          AND value=1
      `).get(req.params.id);

      const count = Number(
        countRow?.c || 0
      );

      const reason =
        `Question reached 10 upvotes:${req.params.id}`;

      if (count >= 10) {

        const alreadyAwarded = db.prepare(`
          SELECT 1
          FROM reputation_logs
          WHERE user_id=?
            AND reason=?
          LIMIT 1
        `).get(
          ownerId,
          reason
        );

        if (!alreadyAwarded) {
          rep(
            ownerId,
            2,
            reason,
            req.user.id
          );
        }
      }
    }

    const result = db.prepare(`
      SELECT
        COALESCE(
          SUM(
            CASE
              WHEN value=1 THEN 1
              ELSE 0
            END
          ),
          0
        ) AS upvotes,

        COALESCE(
          SUM(
            CASE
              WHEN value=-1 THEN 1
              ELSE 0
            END
          ),
          0
        ) AS downvotes

      FROM votes
      WHERE target_type=?
        AND target_id=?
    `).get(
      type,
      req.params.id
    );

    const currentVote = db.prepare(`
      SELECT value
      FROM votes
      WHERE user_id=?
        AND target_type=?
        AND target_id=?
    `).get(
      req.user.id,
      type,
      req.params.id
    );

    res.json({
      message: 'Vote recorded',
      vote: currentVote
        ? Number(currentVote.value)
        : 0,
      upvotes: Number(result?.upvotes || 0),
      downvotes: Number(result?.downvotes || 0)
    });

  } catch (error) {
    console.error('Vote error:', error);

    res.status(500).json({
      error: 'Failed to record vote'
    });
  }
});


/* =========================================================
   REPUTATION TRANSFER HISTORY
========================================================= */

app.get(
  '/api/reputation/transfers',
  auth,
  (req, res) => {
    try {
      const transfers = db.prepare(`
        SELECT
          rt.*,
          s.name AS sender_name,
          r.name AS receiver_name
        FROM reputation_transfers rt
        JOIN users s
          ON s.id=rt.sender_id
        JOIN users r
          ON r.id=rt.receiver_id
        WHERE rt.sender_id=?
           OR rt.receiver_id=?
        ORDER BY rt.created_at DESC
        LIMIT 500
      `).all(
        req.user.id,
        req.user.id
      );

      res.json(transfers);

    } catch (error) {
      console.error(
        'Reputation transfers error:',
        error
      );

      res.status(500).json({
        error: 'Failed to load reputation transfers'
      });
    }
  }
);


/* =========================================================
   REPUTATION PRIVILEGES
========================================================= */

app.get(
  '/api/reputation/privileges',
  auth,
  (req, res) => {
    const reputation = Number(
      req.user.reputation || 0
    );

    res.json({
      reputation,

      commenting:
        reputation >= 50,

      editing:
        reputation >= 100,

      closeVoting:
        reputation >= 250,

      reporting:
        reputation >= 500
    });
  }
);


/* =========================================================
   END OF PART 5
========================================================= */


/* =========================================================
   ERROR HANDLER
========================================================= */

app.use((error, req, res, next) => {
  console.error('Unhandled API error:', error);

  if (res.headersSent) {
    return next(error);
  }

  if (error && error.code === 'LIMIT_FILE_SIZE') {
    return res.status(413).json({
      error: 'Uploaded file is too large. Maximum size is 10 MB.'
    });
  }

  res.status(500).json({
    error:
      NODE_ENV === 'development'
        ? (error.message || 'Internal server error')
        : 'Internal server error'
  });
});
/* ======================================================
   SEARCH
====================================================== */

app.get('/api/search', auth, (req, res) => {
  try {
    const q = cleanText(req.query.q);

    if (!q) {
      return res.json({
        posts: [],
        users: []
      });
    }

    const search = `%${q}%`;

    const posts = db.prepare(`
      SELECT
        p.id,
        p.user_id,
        p.content,
        p.image,
        p.code,
        p.project_url,
        p.created_at,
        u.name,
        (
          SELECT COUNT(*)
          FROM likes
          WHERE post_id = p.id
        ) AS likes,
        (
          SELECT COUNT(*)
          FROM comments
          WHERE post_id = p.id
        ) AS comments
      FROM posts p
      JOIN users u
        ON u.id = p.user_id
      WHERE p.deleted = 0
        AND (
          p.content LIKE ?
          OR p.code LIKE ?
          OR u.name LIKE ?
        )
      ORDER BY p.created_at DESC
      LIMIT 50
    `).all(search, search, search);

    const users = db.prepare(`
      SELECT
        id,
        name,
        email,
        reputation
      FROM users
      WHERE suspended = 0
        AND (
          name LIKE ?
          OR email LIKE ?
        )
      ORDER BY name ASC
      LIMIT 50
    `).all(search, search);

    res.json({
      posts,
      users
    });

  } catch (error) {
    console.error('Search error:', error);

    res.status(500).json({
      error: 'Search failed'
    });
  }
});

/* =========================================================
   TEST EMAIL ROUTE
========================================================= */

app.post('/api/test-email', async (req, res) => {
  try {
    const email = req.body.email || 'test@example.com';
    const result = await sendMail(
      email,
      'Test Email from DevCommunity',
      'If you received this, email is working correctly!'
    );

    res.json({
      success: result,
      message: result ? 'Email sent successfully' : 'Email failed - check server logs',
      smtpConfigured: !!(process.env.SMTP_HOST && process.env.SMTP_USER && process.env.SMTP_PASS),
      smtpHost: process.env.SMTP_HOST || 'NOT SET',
      smtpUser: process.env.SMTP_USER ? process.env.SMTP_USER.substring(0, 5) + '***' : 'NOT SET'
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
});

/* =========================================================
   START SERVER
========================================================= */

app.listen(PORT, () => {
  console.log('======================================');
  console.log('DevCommunity API started');
  console.log(`Environment: ${NODE_ENV}`);
  console.log(`Port: ${PORT}`);
  console.log(`URL: http://localhost:${PORT}`);
  console.log(`Health: http://localhost:${PORT}/api/health`);
  console.log(
    `Razorpay: ${getRazorpayClient() ? 'LIVE TEST API ENABLED' : 'DEMO MODE'}`
  );
  console.log('======================================');
});

