'use strict';

const path = require('path');
const express = require('express');
const cookieParser = require('cookie-parser');
const env = require('./config/env');
const { initDatabase } = require('./db');
const { createHelpers } = require('./utils/helpers');
const { createAuthMiddleware } = require('./middleware/auth');
const { securityHeaders, corsMiddleware } = require('./middleware/security');
const { notFoundHandler, errorHandler } = require('./middleware/errorHandler');

const { createAuthRouter } = require('./routes/auth.routes');
const { createPostsRouter } = require('./routes/posts.routes');
const { createUsersRouter } = require('./routes/users.routes');
const { createPaymentsRouter } = require('./routes/payments.routes');
const { createQuestionsRouter } = require('./routes/questions.routes');
const { createReputationRouter } = require('./routes/reputation.routes');
const { createNotificationsRouter } = require('./routes/notifications.routes');
const { createLanguageRouter } = require('./routes/language.routes');
const { createSearchRouter } = require('./routes/search.routes');
const { createAdminRouter } = require('./routes/admin.routes');

function createApp({ dbPath = env.DB_PATH } = {}) {
  const db = initDatabase(dbPath);
  const helpers = createHelpers(db);
  const authMiddleware = createAuthMiddleware(db);

  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1);

  app.use(securityHeaders);
  app.use(corsMiddleware);
  app.use(express.json({ limit: '2mb' }));
  app.use(express.urlencoded({ extended: true, limit: '2mb' }));
  app.use(cookieParser());

  app.use(
    '/uploads',
    express.static(env.UPLOAD_DIR, {
      dotfiles: 'deny',
      index: false,
      setHeaders: res => {
        res.setHeader('X-Content-Type-Options', 'nosniff');
      }
    })
  );
  app.use(express.static(env.PUBLIC_DIR));

  app.get('/forgot-password', (req, res) => {
    res.sendFile(path.join(env.PUBLIC_DIR, 'index.html'));
  });

  app.get('/api/health', (req, res) => {
    try {
      db.prepare('SELECT 1').get();
      res.json({
        status: 'ok',
        service: 'devcommunity-api',
        environment: env.NODE_ENV,
        timestamp: new Date().toISOString()
      });
    } catch {
      res.status(503).json({ status: 'error', service: 'devcommunity-api' });
    }
  });

  app.get('/api', (req, res) => {
    res.json({
      name: 'DevCommunity API',
      version: '2.0.0',
      health: '/api/health'
    });
  });

  app.use('/api/auth', createAuthRouter(db, helpers, authMiddleware));
  app.use('/api', createPostsRouter(db, helpers, authMiddleware));
  app.use('/api', createUsersRouter(db, helpers, authMiddleware));
  app.use('/api', createPaymentsRouter(db, helpers, authMiddleware));
  app.use('/api', createQuestionsRouter(db, helpers, authMiddleware));
  app.use('/api', createReputationRouter(db, helpers, authMiddleware));
  app.use('/api', createNotificationsRouter(db, helpers, authMiddleware));
  app.use('/api', createLanguageRouter(db, helpers, authMiddleware));
  app.use('/api', createSearchRouter(db, helpers, authMiddleware));
  app.use('/api', createAdminRouter(db, helpers, authMiddleware));

  app.get('/', (req, res) => {
    res.sendFile(path.join(env.PUBLIC_DIR, 'index.html'));
  });

  app.use(notFoundHandler);
  app.use(errorHandler);

  return { app, db };
}

module.exports = { createApp };
