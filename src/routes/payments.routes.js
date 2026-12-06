'use strict';

const express = require('express');
const crypto = require('crypto');
const env = require('../config/env');
const { asyncHandler } = require('../middleware/errorHandler');
const { sendMail } = require('../utils/mailer');
const logger = require('../utils/logger');

let Razorpay = null;
try {
  Razorpay = require('razorpay');
} catch {
  Razorpay = null;
}

function getRazorpayClient() {
  if (!Razorpay || !env.RAZORPAY_KEY_ID || !env.RAZORPAY_KEY_SECRET) {
    return null;
  }
  return new Razorpay({
    key_id: env.RAZORPAY_KEY_ID,
    key_secret: env.RAZORPAY_KEY_SECRET
  });
}

function verifyRazorpaySignature(orderId, paymentId, signature, secret = env.RAZORPAY_KEY_SECRET) {
  if (!orderId || !paymentId || !signature || !secret) return false;
  const expected = crypto
    .createHmac('sha256', secret)
    .update(`${orderId}|${paymentId}`)
    .digest('hex');
  if (expected.length !== signature.length) return false;
  return crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(signature));
}

function createPaymentsRouter(db, helpers, authMiddleware) {
  const router = express.Router();
  const { auth } = authMiddleware;
  const { id, cleanText, currentPlan, notify } = helpers;

  function activateSubscription({ userId, userEmail, plan, orderId, paymentId }) {
    const existingPayment = db
      .prepare(`SELECT invoice_no FROM payments WHERE razorpay_payment_id = ? LIMIT 1`)
      .get(paymentId);

    if (existingPayment) {
      return { invoiceNo: existingPayment.invoice_no, idempotent: true };
    }

    const invoiceNo = `INV-${Date.now()}-${crypto.randomBytes(4).toString('hex').toUpperCase()}`;
    const renewalDate = new Date(Date.now() + 30 * 864e5).toISOString();

    db.transaction(() => {
      db.prepare(`UPDATE subscriptions SET status = 'expired' WHERE user_id = ? AND status = 'active'`).run(userId);
      db.prepare(`
        INSERT INTO subscriptions (id, user_id, plan_id, status, renewal_date, payment_id)
        VALUES (?, ?, ?, 'active', ?, ?)
      `).run(id(), userId, plan.id, renewalDate, paymentId);

      db.prepare(`
        INSERT INTO payments (id, user_id, plan_id, amount, status, invoice_no, razorpay_order_id, razorpay_payment_id)
        VALUES (?, ?, ?, ?, 'paid', ?, ?, ?)
      `).run(id(), userId, plan.id, Number(plan.price), invoiceNo, orderId || null, paymentId);
    })();

    notify(userId, 'subscription', `Your ${plan.name} membership is now active.`);
    if (userEmail) {
      sendMail(
        userEmail,
        `DevCommunity ${plan.name} subscription confirmed`,
        `Your ${plan.name} subscription is active until ${renewalDate}.\nInvoice: ${invoiceNo}\nAmount: INR ${Number(plan.price).toFixed(2)}`
      );
    }

    return { invoiceNo, idempotent: false };
  }

  router.get(
    '/plans',
    auth,
    asyncHandler(async (req, res) => {
      const plans = db.prepare(`SELECT * FROM plans ORDER BY price ASC`).all().map(p => ({
        ...p,
        features: (() => {
          try {
            return JSON.parse(p.features || '[]');
          } catch {
            return [];
          }
        })()
      }));
      res.json({ plans });
    })
  );

  router.get(
    '/subscription',
    auth,
    asyncHandler(async (req, res) => {
      res.json({ plan: currentPlan(req.user.id) });
    })
  );

  router.get('/payment/config', (req, res) => {
    const configured = !!getRazorpayClient();
    res.json({
      demoMode: !configured && !env.IS_PROD,
      configured,
      keyId: configured ? env.RAZORPAY_KEY_ID : null
    });
  });

  async function handleCreateOrder(req, res) {
    const planId = cleanText(req.body.planId || req.body.plan_id || '').trim();
    const plan = db.prepare(`SELECT * FROM plans WHERE id = ? LIMIT 1`).get(planId);
    if (!plan) return res.status(404).json({ error: 'Plan not found' });
    if (Number(plan.price) <= 0) {
      return res.status(400).json({ error: 'Selected plan does not require payment' });
    }

    const amount = Math.round(Number(plan.price) * 100);
    const client = getRazorpayClient();

    if (!client) {
      if (env.IS_PROD) {
        return res.status(503).json({ error: 'Payment gateway is not configured in production' });
      }
      return res.json({
        demoMode: true,
        gateway: 'demo',
        order: {
          id: `demo_order_${crypto.randomBytes(8).toString('hex')}`,
          amount,
          currency: 'INR',
          status: 'created'
        },
        orderId: `demo_order_${crypto.randomBytes(8).toString('hex')}`,
        amount,
        currency: 'INR',
        plan: { id: plan.id, name: plan.name, price: Number(plan.price) }
      });
    }

    const order = await client.orders.create({
      amount,
      currency: 'INR',
      receipt: `rcpt_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
      notes: { userId: req.user.id, planId: plan.id }
    });

    res.json({
      demoMode: false,
      gateway: 'razorpay',
      keyId: env.RAZORPAY_KEY_ID,
      orderId: order.id,
      amount: order.amount,
      currency: order.currency,
      order,
      plan: { id: plan.id, name: plan.name, price: Number(plan.price) }
    });
  }

  router.post('/payment/create-order', auth, asyncHandler(handleCreateOrder));
  router.post('/subscription/checkout', auth, asyncHandler(handleCreateOrder));

  async function handleVerifyPayment(req, res) {
    const planId = cleanText(req.body.planId || req.body.plan_id || '').trim();
    const orderId = cleanText(req.body.razorpay_order_id || '').trim();
    const paymentId = cleanText(req.body.razorpay_payment_id || '').trim();
    const signature = cleanText(req.body.razorpay_signature || '').trim();
    const isDemoRequest = req.body.demoMode === true || req.body.demoMode === 'true';

    // Demo mode must NEVER grant real subscriptions in production (or silently activate paid plans)
    if (isDemoRequest) {
      if (env.IS_PROD) {
        return res.status(403).json({ error: 'Demo payments are disabled in production' });
      }
      return res.json({
        success: true,
        demoMode: true,
        subscriptionActivated: false,
        message: 'Demo payment simulated (no production subscription granted)'
      });
    }

    if (!orderId || !paymentId || !signature || !planId) {
      return res.status(400).json({ error: 'planId, razorpay_order_id, razorpay_payment_id, and razorpay_signature are required' });
    }
    if (!env.RAZORPAY_KEY_SECRET) {
      return res.status(503).json({ error: 'Razorpay is not configured on the server' });
    }

    if (!verifyRazorpaySignature(orderId, paymentId, signature)) {
      logger.warn('Invalid Razorpay signature attempt', { userId: req.user.id, orderId });
      return res.status(400).json({ error: 'Invalid Razorpay signature' });
    }

    const plan = db.prepare(`SELECT * FROM plans WHERE id = ? LIMIT 1`).get(planId);
    if (!plan) return res.status(404).json({ error: 'Plan not found' });

    const { invoiceNo, idempotent } = activateSubscription({
      userId: req.user.id,
      userEmail: req.user.email,
      plan,
      orderId,
      paymentId
    });

    res.json({
      success: true,
      demoMode: false,
      idempotent,
      message: 'Payment verified and subscription activated',
      paymentId,
      invoiceNo,
      plan: currentPlan(req.user.id)
    });
  }

  router.post('/payment/verify', auth, asyncHandler(handleVerifyPayment));
  router.post('/subscription/razorpay/verify', auth, asyncHandler(handleVerifyPayment));

  // Razorpay server-to-server webhook verification
  router.post(
    '/payment/webhook',
    asyncHandler(async (req, res) => {
      const signature = String(req.headers['x-razorpay-signature'] || '');
      if (!env.RAZORPAY_WEBHOOK_SECRET || !signature) {
        return res.status(400).json({ error: 'Webhook signature missing or unconfigured' });
      }
      const rawBody = typeof req.body === 'string' ? req.body : JSON.stringify(req.body || {});
      const expected = crypto
        .createHmac('sha256', env.RAZORPAY_WEBHOOK_SECRET)
        .update(rawBody)
        .digest('hex');

      if (
        expected.length !== signature.length ||
        !crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(signature))
      ) {
        return res.status(400).json({ error: 'Invalid webhook signature' });
      }

      const event = req.body?.event;
      const entity = req.body?.payload?.payment?.entity;
      if (event === 'payment.captured' && entity?.id) {
        const userId = entity.notes?.userId;
        const planId = entity.notes?.planId;
        if (userId && planId) {
          const plan = db.prepare(`SELECT * FROM plans WHERE id = ?`).get(planId);
          const user = db.prepare(`SELECT email FROM users WHERE id = ?`).get(userId);
          if (plan && user) {
            activateSubscription({
              userId,
              userEmail: user.email,
              plan,
              orderId: entity.order_id,
              paymentId: entity.id
            });
          }
        }
      }

      res.json({ received: true });
    })
  );

  router.get(
    '/payments',
    auth,
    asyncHandler(async (req, res) => {
      const rows = db
        .prepare(`
          SELECT pay.*, p.name AS plan_name
          FROM payments pay
          JOIN plans p ON p.id = pay.plan_id
          WHERE pay.user_id = ?
          ORDER BY pay.created_at DESC
        `)
        .all(req.user.id);
      res.json({ payments: rows });
    })
  );

  router.get(
    '/invoices/:invoiceNo',
    auth,
    asyncHandler(async (req, res) => {
      const inv = db
        .prepare(`
          SELECT pay.*, p.name AS plan_name, u.name AS user_name, u.email AS user_email
          FROM payments pay
          JOIN plans p ON p.id = pay.plan_id
          JOIN users u ON u.id = pay.user_id
          WHERE pay.invoice_no = ? AND (pay.user_id = ? OR ? = 'admin')
          LIMIT 1
        `)
        .get(req.params.invoiceNo, req.user.id, req.user.role);

      if (!inv) return res.status(404).json({ error: 'Invoice not found' });
      res.json({ invoice: inv });
    })
  );

  return router;
}

module.exports = { createPaymentsRouter, verifyRazorpaySignature };
