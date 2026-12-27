# PitchSync Live

A live cricket match centre with an always-running demo innings, a reconnectable WebSocket ball feed, fan predictions, a leaderboard, moderated chat and data-grounded match Q&A.

## Run locally

Requires Node.js 22.9 or newer. The app uses Node's built-in SQLite module and has no npm dependencies. `npm start` automatically loads settings from a local `.env` file.

```powershell
npm start
```

Open <http://localhost:3000>. The `demo` match starts automatically and simulates a delivery every two seconds. Match state is stored in `data/krikbuzz.sqlite` by default; set `DB_PATH` to choose another SQLite file.

Set `JWT_SECRET` to a long, private value for stable signed-in sessions across restarts. Configure an administrator when starting the server:

```powershell
$env:ADMIN_EMAIL = "admin@example.com"
$env:ADMIN_PASSWORD = "use-a-long-password"
npm start
```

New signups always receive the `fan` role. The configured admin account can use the protected demo-delivery endpoint.

When `CRICKET_API_KEY` is set, the app uses CricAPI's `currentMatches` endpoint instead of the simulator and polls every 20 minutes by default (`CRICKET_POLL_INTERVAL_MS`). The free score snapshot feed does not provide delivery-by-delivery data, so the live match centre displays score snapshots and disables over predictions in this mode. CricAPI documents a 100-request/day free quota and score updates within about a minute; this app's conservative 20-minute polling interval stays below that quota for one running server. Keep `.env` private and never commit API keys.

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
