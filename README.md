# DevCommunity — Community Feed & Social Interaction Platform

## Run
1. Install Node.js 20+.
2. Open a terminal in the `community_build` folder.
3. Run `npm install`.
4. Copy `.env.example` to `.env` and set a strong `JWT_SECRET`.
5. Run `npm start`.
6. Open `http://localhost:5000`.

The SQLite database (`community.db`) and uploaded images (`uploads/`) are created automatically.

## Implemented modules
- Community feed, posts, image/code/project sharing, hashtags, mentions, likes, comments/replies, bookmarks, shares, edit/delete, follows, trending, search, notifications, reports and admin moderation.
- Forgot password once per day with email/phone lookup and letters-only generated password.
- Free/Bronze/Silver/Gold membership rules, subscription records, payment history, invoices and confirmation email. Checkout is local/demo unless a payment gateway is configured.
- Reputation earning/loss rules, privilege thresholds, voting, transfer limits and history.
- English, Spanish, Hindi, Portuguese, Chinese and French. French requires email OTP; other languages require mobile OTP flow.
- Login history, new-device OTP, trusted devices, session revocation, session expiry and security activity.

## Admin
For a local submission/demo, set an existing user's `role` to `admin` in SQLite, for example with a SQLite client:
`UPDATE users SET role='admin' WHERE email='your-email@example.com';`
