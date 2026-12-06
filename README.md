# DevCommunity — Developer Knowledge & Collaboration Platform

A production-oriented, full-stack developer community platform built with **Node.js**, **Express 5**, **SQLite (`better-sqlite3` with WAL & foreign keys)**, **Razorpay**, and a responsive vanilla **HTML/CSS/JS** web client.

---

## Key Features
- **Community Feed & Drafts**: Publish posts with titles, hashtags, technology tags, syntax-styled code snippets, project links, and validated image uploads (`PNG/JPG/GIF/WEBP`). Save private drafts and edit/delete with strict ownership checks.
- **Personalized & Trending Discovery**: Filter feeds by **Latest**, **For You** (transparent ranking using followed authors + likes + comments), **Following**, **Trending**, **Bookmarks**, **Drafts**, or `#hashtag`, plus developer skill discovery (`/api/search?skill=...`).
- **Q&A & Reputation**: Ask technical questions, post answers, upvote/downvote, accept solutions, unlock privilege tiers, and transfer reputation points.
- **Real-Time Notifications**: Server-Sent Events (`/api/notifications/stream`) with live unread badge updates.
- **Hardened Security & Session Management**:
  - `bcryptjs` password hashing (12 rounds)
  - HTTP-only JWT cookies with `iss`/`aud`/`sub` validation and strong production `JWT_SECRET` enforcement
  - Sliding-window rate limiting on login, registration, OTP, and password reset
  - OTP expiration (5 min), attempt limits (max 5), and resend cooldowns (60s)
  - Active session & trusted device management with remote revocation
  - Security headers (`CSP`, `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, `Referrer-Policy`) and structured JSON logging with secret redaction
- **Razorpay Membership & Billing**: HMAC-SHA256 payment & webhook signature verification, idempotency via unique `razorpay_payment_id`, invoice history, and strict production guard against demo-mode activation.
- **Moderation & Admin Dashboard**: Server-side `adminOnly` enforcement, report queue, post removal, user suspension with session revocation, duplicate cleanup, and moderation audit logs.

---

## Architecture

```mermaid
flowchart LR
    UI["Responsive Web UI\n(public/index.html, styles.css, app.js)"] -->|"HTTP-only JWT + SSE"| APP["Express 5 App (src/app.js)"]
    APP --> MW["Security, CORS, Rate Limit,\nAuth & Upload Middleware"]
    MW --> ROUTES["Modular Routers\n(auth, posts, users, payments,\nquestions, reputation, admin)"]
    ROUTES --> DB[("SQLite (WAL + FK)\nsrc/data/devcommunity.db")]
    ROUTES --> RZP["Razorpay Orders & Webhooks"]
    ROUTES --> SMTP["Nodemailer SMTP"]
```

## Database ER Diagram

```mermaid
erDiagram
    USERS ||--o{ POSTS : writes
    USERS ||--o{ COMMENTS : writes
    USERS ||--o{ LIKES : gives
    USERS ||--o{ BOOKMARKS : saves
    USERS ||--o{ FOLLOWS : follows
    USERS ||--o{ LOGIN_SESSIONS : has
    USERS ||--o{ OTP_REQUESTS : requests
    USERS ||--o{ SUBSCRIPTIONS : subscribes
    USERS ||--o{ PAYMENTS : makes
    USERS ||--o{ QUESTIONS : asks
    USERS ||--o{ ANSWERS : answers
    USERS ||--o{ NOTIFICATIONS : receives
    USERS ||--|| USER_PROFILES : owns
    POSTS ||--o{ COMMENTS : has
    POSTS ||--o{ POST_HASHTAGS : tagged_with
    HASHTAGS ||--o{ POST_HASHTAGS : includes
    POSTS ||--o{ REPORTS : reported_in
    PLANS ||--o{ SUBSCRIPTIONS : defines
    QUESTIONS ||--o{ ANSWERS : receives
```

---

## Setup & Installation

```bash
git clone https://github.com/sirii113/my-devcommunity-project.git
cd my-devcommunity-project
npm install
cp .env.example .env
# Edit .env with your JWT_SECRET (>= 32 chars in production) and optional SMTP / Razorpay keys
npm start
```

Open `http://localhost:5000` (or the configured `PORT`).

---

## API Reference (Summary)

| Area | Endpoints |
| :--- | :--- |
| **Health** | `GET /api/health`, `GET /api` |
| **Auth** | `POST /api/auth/register`, `POST /api/auth/login`, `POST /api/auth/login/verify`, `POST /api/auth/logout`, `GET /api/auth/me`, `POST /api/auth/forgot/request`, `POST /api/auth/forgot/reset`, `POST /api/auth/change-password` |
| **Feed & Posts** | `GET /api/feed`, `GET /api/hashtags/trending`, `GET/POST/PUT/DELETE /api/posts`, `POST /api/posts/:id/{like,bookmark,share,comment,report}`, `GET /api/posts/:id/comments`, `DELETE /api/comments/:id` |
| **Users & Security** | `GET /api/profile/:id`, `PUT /api/profile`, `POST /api/users/:id/follow`, `GET /api/security/{sessions,trusted-devices,activity}`, `DELETE /api/security/sessions/:id`, `POST /api/auth/trusted-devices/:id/revoke` |
| **Q&A & Reputation** | `GET/POST /api/questions`, `GET /api/questions/:id`, `POST /api/answers`, `POST /api/answers/:id/accept`, `DELETE /api/answers/:id`, `POST /api/targets/:type/:id/vote`, `POST /api/reputation/transfer`, `GET /api/reputation/{history/:id,transfers,privileges}` |
| **Payments** | `GET /api/plans`, `GET /api/subscription`, `GET /api/payment/config`, `POST /api/subscription/checkout`, `POST /api/subscription/razorpay/verify`, `POST /api/payment/webhook`, `GET /api/payments`, `GET /api/invoices/:invoiceNo` |
| **Notifications & Search** | `GET /api/notifications`, `GET /api/notifications/unread`, `GET /api/notifications/stream`, `POST /api/notifications/read`, `GET /api/search` |
| **Admin** | `GET /api/admin/{stats,reports,users,actions}`, `PATCH /api/admin/reports/:id`, `POST /api/admin/posts/:id/remove`, `POST /api/admin/users/:id/{suspend,unsuspend}`, `POST /api/admin/cleanup-duplicates` |

---

## Testing

```bash
npm run check   # Node syntax verification for backend and frontend JS
npm test        # Runs automated integration & security tests (tests/api.test.js)
```

---

## Docker & Deployment

```bash
docker build -t devcommunity .
docker run -d -p 5000:5000 \
  -e NODE_ENV=production \
  -e JWT_SECRET="<32+ char random secret>" \
  -v devcommunity_data:/app/src/data \
  devcommunity
```

A GitHub Actions CI workflow (`.github/workflows/ci.yml`) runs `npm run check` and `npm test` on every push and pull request to `main`.
