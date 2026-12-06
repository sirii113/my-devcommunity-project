'use strict';

const env = require('../config/env');
const logger = require('../utils/logger');

function asyncHandler(fn) {
  return (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
}

function notFoundHandler(req, res) {
  if (req.path.startsWith('/api/')) {
    return res.status(404).json({ error: 'Endpoint not found' });
  }
  res.status(404).send('Not found');
}

function errorHandler(err, req, res, next) {
  if (res.headersSent) return next(err);

  if (err && err.name === 'MulterError') {
    const msg = err.code === 'LIMIT_FILE_SIZE' ? 'Uploaded file exceeds 5MB limit' : err.message;
    return res.status(400).json({ error: msg });
  }

  if (err && err.type === 'entity.parse.failed') {
    return res.status(400).json({ error: 'Invalid JSON payload' });
  }

  const status = err.status || err.statusCode || 500;
  if (status >= 500) {
    logger.error('Unhandled request error', {
      method: req.method,
      path: req.originalUrl,
      status,
      error: err.message
    });
  }

  res.status(status).json({
    error: status >= 500 && env.IS_PROD ? 'Internal server error' : err.message || 'Request failed'
  });
}

module.exports = { asyncHandler, notFoundHandler, errorHandler };
