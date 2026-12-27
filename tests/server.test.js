import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import * as webPush from "web-push";
import { createApp } from "../server.js";

let app;
let baseUrl;
let adminToken;
let fanToken;
let firstSeq;
const resetEmails = [];
let failResetEmail = false;

async function request(path, options = {}) {
  const headers = { "content-type": "application/json", ...options.headers };
  const response = await fetch(`${baseUrl}${path}`, { ...options, headers });
  return { status: response.status, body: await response.json() };
}

async function signUp(email, name) {
  const result = await request("/api/auth/signup", {
    method: "POST",
    body: JSON.stringify({ email, password: "good-password-123", name })
  });
  assert.equal(result.status, 200);
  return result.body;
}

before(async () => {
  app = createApp({
    dbPath: ":memory:",
    autoSimulator: false,
    secret: "test-secret",
    adminEmail: "admin@example.test",
    adminPassword: "admin-password-123",
    emailTransport: {
      sendMail: async (message) => {
        if (failResetEmail) throw Object.assign(new Error("SMTP unavailable"), { code: "EAUTH" });
        resetEmails.push(message);
      }
    },
    emailFrom: "PitchSync <no-reply@example.test>",
    appBaseUrl: "https://pitchsync.example.test"
  });
  await app.ready;
  await new Promise((resolve) => app.server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${app.server.address().port}`;
  adminToken = (await request("/api/auth/login", {
    method: "POST",
    body: JSON.stringify({ email: "admin@example.test", password: "admin-password-123" })
  })).body.token;
  fanToken = (await signUp("fan@example.test", "Boundary Fan")).token;
});

after(async () => {
  await new Promise((resolve) => app.server.close(resolve));
  await app.close();
});

test("health and auth contract return expected shapes and roles", async () => {
  const health = await request("/api/health");
  assert.deepEqual(health.body, { status: "ok" });
  const storage = await request("/api/health/storage");
  assert.deepEqual(storage.body, { storage: "sqlite" });

  const home = await fetch(`${baseUrl}/`);
  const markup = await home.text();
  assert.equal(home.status, 200);
  assert.match(markup, /<title>PitchSync Live — Match Centre<\/title>/);
  assert.doesNotMatch(markup, /Krikbuzz/i);
  assert.match(markup, /id="landing-page"/);
  assert.match(markup, /id="landing-signin"/);
  assert.match(markup, /id="landing-signup"/);
  assert.match(markup, /class="cricket-ball"/);
  assert.match(markup, /<div class="site-shell hidden" id="dashboard">/);
  assert.match(markup, /id="match-search"/);
  assert.match(markup, /id="scorecard-panel"/);
  assert.match(markup, /id="auth-confirm-password"/);
  assert.match(markup, /id="forgot-password-link"/);
  const manifest = await fetch(`${baseUrl}/manifest.webmanifest`);
  assert.equal(manifest.status, 200);
  assert.equal((await manifest.json()).display, "standalone");
  const worker = await fetch(`${baseUrl}/service-worker.js`);
  assert.equal(worker.status, 200);
  assert.match(await worker.text(), /addEventListener\("push"/);
  const pushSettings = await request("/api/push/vapid-public-key");
  assert.deepEqual(pushSettings.body, { enabled: false, publicKey: null });

  const login = await request("/api/auth/login", {
    method: "POST",
    body: JSON.stringify({ email: "fan@example.test", password: "good-password-123" })
  });
  assert.equal(login.status, 200);
  assert.equal(login.body.user.role, "fan");
  assert.equal(typeof login.body.token, "string");
});

test("password reset emails use single-use tokens and revoke old sessions", async () => {
  const resetAccount = await signUp("reset-fan@example.test", "Reset Fan");
  resetEmails.length = 0;
  const unknownEmail = await request("/api/auth/forgot-password", {
    method: "POST",
    body: JSON.stringify({ email: "missing@example.test" })
  });
  const knownEmail = await request("/api/auth/forgot-password", {
    method: "POST",
    body: JSON.stringify({ email: "RESET-FAN@example.test" })
  });
  assert.equal(unknownEmail.status, 202);
  assert.equal(knownEmail.status, 202);
  assert.deepEqual(knownEmail.body, unknownEmail.body);
  assert.equal(resetEmails.length, 1);

  const resetLink = resetEmails[0].text.match(/https:\/\/\S+/)[0];
  const resetToken = new URL(resetLink).hash.slice(1).replace(/^reset=/, "");
  assert.ok(resetToken);
  const storedToken = await app.db.prepare("SELECT token_hash FROM password_reset_tokens WHERE user_id = ?").get(resetAccount.user.id);
  assert.notEqual(storedToken.token_hash, resetToken);

  const reset = await request("/api/auth/reset-password", {
    method: "POST",
    body: JSON.stringify({ token: resetToken, password: "new-good-password-456" })
  });
  assert.equal(reset.status, 200);

  const replay = await request("/api/auth/reset-password", {
    method: "POST",
    body: JSON.stringify({ token: resetToken, password: "another-good-password-789" })
  });
  assert.equal(replay.status, 400);

  const oldSession = await request("/api/matches/demo/ask", {
    method: "POST",
    headers: { authorization: `Bearer ${resetAccount.token}` },
    body: JSON.stringify({ question: "What's the score?" })
  });
  assert.equal(oldSession.status, 401);

  const oldPassword = await request("/api/auth/login", {
    method: "POST",
    body: JSON.stringify({ email: "reset-fan@example.test", password: "good-password-123" })
  });
  assert.equal(oldPassword.status, 401);
  const newPassword = await request("/api/auth/login", {
    method: "POST",
    body: JSON.stringify({ email: "reset-fan@example.test", password: "new-good-password-456" })
  });
  assert.equal(newPassword.status, 200);
});

test("password reset reports mail delivery failures and removes unusable tokens", async () => {
  await signUp("mail-failure@example.test", "Mail Failure");
  failResetEmail = true;
  let result;
  try {
    result = await request("/api/auth/forgot-password", {
      method: "POST",
      body: JSON.stringify({ email: "mail-failure@example.test" })
    });
  } finally {
    failResetEmail = false;
  }
  assert.equal(result.status, 502);
  assert.match(result.body.error, /could not send a reset email/i);
  const remainingTokens = await app.db.prepare("SELECT token_hash FROM password_reset_tokens WHERE user_id = ?")
    .all((await app.db.prepare("SELECT id FROM users WHERE email = ?").get("mail-failure@example.test")).id);
  assert.deepEqual(remainingTokens, []);
});

test("fans can predict once before an over, and completed predictions score", async () => {
  const prediction = {
    innings: 1,
    over: 1,
    bucket: "6-10"
  };
  const headers = { authorization: `Bearer ${fanToken}` };
  const created = await request("/api/matches/demo/predictions", {
    method: "POST",
    headers,
    body: JSON.stringify(prediction)
  });
  assert.equal(created.status, 201);

  const duplicate = await request("/api/matches/demo/predictions", {
    method: "POST",
    headers,
    body: JSON.stringify(prediction)
  });
  assert.equal(duplicate.status, 409);

  const unauthorizedAdmin = await request("/api/matches/demo/simulate", {
    method: "POST",
    headers,
    body: "{}"
  });
  assert.equal(unauthorizedAdmin.status, 403);

  const simulated = await request("/api/matches/demo/simulate", {
    method: "POST",
    headers: { authorization: `Bearer ${adminToken}` },
    body: "{}"
  });
  assert.equal(simulated.status, 201);
  firstSeq = simulated.body.ball.seq;

  const locked = await request("/api/matches/demo/predictions", {
    method: "POST",
    headers,
    body: JSON.stringify({ innings: 1, over: 1, bucket: "0-5" })
  });
  assert.equal(locked.status, 409);

  for (let index = 0; index < 40; index += 1) await app.simulateBall("demo");
  const board = await request("/api/matches/demo/leaderboard");
  assert.equal(board.status, 200);
  assert.equal(board.body.leaderboard[0].name, "Boundary Fan");
  assert.equal(board.body.leaderboard[0].scoredPredictions, 1);
});

test("balls endpoint returns only later sequence numbers and ask uses recorded facts", async () => {
  const recent = await request(`/api/matches/demo/balls?since=${firstSeq}`);
  assert.equal(recent.status, 200);
  assert.ok(recent.body.balls.length > 0);
  assert.ok(recent.body.balls.every((ball) => ball.seq > firstSeq));
  assert.deepEqual(
    recent.body.balls.map((ball) => ball.seq),
    [...recent.body.balls.map((ball) => ball.seq)].sort((a, b) => a - b)
  );
  const scorecard = await request("/api/matches/demo/scorecard");
  assert.equal(scorecard.status, 200);
  assert.equal(scorecard.body.detailsAvailable, true);
  assert.ok(scorecard.body.innings[0].batting.length > 0);
  assert.ok(scorecard.body.innings[0].bowling.length > 0);
  assert.ok(Array.isArray(scorecard.body.innings[0].partnerships));
  assert.ok(scorecard.body.innings[0].partnerships.every((partnership) => partnership.batters.length <= 2));
  assert.ok(Array.isArray(scorecard.body.innings[0].fallOfWickets));

  const answer = await request("/api/matches/demo/ask", {
    method: "POST",
    headers: { authorization: `Bearer ${fanToken}` },
    body: JSON.stringify({ question: "What's the score?" })
  });
  assert.equal(answer.status, 200);
  assert.match(answer.body.answer, /are \d+\/\d+ after \d+\.\d+ overs/);

  const unknown = await request("/api/matches/demo/ask", {
    method: "POST",
    headers: { authorization: `Bearer ${fanToken}` },
    body: JSON.stringify({ question: "What is the weather in London?" })
  });
  assert.match(unknown.body.answer, /only answer from recorded match data/i);
});

test("chat persists fan messages, moderates abuse and enforces rate limits", async () => {
  const chatFan = await signUp("chat-fan@example.test", "Chat Fan");
  const headers = { authorization: `Bearer ${chatFan.token}` };
  const abusiveFan = await signUp("abusive-fan@example.test", "Abusive Fan");
  const blocked = await request("/api/matches/demo/chat", {
    method: "POST",
    headers: { authorization: `Bearer ${abusiveFan.token}` },
    body: JSON.stringify({ text: "You are a fucking idiot" })
  });
  assert.equal(blocked.status, 422);

  let accepted;
  for (let index = 0; index < 5; index += 1) {
    accepted = await request("/api/matches/demo/chat", {
      method: "POST",
      headers,
      body: JSON.stringify({ text: `Great shot ${index + 1}!` })
    });
    assert.equal(accepted.status, 201, JSON.stringify(accepted.body));
  }
  assert.equal(accepted.body.message.text, "Great shot 5!");
  const history = await request("/api/matches/demo/chat");
  assert.equal(history.status, 200);
  assert.equal(history.body.messages.length, 5);
  assert.equal(history.body.messages[0].text, "Great shot 1!");
  const messageId = history.body.messages[0].id;
  const reaction = await request(`/api/matches/demo/chat/${messageId}/reactions`, {
    method: "POST",
    headers: { authorization: `Bearer ${abusiveFan.token}` },
    body: JSON.stringify({ reaction: "👏" })
  });
  assert.equal(reaction.status, 200);
  assert.deepEqual(reaction.body.reactions, [{ reaction: "👏", count: 1, selected: true }]);
  const report = await request(`/api/matches/demo/chat/${messageId}/report`, {
    method: "POST",
    headers: { authorization: `Bearer ${abusiveFan.token}` },
    body: JSON.stringify({ reason: "Inappropriate" })
  });
  assert.equal(report.status, 201);
  const reviewedHistory = await request("/api/matches/demo/chat");
  assert.equal(reviewedHistory.body.messages[0].moderationStatus, "under_review");
  const limited = await request("/api/matches/demo/chat", {
    method: "POST",
    headers,
    body: JSON.stringify({ text: "One more message" })
  });
  assert.equal(limited.status, 429);
});

test("websocket reconnect replays missing balls in sequence order", async () => {
  const all = await request("/api/matches/demo/balls?since=0");
  const lastSeq = all.body.balls.at(-1).seq;
  const expected = all.body.balls.slice(-3).map((ball) => ball.seq);
  const ws = new WebSocket(`ws://127.0.0.1:${app.server.address().port}/ws?matchId=demo&since=${lastSeq - 3}`);
  const received = await new Promise((resolve, reject) => {
    const messages = [];
    const timeout = setTimeout(() => reject(new Error("WebSocket replay timed out.")), 3000);
    ws.addEventListener("message", (event) => {
      const message = JSON.parse(event.data);
      messages.push(message);
      if (messages.length === expected.length) {
        clearTimeout(timeout);
        ws.close();
        resolve(messages);
      }
    });
    ws.addEventListener("error", reject);
  });
  assert.ok(received.every((message) => message.type === "ball"));
  assert.deepEqual(received.map((message) => message.seq), expected);
});

test("CricAPI score snapshots update the real scoreboard without inventing delivery data", async () => {
  let fetchCount = 0;
  let signalFirstFetch;
  const firstFetchStarted = new Promise((resolve) => { signalFirstFetch = resolve; });
  const cricketApp = createApp({
    dbPath: ":memory:",
    autoSimulator: false,
    cricketApiKey: "test-cricket-key",
    cricketApiUrl: "https://example.test/v1/currentMatches",
    fetchImpl: async (input) => {
      fetchCount += 1;
      signalFirstFetch();
      const url = new URL(input);
      assert.equal(url.searchParams.get("apikey"), "test-cricket-key");
      return new Response(JSON.stringify({
        status: "success",
        data: [{
          id: "match-123",
          name: "India vs Australia, 1st ODI",
          matchType: "odi",
          teams: ["India", "Australia"],
          matchStarted: true,
          matchEnded: false,
          score: [{ r: 125, w: 2, o: 10.3, inning: "India Inning 1" }]
        }, {
          id: "match-upcoming",
          name: "New Zealand vs Pakistan",
          matchType: "odi",
          teams: ["New Zealand", "Pakistan"],
          matchStarted: false,
          matchEnded: false,
          score: []
        }]
      }), { status: 200, headers: { "content-type": "application/json" } });
    }
  });
  await cricketApp.ready;
  await new Promise((resolve) => cricketApp.server.listen(0, "127.0.0.1", resolve));
  try {
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(fetchCount, 0, "CricAPI should not be polled without a viewer");
    const ws = new WebSocket(`ws://127.0.0.1:${cricketApp.server.address().port}/ws?matchId=demo&since=0`);
    let timeout;
    await Promise.race([
      firstFetchStarted,
      new Promise((_, reject) => {
        timeout = setTimeout(() => reject(new Error("Viewer-triggered CricAPI sync timed out.")), 3000);
      })
    ]);
    clearTimeout(timeout);
    ws.close();
    const url = `http://127.0.0.1:${cricketApp.server.address().port}`;
    const response = await fetch(`${url}/api/matches`);
    const { matches } = await response.json();
    assert.equal(matches.length, 2);
    const liveMatch = matches.find((match) => match.status === "live");
    const upcomingMatch = matches.find((match) => match.status === "upcoming");
    assert.ok(liveMatch);
    assert.ok(upcomingMatch);
    assert.equal(liveMatch.dataMode, "score-snapshot");
    assert.equal(liveMatch.score.runs, 125);
    assert.equal(liveMatch.score.wickets, 2);
    assert.equal(liveMatch.score.legalBalls, 63);
    assert.equal(liveMatch.score.overs, "10.3");
    assert.equal(liveMatch.battingTeam, "India");

    const ballsResponse = await fetch(`${url}/api/matches/${liveMatch.id}/balls?since=0`);
    assert.deepEqual((await ballsResponse.json()).balls, []);

    const signup = await fetch(`${url}/api/auth/signup`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "snapshot@example.test", password: "good-password-123", name: "Snapshot Fan" })
    });
    const { token } = await signup.json();
    const prediction = await fetch(`${url}/api/matches/${liveMatch.id}/predictions`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({ innings: 1, over: 11, bucket: "6-10" })
    });
    assert.equal(prediction.status, 409);
  } finally {
    await new Promise((resolve) => cricketApp.server.close(resolve));
    await cricketApp.close();
  }
});

test("innings completion stores three grounded summary highlights", async () => {
  const summaryApp = createApp({
    dbPath: ":memory:",
    autoSimulator: false,
    secret: "summary-test-secret"
  });
  await summaryApp.ready;
  try {
    await summaryApp.db.prepare(`
      INSERT INTO matches (id, team_a, team_b, status, current_innings, created_at)
      VALUES ('summary-test', 'India', 'Australia', 'live', 2, ?)
    `).run(new Date().toISOString());
    for (let index = 0; index < 119; index += 1) {
      await summaryApp.db.prepare(`
        INSERT INTO balls (match_id, innings, over_number, ball_number, batter, bowler, runs, wickets, legal, event, commentary, created_at)
        VALUES ('summary-test', 2, ?, ?, 'Batter One', 'Bowler One', 1, 0, 1, 'run', '', ?)
      `).run(Math.floor(index / 6) + 1, index % 6 + 1, new Date().toISOString());
    }
    for (let index = 0; index < 20; index += 1) {
      await summaryApp.simulateBall("summary-test");
      const match = await summaryApp.db.prepare("SELECT status FROM matches WHERE id = 'summary-test'").get();
      if (match.status === "completed") break;
    }
    const completed = await summaryApp.db.prepare("SELECT status FROM matches WHERE id = 'summary-test'").get();
    assert.equal(completed.status, "completed");
    let scorecard;
    for (let attempt = 0; attempt < 30; attempt += 1) {
      scorecard = await summaryApp.db.prepare(`
        SELECT highlights_json, source FROM innings_summaries WHERE match_id = 'summary-test' AND innings = 2
      `).get();
      if (scorecard) break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.ok(scorecard);
    assert.equal(JSON.parse(scorecard.highlights_json).length, 3);
    assert.equal(scorecard.source, "scorebook");
  } finally {
    await summaryApp.close();
  }
});

test("push subscriptions require configured VAPID and a trusted browser endpoint", async () => {
  const keys = webPush.generateVAPIDKeys();
  const pushApp = createApp({
    dbPath: ":memory:",
    autoSimulator: false,
    secret: "push-test-secret",
    vapidPublicKey: keys.publicKey,
    vapidPrivateKey: keys.privateKey,
    vapidSubject: "mailto:push@example.test"
  });
  await pushApp.ready;
  await new Promise((resolve) => pushApp.server.listen(0, "127.0.0.1", resolve));
  const pushUrl = `http://127.0.0.1:${pushApp.server.address().port}`;
  try {
    const login = await fetch(`${pushUrl}/api/auth/signup`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "push-fan@example.test", password: "good-password-123", name: "Push Fan" })
    }).then((response) => response.json());
    const settings = await fetch(`${pushUrl}/api/push/vapid-public-key`).then((response) => response.json());
    assert.deepEqual(settings, { enabled: true, publicKey: keys.publicKey });
    const subscription = {
      endpoint: "https://fcm.googleapis.com/fcm/send/test-subscription",
      keys: { p256dh: "browser-public-key", auth: "browser-auth-token" }
    };
    const subscribed = await fetch(`${pushUrl}/api/push/subscribe`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${login.token}` },
      body: JSON.stringify({ matchId: "demo", subscription })
    });
    assert.equal(subscribed.status, 201);
    assert.equal(Number((await pushApp.db.prepare("SELECT COUNT(*) AS count FROM push_subscriptions").get()).count), 1);

    const untrusted = await fetch(`${pushUrl}/api/push/subscribe`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${login.token}` },
      body: JSON.stringify({
        matchId: "demo",
        subscription: { endpoint: "https://example.test/collect", keys: subscription.keys }
      })
    });
    assert.equal(untrusted.status, 400);
    const unsubscribed = await fetch(`${pushUrl}/api/push/unsubscribe`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${login.token}` },
      body: JSON.stringify({ endpoint: subscription.endpoint })
    });
    assert.equal(unsubscribed.status, 200);
    assert.equal(Number((await pushApp.db.prepare("SELECT COUNT(*) AS count FROM push_subscriptions").get()).count), 0);
  } finally {
    await new Promise((resolve) => pushApp.server.close(resolve));
    await pushApp.close();
  }
});
