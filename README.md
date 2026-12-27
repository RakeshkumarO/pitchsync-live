# PitchSync Live

A live cricket match centre with an always-running demo innings, a reconnectable WebSocket ball feed, fan predictions, a leaderboard, moderated chat and data-grounded match Q&A.

## Run locally

Requires Node.js 22.9 or newer. `npm install` installs the PostgreSQL driver; local development uses Node's built-in SQLite module. `npm start` automatically loads settings from a local `.env` file.

```powershell
npm start
```

Open <http://localhost:3000>. The `demo` match starts automatically and simulates a delivery every two seconds. Match state is stored in `data/krikbuzz.sqlite` by default; set `DB_PATH` to choose another SQLite file.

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

Fan chat is limited to five messages per account per match every ten seconds. This in-memory limit is intended for the current single-instance service; use a shared store such as Redis if deploying multiple instances.

When `CRICKET_API_KEY` is set, the app uses CricAPI's `currentMatches` endpoint instead of the simulator. It fetches a snapshot when the match list is requested if the saved snapshot is stale, and keeps polling at the configured interval (`CRICKET_POLL_INTERVAL_MS`, default 20 minutes) only while a WebSocket viewer is connected. The free score snapshot feed does not provide delivery-by-delivery data, so the live match centre displays score snapshots and disables over predictions in this mode. Keep `.env` private and never commit API keys.

## Optional Gemini integration

The app works without an AI key: it uses recorded data for Q&A, a local fallback for commentary and a basic profanity filter. To enable Gemini-generated ball commentary, AI chat moderation and grounded Q&A, set:

```powershell
$env:GEMINI_API_KEY = "your-key"
$env:GEMINI_MODEL = "gemini-2.0-flash"
npm start
```

Live ball fan-out never waits for commentary generation; generated commentary is saved and sent as a follow-up message. Match Q&A only uses facts retrieved from the scorebook and falls back to a deterministic answer if the model response adds a number not present in those facts.

## API contract

- `GET /api/health`
- `POST /api/auth/signup` with `{ "email", "password", "name" }`
- `POST /api/auth/login` with `{ "email", "password" }`
- `GET /api/matches`
- `GET /api/matches/:id/balls?since=<seq>`
- `GET /api/matches/:id/leaderboard`
- `POST /api/matches/:id/predictions` with `{ "innings", "over", "bucket" }`
- `POST /api/matches/:id/chat` with `{ "text" }`
- `POST /api/matches/:id/ask` with `{ "question" }`
- Admin-only `POST /api/matches/:id/simulate`
- WebSocket `/ws?matchId=<id>&since=<seq>`

Run the focused server and contract tests with `npm test`.
