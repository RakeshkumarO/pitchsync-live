import assert from "node:assert/strict";
import { after, before, test } from "node:test";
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
  assert.match(markup, /id="auth-confirm-password"/);
  assert.match(markup, /id="forgot-password-link"/);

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
    assert.equal(matches.length, 1);
    assert.equal(matches[0].status, "live");
    assert.equal(matches[0].dataMode, "score-snapshot");
    assert.equal(matches[0].score.runs, 125);
    assert.equal(matches[0].score.wickets, 2);
    assert.equal(matches[0].score.legalBalls, 63);
    assert.equal(matches[0].score.overs, "10.3");
    assert.equal(matches[0].battingTeam, "India");

    const ballsResponse = await fetch(`${url}/api/matches/${matches[0].id}/balls?since=0`);
    assert.deepEqual((await ballsResponse.json()).balls, []);

    const signup = await fetch(`${url}/api/auth/signup`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "snapshot@example.test", password: "good-password-123", name: "Snapshot Fan" })
    });
    const { token } = await signup.json();
    const prediction = await fetch(`${url}/api/matches/${matches[0].id}/predictions`, {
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
