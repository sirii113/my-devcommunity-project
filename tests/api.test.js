'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = 'test-secret-key-at-least-32-characters-long-12345';
process.env.RAZORPAY_KEY_SECRET = 'test_rp_secret_123456';

const { createApp } = require('../src/app');
const { verifyRazorpaySignature } = require('../src/routes/payments.routes');

function createCookieClient(baseUrl) {
  let cookie = '';
  return {
    async request(urlPath, { method = 'GET', body, headers = {} } = {}) {
      const isForm = body instanceof FormData;
      const reqHeaders = { ...headers };
      if (cookie) reqHeaders.Cookie = cookie;
      if (!isForm && body !== undefined && !reqHeaders['Content-Type']) {
        reqHeaders['Content-Type'] = 'application/json';
      }
      const res = await fetch(`${baseUrl}${urlPath}`, {
        method,
        headers: reqHeaders,
        body: isForm ? body : body !== undefined ? JSON.stringify(body) : undefined
      });
      const setCookie = res.headers.get('set-cookie');
      if (setCookie) {
        cookie = setCookie.split(';')[0];
      }
      const data = await res.json().catch(() => ({}));
      return { status: res.status, data };
    }
  };
}

let server;
let baseUrl;
let db;
let tmpDbPath;

test.before(async () => {
  tmpDbPath = path.join(os.tmpdir(), `dc_test_${Date.now()}.db`);
  const created = createApp({ dbPath: tmpDbPath });
  db = created.db;
  await new Promise(resolve => {
    server = created.app.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      baseUrl = `http://127.0.0.1:${addr.port}`;
      resolve();
    });
  });
});

test.after(async () => {
  await new Promise(resolve => server.close(resolve));
  db.close();
  for (const suffix of ['', '-wal', '-shm']) {
    try {
      fs.unlinkSync(tmpDbPath + suffix);
    } catch {
      // ignore
    }
  }
});

test('GET /api/health returns ok', async () => {
  const client = createCookieClient(baseUrl);
  const res = await client.request('/api/health');
  assert.equal(res.status, 200);
  assert.equal(res.data.status, 'ok');
});

test('Registration, Login, OTP verification, and Session revocation', async () => {
  const alice = createCookieClient(baseUrl);
  const reg = await alice.request('/api/auth/register', {
    method: 'POST',
    body: { name: 'Alice Dev', email: 'alice@example.dev', password: 'Password123!' }
  });
  assert.equal(reg.status, 201);
  assert.equal(reg.data.user.email, 'alice@example.dev');

  // Invalid password
  const bad = await createCookieClient(baseUrl).request('/api/auth/login', {
    method: 'POST',
    body: { email: 'alice@example.dev', password: 'WrongPassword!' }
  });
  assert.equal(bad.status, 401);

  // OTP challenge from untrusted device
  const otpClient = createCookieClient(baseUrl);
  const otpChallenge = await otpClient.request('/api/auth/login', {
    method: 'POST',
    body: { email: 'alice@example.dev', password: 'Password123!', requireOtp: true, device: 'New Laptop' }
  });
  assert.equal(otpChallenge.status, 200);
  assert.equal(otpChallenge.data.requiresOtp, true);
  assert.ok(otpChallenge.data.demoOtp);

  // Wrong OTP increments attempts
  const wrongOtp = await otpClient.request('/api/auth/login/verify', {
    method: 'POST',
    body: { email: 'alice@example.dev', password: 'Password123!', otp: '000000', device: 'New Laptop' }
  });
  assert.equal(wrongOtp.status, 400);

  // Valid OTP succeeds
  const verified = await otpClient.request('/api/auth/login/verify', {
    method: 'POST',
    body: { email: 'alice@example.dev', password: 'Password123!', otp: otpChallenge.data.demoOtp, device: 'New Laptop' }
  });
  assert.equal(verified.status, 200);
  assert.equal(verified.data.user.email, 'alice@example.dev');

  // Logout revokes session
  await otpClient.request('/api/auth/logout', { method: 'POST' });
  const meAfterLogout = await otpClient.request('/api/auth/me');
  assert.equal(meAfterLogout.status, 401);
});

test('Posts CRUD, Drafts, IDOR protection, Likes, Comments, Bookmarks, and Upload validation', async () => {
  const alice = createCookieClient(baseUrl);
  await alice.request('/api/auth/login', {
    method: 'POST',
    body: { email: 'alice@example.dev', password: 'Password123!' }
  });

  const bob = createCookieClient(baseUrl);
  await bob.request('/api/auth/register', {
    method: 'POST',
    body: { name: 'Bob Dev', email: 'bob@example.dev', password: 'Password123!' }
  });

  // Create draft
  const draftRes = await alice.request('/api/posts', {
    method: 'POST',
    body: { title: 'My Draft', content: 'Draft #nodejs content', is_draft: true }
  });
  assert.equal(draftRes.status, 201);
  const draftId = draftRes.data.post.id;

  // Bob cannot view Alice's draft
  const bobDraftView = await bob.request(`/api/posts/${draftId}`);
  assert.equal(bobDraftView.status, 403);

  // Publish draft
  const pubRes = await alice.request(`/api/posts/${draftId}`, {
    method: 'PUT',
    body: { is_draft: false, content: 'Published #nodejs #security guide' }
  });
  assert.equal(pubRes.status, 200);
  assert.equal(pubRes.data.post.is_draft, 0);

  // Bob cannot edit or delete Alice's post (IDOR protection)
  assert.equal((await bob.request(`/api/posts/${draftId}`, { method: 'PUT', body: { content: 'hacked' } })).status, 403);
  assert.equal((await bob.request(`/api/posts/${draftId}`, { method: 'DELETE' })).status, 403);

  // Bob likes, bookmarks, comments
  const likeRes = await bob.request(`/api/posts/${draftId}/like`, { method: 'POST' });
  assert.equal(likeRes.data.liked, true);
  assert.equal(likeRes.data.likes, 1);

  const bmRes = await bob.request(`/api/posts/${draftId}/bookmark`, { method: 'POST' });
  assert.equal(bmRes.data.bookmarked, true);

  const cmtRes = await bob.request(`/api/posts/${draftId}/comment`, {
    method: 'POST',
    body: { content: 'Great security writeup!' }
  });
  assert.equal(cmtRes.status, 201);

  // Upload non-image (.html) must be rejected
  const fd = new FormData();
  fd.append('content', 'Malicious upload');
  fd.append('image', new Blob(['<script>alert(1)</script>'], { type: 'text/html' }), 'xss.html');
  const badUpload = await alice.request('/api/posts', { method: 'POST', body: fd });
  assert.equal(badUpload.status, 400);
});

test('Q&A, Voting, Following, Notifications, and Razorpay signature verification', async () => {
  const alice = createCookieClient(baseUrl);
  const loginA = await alice.request('/api/auth/login', {
    method: 'POST',
    body: { email: 'alice@example.dev', password: 'Password123!' }
  });
  const aliceId = loginA.data.user.id;

  const bob = createCookieClient(baseUrl);
  await bob.request('/api/auth/login', {
    method: 'POST',
    body: { email: 'bob@example.dev', password: 'Password123!' }
  });

  // Follow
  const fol = await bob.request(`/api/users/${aliceId}/follow`, { method: 'POST' });
  assert.equal(fol.status, 200);
  assert.equal(fol.data.following, true);

  // Notifications for Alice
  const notifs = await alice.request('/api/notifications');
  assert.equal(notifs.status, 200);
  assert.ok(notifs.data.notifications.length >= 1);

  // Q&A
  const qRes = await alice.request('/api/questions', {
    method: 'POST',
    body: { title: 'How to secure JWT?', body: 'Should I validate issuer and audience?' }
  });
  assert.equal(qRes.status, 201);
  const qid = qRes.data.question.id;

  const aRes = await bob.request('/api/answers', {
    method: 'POST',
    body: { questionId: qid, body: 'Yes, always validate iss, aud, and algorithms.' }
  });
  assert.equal(aRes.status, 201);
  const aid = aRes.data.answer.id;

  // Bob cannot accept Alice's question answer
  assert.equal((await bob.request(`/api/answers/${aid}/accept`, { method: 'POST' })).status, 403);
  // Alice accepts Bob's answer
  assert.equal((await alice.request(`/api/answers/${aid}/accept`, { method: 'POST' })).status, 200);

  // Razorpay HMAC verification & idempotency
  const orderId = 'order_test_123';
  const paymentId = 'pay_test_456';
  const sig = crypto
    .createHmac('sha256', process.env.RAZORPAY_KEY_SECRET)
    .update(`${orderId}|${paymentId}`)
    .digest('hex');

  assert.equal(verifyRazorpaySignature(orderId, paymentId, sig), true);
  assert.equal(verifyRazorpaySignature(orderId, paymentId, '0'.repeat(sig.length)), false);

  const ver1 = await alice.request('/api/subscription/razorpay/verify', {
    method: 'POST',
    body: { planId: 'bronze', razorpay_order_id: orderId, razorpay_payment_id: paymentId, razorpay_signature: sig }
  });
  assert.equal(ver1.status, 200);
  assert.equal(ver1.data.idempotent, false);

  // Replay with same paymentId must be idempotent (no duplicate payment row)
  const ver2 = await alice.request('/api/subscription/razorpay/verify', {
    method: 'POST',
    body: { planId: 'bronze', razorpay_order_id: orderId, razorpay_payment_id: paymentId, razorpay_signature: sig }
  });
  assert.equal(ver2.status, 200);
  assert.equal(ver2.data.idempotent, true);
  assert.equal(ver2.data.invoiceNo, ver1.data.invoiceNo);
});

test('Reporting & Server-Side Admin Authorization', async () => {
  const bob = createCookieClient(baseUrl);
  await bob.request('/api/auth/login', {
    method: 'POST',
    body: { email: 'bob@example.dev', password: 'Password123!' }
  });

  // Non-admin blocked from /api/admin/*
  assert.equal((await bob.request('/api/admin/stats')).status, 403);
  assert.equal((await bob.request('/api/admin/reports')).status, 403);

  // Promote Alice to admin directly in DB for test
  db.prepare(`UPDATE users SET role = 'admin' WHERE email = 'alice@example.dev'`).run();
  const alice = createCookieClient(baseUrl);
  await alice.request('/api/auth/login', {
    method: 'POST',
    body: { email: 'alice@example.dev', password: 'Password123!' }
  });

  const stats = await alice.request('/api/admin/stats');
  assert.equal(stats.status, 200);
  assert.ok(stats.data.users >= 2);
});
