'use strict';

const env = require('./config/env');
const logger = require('./utils/logger');
const { createApp } = require('./app');

const { app, db } = createApp();

const server = app.listen(env.PORT, () => {
  logger.info('DevCommunity API started', {
    environment: env.NODE_ENV,
    port: env.PORT,
    url: env.APP_URL,
    razorpayConfigured: !!(env.RAZORPAY_KEY_ID && env.RAZORPAY_KEY_SECRET)
  });
});

function shutdown(signal) {
  logger.info('Shutting down gracefully', { signal });
  server.close(() => {
    try {
      db.close();
    } catch {
      // ignore
    }
    process.exit(0);
  });
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
