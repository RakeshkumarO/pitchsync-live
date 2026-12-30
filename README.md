# PitchSync Live

A live cricket match centre with a reconnectable WebSocket ball feed, multi-match selection, a full demo scorecard, fan predictions, moderated chat and data-grounded match Q&A.


Live Link  ::    https://pitchsync-live.onrender.com/



## Run locally

Requires Node.js 22.9 or newer. `npm install` installs the PostgreSQL, Redis and Web Push integrations; local development uses Node's built-in SQLite module. `npm start` automatically loads settings from a local `.env` file.

```powershell
npm start
```

Open <http://localhost:3000>. The `demo` match starts automatically and simulates a delivery every two seconds, cycling through 20-over innings so the demo stays live. Match state is stored in `data/krikbuzz.sqlite` by default; set `DB_PATH` to choose another SQLite file.

Visitors see the public landing page first. Sign in or create a fan account to open the match centre; signing out returns to the landing page.

For persistent hosted storage, set `DATABASE_URL` to a PostgreSQL connection string (for example, a Supabase pooler connection string). When `DATABASE_URL` is set, the app uses PostgreSQL; otherwise it uses SQLite. Configure `DATABASE_URL` as a private environment variable in the host and never commit it. On Render, use a PostgreSQL service with a persistent database rather than relying on the web service's local filesystem.

Set `JWT_SECRET` to a long, private value for stable signed-in sessions across restarts. Configure an administrator when starting the server:

```powershell
$env:ADMIN_EMAIL = "admin@example.com"
$env:ADMIN_PASSWORD = "use-a-long-password"
npm start
```

New signups always receive the `fan` role. The configured admin account can use the protected demo-delivery endpoint.

## Password recovery and production storage

Password recovery sends single-use reset links through SMTP. Configure `SMTP_URL`, `SMTP_FROM` and `APP_BASE_URL` as private environment variables locally or in Render. Use an HTTPS public origin for `APP_BASE_URL` in production. Reset links expire after one hour, and a successful reset revokes existing sessions. Without SMTP configuration, the forgot-password form reports that recovery is unavailable rather than pretending an email was sent.

After deploying to Render, check `https://<your-service>/api/health/storage`; it should return `{"storage":"postgres"}`. Render logs also identify the selected backend without printing the connection string. If the endpoint says `sqlite`, set `DATABASE_URL` on the web service and redeploy before relying on account persistence.

Use the Supabase project's managed backup options for PostgreSQL backups; availability and retention depend on the database plan. Enable scheduled backups or point-in-time recovery when offered, and periodically test restoring into a separate database. Do not treat the Render web service filesystem as a backup.

Fan chat is limited to five messages per account per match every ten seconds. The limit is in memory for a single instance and moves to Redis when `REDIS_URL` is configured.

When `CRICKET_API_KEY` is set, the app uses CricAPI's `currentMatches` endpoint instead of the simulator and lists all matches returned by that feed, with live matches first. It refreshes snapshots when the match list is requested if saved data is stale, and polls at the configured interval (`CRICKET_POLL_INTERVAL_MS`, default 20 minutes) while a WebSocket viewer is connected. `CRICKET_MATCH_ID` can optionally pin the feed to one match. CricAPI current-match snapshots do not provide delivery or player data, so the app explicitly reports unavailable scorecard detail and disables over predictions in this mode.

The app is an installable PWA. After a match has loaded, its latest score and recent deliveries are cached on the device for offline viewing. Install support depends on the browser; browsers that do not expose an install prompt can use their own “Install” or “Add to Home Screen” menu.

## Push alerts and multi-instance deployment

Push notifications are optional. Generate a VAPID key pair locally with:

```powershell
node --input-type=module -e "import * as webPush from 'web-push'; console.log(JSON.stringify(webPush.generateVAPIDKeys(), null, 2))"
```

Set `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY` and `VAPID_SUBJECT` (for example, `mailto:admin@example.com`) as private environment variables. Users can then enable browser alerts for wickets and innings endings. Push permission requires HTTPS and browser support.

For multiple web instances, point them at the same PostgreSQL database and set `REDIS_URL` on each instance. Redis Pub/Sub carries WebSocket events across instances, and Redis also shares the five-messages-per-ten-seconds chat limit. When Redis is configured, the built-in demo simulator is disabled to prevent duplicate balls; set `SIMULATOR_ENABLED=true` on exactly one instance if that instance should run the simulator. Keep these settings private and provision Redis with an appropriate availability policy.

## Optional Gemini integration

The app works without an AI key: it uses recorded data for Q&A, a local fallback for commentary and a basic profanity filter. To enable Gemini-generated ball commentary, AI chat moderation and grounded Q&A, set:

```powershell
$env:GEMINI_API_KEY = "your-key"
$env:GEMINI_MODEL = "gemini-2.0-flash"
npm start
```

Live ball fan-out never waits for commentary generation; generated commentary is saved and sent as a follow-up message. Match Q&A only uses facts retrieved from the scorebook and falls back to a deterministic answer if the model response adds a number not present in those facts.

When a demo innings ends, Gemini can phrase three highlights from its stored scorecard. If Gemini is not configured or returns invalid output, the app stores three deterministic scorebook highlights instead. CricAPI snapshots do not contain enough player detail to generate an innings summary. Ask-the-match voice input uses the browser's speech-recognition API and is disabled when the browser does not support it.

## API contract

- `GET /api/health`
- `POST /api/auth/signup` with `{ "email", "password", "name" }`
- `POST /api/auth/login` with `{ "email", "password" }`
- `GET /api/matches`
- `GET /api/matches/:id/balls?since=<seq>`
- `GET /api/matches/:id/scorecard`
- `GET /api/matches/:id/leaderboard`
- `POST /api/matches/:id/predictions` with `{ "innings", "over", "bucket" }`
- `POST /api/matches/:id/chat` with `{ "text" }`
- `POST /api/matches/:id/chat/:messageId/reactions` with `{ "reaction": "👏" | "🔥" | "❤️" | "😂" }`
- `POST /api/matches/:id/chat/:messageId/report` with `{ "reason" }`
- `POST /api/matches/:id/ask` with `{ "question" }`
- `GET /api/push/vapid-public-key`; authenticated `POST /api/push/subscribe` and `/api/push/unsubscribe`
- Admin-only `POST /api/matches/:id/simulate`
- WebSocket `/ws?matchId=<id>&since=<seq>`

Muting a fan is stored on the current device. Chat reports are persisted with an `under_review` moderation status; blocked messages are rejected with HTTP 422.

Run the focused server and contract tests with `npm test`.
