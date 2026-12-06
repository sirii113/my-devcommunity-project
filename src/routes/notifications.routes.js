'use strict';

const express = require('express');
const { asyncHandler } = require('../middleware/errorHandler');

function createNotificationsRouter(db, helpers, authMiddleware) {
  const router = express.Router();
  const { auth } = authMiddleware;
  const { notificationBus } = helpers;

  router.get(
    '/notifications',
    auth,
    asyncHandler(async (req, res) => {
      const rows = db
        .prepare(`SELECT * FROM notifications WHERE user_id = ? ORDER BY created_at DESC LIMIT 50`)
        .all(req.user.id);
      res.json({ notifications: rows });
    })
  );

  router.get(
    '/notifications/unread',
    auth,
    asyncHandler(async (req, res) => {
      const count = db
        .prepare(`SELECT COUNT(*) AS c FROM notifications WHERE user_id = ? AND read = 0`)
        .get(req.user.id).c;
      res.json({ unread: Number(count) });
    })
  );

  router.post(
    '/notifications/read',
    auth,
    asyncHandler(async (req, res) => {
      db.prepare(`UPDATE notifications SET read = 1 WHERE user_id = ?`).run(req.user.id);
      res.json({ message: 'All notifications marked as read' });
    })
  );

  router.post(
    '/notifications/:id/read',
    auth,
    asyncHandler(async (req, res) => {
      db.prepare(`UPDATE notifications SET read = 1 WHERE id = ? AND user_id = ?`).run(
        req.params.id,
        req.user.id
      );
      res.json({ message: 'Notification marked as read' });
    })
  );

  router.delete(
    '/notifications/:id',
    auth,
    asyncHandler(async (req, res) => {
      db.prepare(`DELETE FROM notifications WHERE id = ? AND user_id = ?`).run(
        req.params.id,
        req.user.id
      );
      res.json({ message: 'Notification deleted' });
    })
  );

  // Real-time Server-Sent Events stream for live notifications
  router.get('/notifications/stream', auth, (req, res) => {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders?.();

    const channel = `user:${req.user.id}`;
    const onNotification = payload => {
      res.write(`event: notification\ndata: ${JSON.stringify(payload)}\n\n`);
    };

    notificationBus.on(channel, onNotification);
    const keepAlive = setInterval(() => {
      res.write(': keepalive\n\n');
    }, 25000);
    if (keepAlive.unref) keepAlive.unref();

    req.on('close', () => {
      clearInterval(keepAlive);
      notificationBus.off(channel, onNotification);
    });
  });

  return router;
}

module.exports = { createNotificationsRouter };
