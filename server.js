import { createHmac, createHash, randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { dirname, extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import nodemailer from "nodemailer";
import { createClient } from "redis";
import * as webPush from "web-push";
import { createDatabase } from "./database.js";

const here = dirname(fileURLToPath(import.meta.url));
const publicDir = join(here, "public");
const demoId = "demo";
const buckets = ["0-5", "6-10", "11+"];
const teams = [
  { name: "India", players: ["R. Sharma", "S. Gill", "V. Kohli", "S. Iyer", "K. Rahul", "H. Pandya", "R. Jadeja"] },
  { name: "Australia", players: ["D. Warner", "T. Head", "S. Smith", "M. Labuschagne", "G. Maxwell", "A. Carey", "P. Cummins"] }
];
const mimeTypes = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".svg": "image/svg+xml",
  ".webmanifest": "application/manifest+json"
};
const wsGuid = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function json(res, status, data) {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  res.end(JSON.stringify(data));
}

function isTrustedPushEndpoint(value) {
  try {
    const endpoint = new URL(value);
    return endpoint.protocol === "https:" && !endpoint.username && !endpoint.password &&
      ["fcm.googleapis.com", "updates.push.services.mozilla.com", "push.services.mozilla.com", "web.push.apple.com"]
        .includes(endpoint.hostname);
  } catch {
    return false;
  }
}

function readJson(req) {
  return new Promise((resolveBody, reject) => {
    let body = "";
    req.on("data", (chunk) => {
      body += chunk;
      if (body.length > 1_000_000) {
        reject(new HttpError(413, "Request body is too large."));
        req.destroy();
      }
    });
    req.on("end", () => {
      try {
        resolveBody(body ? JSON.parse(body) : {});
      } catch {
        reject(new HttpError(400, "Request body must be valid JSON."));
      }
    });
    req.on("error", reject);
  });
}

function safeUser(user) {
  return { id: user.id, email: user.email, name: user.name, role: user.role };
}

function passwordRecord(password, salt = randomBytes(16).toString("hex")) {
  return { salt, hash: scryptSync(password, salt, 64).toString("hex") };
}

function validatePassword(password) {
  if (typeof password !== "string" || password.length < 8 || password.length > 200) {
    throw new HttpError(400, "Password must be between 8 and 200 characters.");
  }
}

function rateLimit(map, key, limit, windowMs) {
  const now = Date.now();
  const recent = (map.get(key) || []).filter((time) => now - time < windowMs);
  if (map.size > 1024) {
    for (const [storedKey, times] of map) {
      if (!times.some((time) => now - time < windowMs)) map.delete(storedKey);
    }
  }
  if (recent.length >= limit) {
    map.set(key, recent);
    return false;
  }
  recent.push(now);
  map.set(key, recent);
  return true;
}

function affectedRows(result) {
  return Number(result.changes ?? result.rowCount ?? 0);
}

function signToken(user, secret, version = 0) {
  const payload = Buffer.from(JSON.stringify({
    sub: user.id,
    ver: version,
    exp: Math.floor(Date.now() / 1000) + 60 * 60 * 24 * 7
  })).toString("base64url");
  const signature = createHmac("sha256", secret).update(payload).digest("base64url");
  return `${payload}.${signature}`;
}

function verifyToken(token, secret) {
  if (typeof token !== "string") return null;
  const [payload, signature] = token.split(".");
  if (!payload || !signature) return null;
  const expected = createHmac("sha256", secret).update(payload).digest();
  let actual;
  try {
    actual = Buffer.from(signature, "base64url");
  } catch {
    return null;
  }
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return null;
  try {
    const decoded = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    if (!decoded.sub || decoded.exp <= Math.floor(Date.now() / 1000)) return null;
    const version = decoded.ver === undefined ? 0 : decoded.ver;
    if (!Number.isSafeInteger(version) || version < 0) return null;
    return { userId: decoded.sub, version };
  } catch {
    return null;
  }
}

function legalOvers(legalBalls) {
  return `${Math.floor(legalBalls / 6)}.${legalBalls % 6}`;
}

function makeBucket(runs) {
  if (runs <= 5) return "0-5";
  if (runs <= 10) return "6-10";
  return "11+";
}

function fallbackCommentary(ball) {
  if (ball.event === "wicket") return `WICKET! ${ball.batter} is gone — ${ball.bowler} breaks through.`;
  if (ball.event === "six") return `SIX! ${ball.batter} sends it over the rope. ${ball.runs} from the delivery.`;
  if (ball.event === "four") return `FOUR! ${ball.batter} finds the boundary with a crisp strike.`;
  if (ball.event === "wide") return `Wide down the leg side. One extra run for ${ball.innings === 1 ? teams[0].name : teams[1].name}.`;
  if (ball.runs === 0) return `${ball.bowler} keeps it tight — no run for ${ball.batter}.`;
  return `${ball.batter} works it away for ${ball.runs}. The innings keeps moving.`;
}

async function initializeDatabase(db) {
  await db.initialize();
  await db.prepare(`
    INSERT INTO matches (id, team_a, team_b, status, current_innings, created_at)
    VALUES (?, ?, ?, 'live', 1, ?)
    ON CONFLICT(id) DO NOTHING
  `).run(demoId, teams[0].name, teams[1].name, new Date().toISOString());
}

async function getUserById(db, id) {
  return db.prepare("SELECT id, email, name, role FROM users WHERE id = ?").get(id);
}

async function inningsStats(db, matchId, innings) {
  const stats = await db.prepare(`
    SELECT COALESCE(SUM(runs), 0) AS runs,
           COALESCE(SUM(wickets), 0) AS wickets,
           COALESCE(SUM(legal), 0) AS legal_balls
    FROM balls WHERE match_id = ? AND innings = ?
  `).get(matchId, innings);
  return {
    runs: Number(stats.runs),
    wickets: Number(stats.wickets),
    legal_balls: Number(stats.legal_balls)
  };
}

async function inningsScore(db, matchId, innings) {
  const stats = await inningsStats(db, matchId, innings);
  return {
    innings,
    runs: stats.runs,
    wickets: stats.wickets,
    legalBalls: stats.legal_balls,
    overs: legalOvers(stats.legal_balls),
    runRate: stats.legal_balls ? Number((stats.runs * 6 / stats.legal_balls).toFixed(2)) : 0
  };
}

function oversToLegalBalls(value) {
  const match = String(value ?? "0").match(/^(\d+)(?:\.(\d))?$/);
  if (!match) throw new Error("CricAPI returned an invalid overs value.");
  const completedOvers = Number(match[1]);
  const ballsInOver = Number(match[2] || 0);
  if (ballsInOver > 5) throw new Error("CricAPI returned an invalid balls-in-over value.");
  return completedOvers * 6 + ballsInOver;
}

function normalizeExternalMatch(match) {
  if (!match || (typeof match.id !== "string" && typeof match.id !== "number") ||
      !Array.isArray(match.teams) || match.teams.length < 2) {
    throw new Error("CricAPI returned a match without an id or two team names.");
  }
  const sourceMatchId = String(match.id);
  const internalMatchId = `cricapi-${sourceMatchId.replace(/[^a-zA-Z0-9_-]/g, "")}`;
  if (internalMatchId === "cricapi-") throw new Error("CricAPI returned an invalid match id.");
  const teams = match.teams.slice(0, 2).map((team) => String(team));
  const sourceScores = Array.isArray(match.score) ? match.score : [];
  const scoreEntries = sourceScores.map((entry, index) => {
    const runs = Number(entry.r ?? entry.runs ?? 0);
    const wickets = Number(entry.w ?? entry.wickets ?? 0);
    const legalBalls = oversToLegalBalls(entry.o ?? entry.overs ?? 0);
    if (!Number.isFinite(runs) || runs < 0 || !Number.isFinite(wickets) || wickets < 0) {
      throw new Error("CricAPI returned invalid score values.");
    }
    const runRate = legalBalls ? Number((runs * 6 / legalBalls).toFixed(2)) : 0;
    return {
      innings: index + 1,
      runs,
      wickets,
      legalBalls,
      overs: `${Math.floor(legalBalls / 6)}.${legalBalls % 6}`,
      runRate
    };
  });
  const latest = scoreEntries.at(-1) || {
    innings: 1,
    runs: 0,
    wickets: 0,
    legalBalls: 0,
    overs: "0.0",
    runRate: 0
  };
  const sourceInning = String(sourceScores.at(-1)?.inning || "").toLowerCase();
  const battingIndex = teams.findIndex((team) => sourceInning.includes(team.toLowerCase()));
  const currentInnings = latest.innings;
  const resolvedBattingIndex = battingIndex >= 0 ? battingIndex : (currentInnings - 1) % 2;
  const status = match.matchEnded ? "completed" : match.matchStarted ? "live" : "upcoming";
  return {
    id: internalMatchId,
    sourceMatchId,
    name: String(match.name || `${teams[0]} vs ${teams[1]}`),
    teams,
    format: String(match.matchType || "CRICKET").toUpperCase(),
    battingTeam: teams[resolvedBattingIndex],
    bowlingTeam: teams[1 - resolvedBattingIndex],
    currentInnings,
    score: latest,
    innings: scoreEntries.length ? scoreEntries : [latest],
    status
  };
}

async function getMatch(db, matchId) {
  const match = await db.prepare("SELECT * FROM matches WHERE id = ?").get(matchId);
  if (!match) return null;
  const external = await db.prepare("SELECT * FROM external_score_snapshots WHERE match_id = ?").get(matchId);
  if (external) {
    return {
      id: match.id,
      status: external.match_status,
      teams: [match.team_a, match.team_b],
      name: external.match_name,
      battingTeam: external.batting_team,
      bowlingTeam: external.bowling_team,
      format: external.match_format,
      currentInnings: external.current_innings,
      score: {
        innings: external.current_innings,
        runs: external.runs,
        wickets: external.wickets,
        legalBalls: external.legal_balls,
        overs: legalOvers(external.legal_balls),
        runRate: external.run_rate
      },
      innings: JSON.parse(external.innings_json),
      dataMode: "score-snapshot",
      lastUpdated: external.updated_at
    };
  }
  const score = await inningsScore(db, matchId, match.current_innings);
  const inningsRows = await db.prepare("SELECT DISTINCT innings FROM balls WHERE match_id = ? ORDER BY innings").all(matchId);
  const innings = await Promise.all(inningsRows.map((row) => inningsScore(db, matchId, row.innings)));
  if (!innings.some((row) => row.innings === match.current_innings)) innings.push(score);
  return {
    id: match.id,
    status: match.status,
    teams: [match.team_a, match.team_b],
    battingTeam: teams[(match.current_innings - 1) % 2].name,
    bowlingTeam: teams[match.current_innings % 2].name,
    format: "T20",
    currentInnings: match.current_innings,
    score,
    innings
  };
}

async function getScorecard(db, match, inningsNumber) {
  if (match.dataMode === "score-snapshot") {
    return {
      innings: match.innings.map((innings) => ({
        ...innings,
        team: match.teams[(innings.innings - 1) % 2],
        batting: [],
        bowling: [],
        partnerships: [],
        fallOfWickets: [],
        extras: 0,
        summary: null
      })),
      detailsAvailable: false,
      unavailableReason: "This score-snapshot feed does not provide player or delivery details."
    };
  }

  const inningsList = await db.prepare("SELECT DISTINCT innings FROM balls WHERE match_id = ? ORDER BY innings")
    .all(match.id);
  const inningsNumbers = [...new Set([...inningsList.map((row) => Number(row.innings)), match.currentInnings])]
    .filter((number) => !inningsNumber || number === inningsNumber)
    .sort((a, b) => a - b);
  const innings = [];
  for (const number of inningsNumbers) {
    const deliveries = await db.prepare(`
      SELECT seq, over_number, ball_number, batter, bowler, runs, wickets, legal, event
      FROM balls WHERE match_id = ? AND innings = ? ORDER BY seq
    `).all(match.id, number);
    const batting = new Map();
    const bowling = new Map();
    const overBowling = new Map();
    const fallOfWickets = [];
    const partnerships = [];
    let runs = 0;
    let wickets = 0;
    let legalBalls = 0;
    let extras = 0;
    let partnershipRuns = 0;
    let partnershipBalls = 0;
    const partnershipBatters = new Set();

    for (const delivery of deliveries) {
      const isExtra = delivery.event === "wide" || delivery.event === "no-ball";
      const batterRuns = isExtra ? 0 : Number(delivery.runs);
      const batterBalls = delivery.event === "wide" ? 0 : 1;
      const runsOnBall = Number(delivery.runs);
      runs += runsOnBall;
      wickets += Number(delivery.wickets);
      legalBalls += Number(delivery.legal);
      extras += runsOnBall - batterRuns;

      const batter = batting.get(delivery.batter) || {
        name: delivery.batter, runs: 0, balls: 0, fours: 0, sixes: 0, dismissed: false
      };
      batter.runs += batterRuns;
      batter.balls += batterBalls;
      batter.fours += delivery.event === "four" ? 1 : 0;
      batter.sixes += delivery.event === "six" ? 1 : 0;
      batter.dismissed ||= Number(delivery.wickets) > 0;
      batting.set(delivery.batter, batter);

      const bowler = bowling.get(delivery.bowler) || { name: delivery.bowler, runs: 0, wickets: 0, legalBalls: 0, maidens: 0 };
      bowler.runs += runsOnBall;
      bowler.wickets += Number(delivery.wickets);
      bowler.legalBalls += Number(delivery.legal);
      bowling.set(delivery.bowler, bowler);
      const overKey = `${delivery.bowler}\u0000${delivery.over_number}`;
      const over = overBowling.get(overKey) || { bowler: delivery.bowler, runs: 0, legalBalls: 0 };
      over.runs += runsOnBall;
      over.legalBalls += Number(delivery.legal);
      overBowling.set(overKey, over);

      partnershipRuns += runsOnBall;
      partnershipBalls += Number(delivery.legal);
      partnershipBatters.add(delivery.batter);
      if (Number(delivery.wickets) > 0) {
        partnerships.push({
          wicket: partnerships.length + 1,
          runs: partnershipRuns,
          balls: partnershipBalls,
          batters: [...partnershipBatters],
          complete: true
        });
        fallOfWickets.push({
          wicket: wickets,
          score: runs,
          over: `${delivery.over_number}.${delivery.ball_number}`,
          batter: delivery.batter
        });
        partnershipRuns = 0;
        partnershipBalls = 0;
        partnershipBatters.clear();
      }
    }
    for (const over of overBowling.values()) {
      if (over.runs === 0 && over.legalBalls === 6) bowling.get(over.bowler).maidens += 1;
    }
    if (partnershipRuns || partnershipBalls || !partnerships.length) {
      partnerships.push({
        wicket: partnerships.length + 1,
        runs: partnershipRuns,
        balls: partnershipBalls,
        batters: [...partnershipBatters],
        complete: false
      });
    }
    for (const player of bowling.values()) {
      player.overs = legalOvers(player.legalBalls);
      player.economy = player.legalBalls ? Number((player.runs * 6 / player.legalBalls).toFixed(2)) : 0;
    }
    const storedSummary = await db.prepare(`
      SELECT highlights_json, source FROM innings_summaries WHERE match_id = ? AND innings = ?
    `).get(match.id, number);
    innings.push({
      innings: number,
      team: match.teams[(number - 1) % 2],
      runs,
      wickets,
      legalBalls,
      overs: legalOvers(legalBalls),
      runRate: legalBalls ? Number((runs * 6 / legalBalls).toFixed(2)) : 0,
      extras,
      batting: [...batting.values()].map((player) => ({
        ...player,
        strikeRate: player.balls ? Number((player.runs * 100 / player.balls).toFixed(2)) : 0
      })),
      bowling: [...bowling.values()],
      partnerships,
      fallOfWickets,
      summary: storedSummary
        ? { highlights: JSON.parse(storedSummary.highlights_json), source: storedSummary.source }
        : null
    });
  }
  return { innings, detailsAvailable: true, unavailableReason: null };
}

async function matchExists(db, matchId) {
  return Boolean(await db.prepare("SELECT id FROM matches WHERE id = ?").get(matchId));
}

async function scorePredictions(db, matchId, innings, overNumber, inningsEnded = false) {
  const legal = Number((await db.prepare(`
    SELECT COUNT(*) AS count FROM balls
    WHERE match_id = ? AND innings = ? AND over_number = ? AND legal = 1
  `).get(matchId, innings, overNumber)).count);
  if (legal < 6 && !inningsEnded) return;
  const runs = Number((await db.prepare(`
    SELECT COALESCE(SUM(runs), 0) AS runs FROM balls
    WHERE match_id = ? AND innings = ? AND over_number = ?
  `).get(matchId, innings, overNumber)).runs);
  const actual = makeBucket(runs);
  const actualIndex = buckets.indexOf(actual);
  const predictions = await db.prepare(`
    SELECT id, bucket FROM predictions
    WHERE match_id = ? AND innings = ? AND over_number = ? AND scored = 0
  `).all(matchId, innings, overNumber);
  for (const prediction of predictions) {
    const distance = Math.abs(buckets.indexOf(prediction.bucket) - actualIndex);
    await db.prepare("UPDATE predictions SET points = ?, scored = 1 WHERE id = ?")
      .run(distance === 0 ? 10 : distance === 1 ? 3 : 0, prediction.id);
  }
}

async function leaderboard(db, matchId) {
  const rows = await db.prepare(`
    SELECT u.id AS "userId", u.name, SUM(p.points) AS points,
           COUNT(p.id) AS predictions, SUM(p.scored) AS "scoredPredictions"
    FROM predictions p JOIN users u ON u.id = p.user_id
    WHERE p.match_id = ?
    GROUP BY u.id, u.name
    ORDER BY points DESC, predictions DESC, LOWER(u.name) ASC
    LIMIT 50
  `).all(matchId);
  return rows.map((row, index) => ({
    rank: index + 1,
    ...row,
    points: Number(row.points),
    predictions: Number(row.predictions),
    scoredPredictions: Number(row.scoredPredictions)
  }));
}

function textLooksAbusive(text) {
  return /\b(?:fuck|fucking|shit|bitch|asshole|bastard|cunt|motherfucker)\b/i.test(text);
}

async function geminiText(apiKey, model, prompt) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
  const response = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", "x-goog-api-key": apiKey },
    body: JSON.stringify({
      contents: [{ parts: [{ text: prompt }] }],
      generationConfig: { temperature: 0.3, maxOutputTokens: 160 }
    }),
    signal: AbortSignal.timeout(8000)
  });
  if (!response.ok) throw new Error(`Gemini returned HTTP ${response.status}.`);
  const data = await response.json();
  const output = data.candidates?.[0]?.content?.parts?.map((part) => part.text || "").join("").trim();
  if (!output) throw new Error("Gemini returned no text.");
  return output;
}

async function describeAsk(question, match, db) {
  const q = question.toLowerCase();
  const current = match.score;
  if (/\b(top scorer|most runs|highest (?:run )?scorer|who scored (?:the )?most)\b/.test(q)) {
    const player = await db.prepare(`
      SELECT batter AS name, SUM(runs) AS runs
      FROM balls WHERE match_id = ? AND innings = ?
      GROUP BY batter ORDER BY runs DESC, batter LIMIT 1
    `).get(match.id, current.innings);
    return player ? `${player.name} leads the current innings with ${player.runs} runs.` : "There are no batting figures yet, so I can't identify a top scorer.";
  }
  if (/\b(top wicket.?taker|most wickets|leading wicket.?taker)\b/.test(q)) {
    const player = await db.prepare(`
      SELECT bowler AS name, SUM(wickets) AS wickets
      FROM balls WHERE match_id = ? AND innings = ?
      GROUP BY bowler ORDER BY wickets DESC, bowler LIMIT 1
    `).get(match.id, current.innings);
    return player?.wickets ? `${player.name} has taken ${player.wickets} wicket${player.wickets === 1 ? "" : "s"} in the current innings.` : "No wickets have been recorded in the current innings.";
  }
  if (/\b(score|runs|wickets|run rate)\b/.test(q)) {
    return `${match.teams[current.innings === 1 ? 0 : 1]} are ${current.runs}/${current.wickets} after ${current.overs} overs, scoring at ${current.runRate} runs per over.`;
  }
  if (/\b(over|overs|how many balls)\b/.test(q)) {
    return `The current innings is ${current.overs} overs in, with ${current.legalBalls} legal deliveries recorded.`;
  }
  if (/\b(last ball|latest ball|last delivery|what happened)\b/.test(q)) {
    const ball = await db.prepare(`
      SELECT batter, bowler, runs, wickets, event, over_number, ball_number
      FROM balls WHERE match_id = ? ORDER BY seq DESC LIMIT 1
    `).get(match.id);
    return ball ? `The latest delivery was ${ball.over_number}.${ball.ball_number}: ${ball.event === "wicket" ? `${ball.batter} was out` : `${ball.batter} scored ${ball.runs}`}.` : "No deliveries have been recorded yet.";
  }
  return "I can only answer from recorded match data. Try asking about the current score, overs, top scorer, top wicket-taker, or latest delivery.";
}

function messageFrame(text) {
  const payload = Buffer.from(text);
  if (payload.length < 126) {
    return Buffer.concat([Buffer.from([0x81, payload.length]), payload]);
  }
  if (payload.length <= 0xffff) {
    const header = Buffer.alloc(4);
    header[0] = 0x81;
    header[1] = 126;
    header.writeUInt16BE(payload.length, 2);
    return Buffer.concat([header, payload]);
  }
  const header = Buffer.alloc(10);
  header[0] = 0x81;
  header[1] = 127;
  header.writeBigUInt64BE(BigInt(payload.length), 2);
  return Buffer.concat([header, payload]);
}

function sendSocket(socket, data) {
  if (!socket.destroyed) socket.write(messageFrame(JSON.stringify(data)));
}

function parseSocketFrames(client, chunk) {
  client.buffer = Buffer.concat([client.buffer, chunk]);
  while (client.buffer.length >= 2) {
    const first = client.buffer[0];
    const second = client.buffer[1];
    const opcode = first & 0x0f;
    const masked = (second & 0x80) !== 0;
    let length = second & 0x7f;
    let offset = 2;
    if (length === 126) {
      if (client.buffer.length < 4) return;
      length = client.buffer.readUInt16BE(2);
      offset = 4;
    } else if (length === 127) {
      if (client.buffer.length < 10) return;
      const wideLength = client.buffer.readBigUInt64BE(2);
      if (wideLength > 65_536n) {
        client.socket.destroy();
        return;
      }
      length = Number(wideLength);
      offset = 10;
    }
    if (!masked || length > 65_536) {
      client.socket.destroy();
      return;
    }
    if (client.buffer.length < offset + 4 + length) return;
    const mask = client.buffer.subarray(offset, offset + 4);
    const payload = Buffer.from(client.buffer.subarray(offset + 4, offset + 4 + length));
    for (let index = 0; index < payload.length; index += 1) payload[index] ^= mask[index % 4];
    client.buffer = client.buffer.subarray(offset + 4 + length);
    if (opcode === 0x8) {
      client.socket.end(Buffer.from([0x88, 0x00]));
      return;
    }
    if (opcode === 0x9) {
      client.socket.write(Buffer.concat([Buffer.from([0x8a, payload.length]), payload]));
    }
  }
}

export function createApp(options = {}) {
  const dbPath = options.dbPath || process.env.DB_PATH || join(here, "data", "krikbuzz.sqlite");
  const databaseUrl = options.databaseUrl ?? process.env.DATABASE_URL;
  const db = createDatabase({ databaseUrl, dbPath });
  const smtpUrl = options.smtpUrl ?? process.env.SMTP_URL;
  const emailTransport = options.emailTransport ?? (smtpUrl ? nodemailer.createTransport(smtpUrl) : null);
  const emailFrom = options.emailFrom ?? process.env.SMTP_FROM ?? "";
  const configuredBaseUrl = options.appBaseUrl ?? process.env.APP_BASE_URL ?? process.env.RENDER_EXTERNAL_URL ?? "http://localhost:3000";
  const appBaseUrl = new URL(configuredBaseUrl);
  if (!["http:", "https:"].includes(appBaseUrl.protocol) || appBaseUrl.username || appBaseUrl.password) {
    throw new Error("APP_BASE_URL must use HTTP or HTTPS.");
  }
  const resetTokenTtlMs = options.resetTokenTtlMs ?? 60 * 60 * 1000;
  const secret = options.secret || process.env.JWT_SECRET || randomBytes(32).toString("hex");
  const geminiKey = options.geminiKey ?? process.env.GEMINI_API_KEY;
  const geminiModel = options.geminiModel || process.env.GEMINI_MODEL || "gemini-2.0-flash";
  const cricketApiKey = options.cricketApiKey ?? process.env.CRICKET_API_KEY;
  const cricketApiUrl = options.cricketApiUrl || process.env.CRICKET_API_URL || "https://api.cricapi.com/v1/currentMatches";
  const cricketMatchId = options.cricketMatchId ?? process.env.CRICKET_MATCH_ID;
  const cricketFetch = options.fetchImpl || fetch;
  const cricketPollInterval = Number(options.cricketPollIntervalMs ?? process.env.CRICKET_POLL_INTERVAL_MS ?? 1_200_000);
  const redisUrl = options.redisUrl ?? process.env.REDIS_URL;
  const vapidPublicKey = options.vapidPublicKey ?? process.env.VAPID_PUBLIC_KEY ?? "";
  const vapidPrivateKey = options.vapidPrivateKey ?? process.env.VAPID_PRIVATE_KEY ?? "";
  const vapidSubject = options.vapidSubject ?? process.env.VAPID_SUBJECT ?? "";
  const pushConfigured = Boolean(vapidPublicKey && vapidPrivateKey && vapidSubject);
  if (Boolean(vapidPublicKey || vapidPrivateKey || vapidSubject) && !pushConfigured) {
    throw new Error("Configure VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY and VAPID_SUBJECT together.");
  }
  if (pushConfigured) webPush.setVapidDetails(vapidSubject, vapidPublicKey, vapidPrivateKey);
  const adminEmail = (options.adminEmail ?? process.env.ADMIN_EMAIL ?? "").trim().toLowerCase();
  const adminPassword = options.adminPassword ?? process.env.ADMIN_PASSWORD;
  const instanceId = randomBytes(12).toString("hex");
  const clients = new Map();
  const chatTimes = new Map();
  const resetRequestTimes = new Map();
  const activeSockets = new Set();
  let redisPublisher;
  let redisSubscriber;
  let redisReady = Promise.resolve();
  let simulatorTimer;
  let cricketTimer;
  let cricketSyncPromise;
  let lastCricketSyncAt = 0;

  if (redisUrl) {
    redisPublisher = createClient({ url: redisUrl });
    redisSubscriber = redisPublisher.duplicate();
    redisPublisher.on("error", (error) => console.error("Redis publisher error:", error.message));
    redisSubscriber.on("error", (error) => console.error("Redis subscriber error:", error.message));
    redisReady = Promise.all([redisPublisher.connect(), redisSubscriber.connect()])
      .then(() => redisSubscriber.subscribe("pitchsync:fanout", (payload) => {
        try {
          const message = JSON.parse(payload);
          if (message.origin !== instanceId && typeof message.matchId === "string" && message.data) {
            broadcastLocal(message.matchId, message.data);
          }
        } catch (error) {
          console.error("Invalid Redis fan-out message:", error.message);
        }
      }));
  }

  const ready = (async () => {
    await initializeDatabase(db);
    await redisReady;
    if (adminEmail && adminPassword) {
      validatePassword(adminPassword);
      const existing = await db.prepare("SELECT id FROM users WHERE email = ?").get(adminEmail);
      if (existing) {
        await db.prepare("UPDATE users SET role = 'admin' WHERE id = ?").run(existing.id);
      } else {
        const record = passwordRecord(adminPassword);
        await db.prepare(`
          INSERT INTO users (id, email, password_salt, password_hash, name, role, created_at)
          VALUES (?, ?, ?, ?, ?, 'admin', ?)
        `).run(randomBytes(16).toString("hex"), adminEmail, record.salt, record.hash, "Match Admin", new Date().toISOString());
      }
    }
    if (cricketApiKey) {
      const previous = await db.prepare(`
        SELECT checked_at FROM provider_sync_state WHERE provider = 'cricapi'
      `).get();
      if (previous) lastCricketSyncAt = Date.parse(previous.checked_at) || 0;
    }
  })();

  async function currentUser(req) {
    const authorization = req.headers.authorization || "";
    const match = authorization.match(/^Bearer\s+(.+)$/i);
    const claims = match && verifyToken(match[1], secret);
    if (!claims) return null;
    const user = await getUserById(db, claims.userId);
    if (!user) return null;
    const authVersion = await db.prepare("SELECT version FROM user_auth_versions WHERE user_id = ?").get(user.id);
    return Number(authVersion?.version || 0) === claims.version ? user : null;
  }

  async function requireUser(req) {
    const user = await currentUser(req);
    if (!user) throw new HttpError(401, "Sign in to continue.");
    return user;
  }

  async function requireMatch(matchId) {
    if (!await matchExists(db, matchId)) throw new HttpError(404, "Match not found.");
  }

  function broadcastLocal(matchId, data) {
    const matchClients = clients.get(matchId);
    if (!matchClients) return;
    for (const client of matchClients) {
      if (client.replaying) client.pending.push(data);
      else sendSocket(client.socket, data);
    }
  }

  function broadcast(matchId, data) {
    broadcastLocal(matchId, data);
    if (redisPublisher) {
      void redisPublisher.publish("pitchsync:fanout", JSON.stringify({ origin: instanceId, matchId, data }))
        .catch((error) => console.error("Redis fan-out publish failed:", error.message));
    }
  }

  async function chatRateLimit(key) {
    if (!redisPublisher) return rateLimit(chatTimes, key, 5, 10_000);
    const redisKey = `pitchsync:chat-rate:${key}`;
    const count = await redisPublisher.incr(redisKey);
    if (count === 1) await redisPublisher.pExpire(redisKey, 10_000);
    return count <= 5;
  }

  async function sendPush(matchId, title, body) {
    if (!pushConfigured) return;
    const subscriptions = await db.prepare(`
      SELECT endpoint, subscription_json FROM push_subscriptions WHERE match_id = ?
    `).all(matchId);
    await Promise.all(subscriptions.map(async (row) => {
      try {
        await webPush.sendNotification(JSON.parse(row.subscription_json), JSON.stringify({
          title, body, url: `/?matchId=${encodeURIComponent(matchId)}`
        }));
      } catch (error) {
        if (error.statusCode === 404 || error.statusCode === 410) {
          await db.prepare("DELETE FROM push_subscriptions WHERE endpoint = ?").run(row.endpoint);
        } else {
          console.error("Push notification failed:", error.message);
        }
      }
    }));
  }

  async function createInningsSummary(matchId, inningsNumber) {
    const match = await getMatch(db, matchId);
    if (!match || match.dataMode === "score-snapshot") return;
    const scorecard = await getScorecard(db, match, inningsNumber);
    const innings = scorecard.innings.find((row) => row.innings === inningsNumber);
    if (!innings) return;
    const topBatter = innings.batting.slice().sort((a, b) => b.runs - a.runs)[0];
    const topBowler = innings.bowling.slice().sort((a, b) => b.wickets - a.wickets || a.runs - b.runs)[0];
    const boundaries = innings.batting.reduce((sum, player) => sum + player.fours + player.sixes, 0);
    let highlights = [
      `${innings.team} finished on ${innings.runs}/${innings.wickets} in ${innings.overs} overs.`,
      topBatter
        ? `${topBatter.name} led the innings with ${topBatter.runs} runs from ${topBatter.balls} balls.`
        : "No batter has recorded a delivery in this innings.",
      topBowler?.wickets
        ? `${topBowler.name} took ${topBowler.wickets} wicket${topBowler.wickets === 1 ? "" : "s"} for ${topBowler.runs} runs.`
        : `${boundaries} boundary${boundaries === 1 ? "" : "ies"} were hit in the innings.`
    ];
    let source = "scorebook";
    if (geminiKey) {
      try {
        const facts = JSON.stringify({
          team: innings.team,
          score: `${innings.runs}/${innings.wickets}`,
          overs: innings.overs,
          batting: innings.batting,
          bowling: innings.bowling,
          boundaries
        });
        const generated = await geminiText(geminiKey, geminiModel,
          `Return only a JSON array of exactly three concise highlight strings. Use only the supplied cricket scorebook facts. Do not infer events, add names, or invent numbers. Facts: ${facts}`);
        const parsed = JSON.parse(generated.replace(/^```(?:json)?\s*|\s*```$/g, ""));
        const allowedNumbers = new Set(facts.match(/\d+(?:\.\d+)?/g) || []);
        const valid = Array.isArray(parsed) && parsed.length === 3 &&
          parsed.every((item) => typeof item === "string" && item.length > 0 && item.length <= 220) &&
          parsed.every((item) => (item.match(/\d+(?:\.\d+)?/g) || []).every((number) => allowedNumbers.has(number)));
        if (valid) {
          highlights = parsed;
          source = "gemini";
        }
      } catch (error) {
        console.error("AI innings summary failed:", error.message);
      }
    }
    const createdAt = new Date().toISOString();
    await db.prepare(`
      INSERT INTO innings_summaries (match_id, innings, highlights_json, source, created_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(match_id, innings) DO UPDATE SET
        highlights_json = excluded.highlights_json, source = excluded.source, created_at = excluded.created_at
    `).run(matchId, inningsNumber, JSON.stringify(highlights), source, createdAt);
    broadcast(matchId, { type: "innings_summary", innings: inningsNumber, highlights, source });
  }

  async function syncCricketSnapshot({ force = false } = {}) {
    if (!cricketApiKey) throw new Error("CRICKET_API_KEY is not configured.");
    if (cricketSyncPromise) return cricketSyncPromise;
    cricketSyncPromise = (async () => {
      const latest = await db.prepare(`
        SELECT match_id FROM external_score_snapshots
        ORDER BY CASE match_status WHEN 'live' THEN 0 WHEN 'upcoming' THEN 1 ELSE 2 END, updated_at DESC
      `).all();
      const syncState = await db.prepare(`
        SELECT checked_at FROM provider_sync_state WHERE provider = 'cricapi'
      `).get();
      const previousSyncAt = syncState ? Date.parse(syncState.checked_at) || lastCricketSyncAt : lastCricketSyncAt;
      if (!force && previousSyncAt && Date.now() - previousSyncAt < cricketPollInterval) {
        return Promise.all(latest.map((row) => getMatch(db, row.match_id)));
      }
      const endpoint = new URL(cricketApiUrl);
      endpoint.searchParams.set("apikey", cricketApiKey);
      endpoint.searchParams.set("offset", "0");
      const response = await cricketFetch(endpoint, { signal: AbortSignal.timeout(10_000) });
      if (!response.ok) throw new Error(`CricAPI returned HTTP ${response.status}.`);
      const payload = await response.json();
      if (payload.status !== "success" || !Array.isArray(payload.data)) {
        throw new Error(typeof payload.reason === "string" ? `CricAPI: ${payload.reason}` : "CricAPI returned an invalid response.");
      }
      const checkedAt = new Date().toISOString();
      await db.prepare(`
        INSERT INTO provider_sync_state (provider, checked_at) VALUES ('cricapi', ?)
        ON CONFLICT(provider) DO UPDATE SET checked_at = excluded.checked_at
      `).run(checkedAt);
      lastCricketSyncAt = Date.parse(checkedAt);
      const available = payload.data;
      const selected = cricketMatchId
        ? available.filter((match) => String(match.id) === String(cricketMatchId))
        : available;
      const matches = selected.map(normalizeExternalMatch);
      const updatedAt = new Date().toISOString();
      for (const match of matches) {
        await db.prepare(`
          INSERT INTO matches (id, team_a, team_b, status, current_innings, created_at)
          VALUES (?, ?, ?, ?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET
            team_a = excluded.team_a, team_b = excluded.team_b,
            status = excluded.status, current_innings = excluded.current_innings
        `).run(match.id, match.teams[0], match.teams[1], match.status, match.currentInnings, updatedAt);
        await db.prepare(`
          INSERT INTO external_score_snapshots (
            match_id, source_match_id, match_name, match_format, batting_team, bowling_team,
            current_innings, runs, wickets, legal_balls, run_rate, match_status,
            innings_json, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(match_id) DO UPDATE SET
            source_match_id = excluded.source_match_id,
            match_name = excluded.match_name,
            match_format = excluded.match_format,
            batting_team = excluded.batting_team,
            bowling_team = excluded.bowling_team,
            current_innings = excluded.current_innings,
            runs = excluded.runs,
            wickets = excluded.wickets,
            legal_balls = excluded.legal_balls,
            run_rate = excluded.run_rate,
            match_status = excluded.match_status,
            innings_json = excluded.innings_json,
            updated_at = excluded.updated_at
        `).run(
          match.id, match.sourceMatchId, match.name, match.format, match.battingTeam, match.bowlingTeam,
          match.currentInnings, match.score.runs, match.score.wickets, match.score.legalBalls,
          match.score.runRate, match.status, JSON.stringify(match.innings), updatedAt
        );
        broadcast(match.id, { type: "score", updatedAt });
      }
      await db.prepare("DELETE FROM external_score_snapshots WHERE updated_at <> ?").run(updatedAt);
      return Promise.all(matches.map((match) => getMatch(db, match.id)));
    })();
    try {
      return await cricketSyncPromise;
    } finally {
      cricketSyncPromise = null;
    }
  }

  async function getCurrentMatches() {
    if (!cricketApiKey) return [await getMatch(db, demoId)];
    const syncState = await db.prepare(`
      SELECT checked_at FROM provider_sync_state WHERE provider = 'cricapi'
    `).get();
    const lastChecked = syncState ? Date.parse(syncState.checked_at) || 0 : lastCricketSyncAt;
    const due = !lastChecked || Date.now() - lastChecked >= cricketPollInterval;
    if (due) await syncCricketSnapshot();
    const matches = await db.prepare(`
      SELECT match_id FROM external_score_snapshots
      ORDER BY CASE match_status WHEN 'live' THEN 0 WHEN 'upcoming' THEN 1 ELSE 2 END, updated_at DESC, match_name ASC
    `).all();
    return Promise.all(matches.map((row) => getMatch(db, row.match_id)));
  }

  function startCricketPolling() {
    if (!cricketApiKey || cricketTimer || cricketPollInterval <= 0) return;
    void syncCricketSnapshot().catch((error) => console.error("CricAPI score sync failed:", error.message));
    cricketTimer = setInterval(() => {
      void syncCricketSnapshot().catch((error) => console.error("CricAPI score sync failed:", error.message));
    }, Math.max(cricketPollInterval, 60_000));
    cricketTimer.unref();
  }

  function stopCricketPollingIfIdle() {
    if (activeSockets.size || !cricketTimer) return;
    clearInterval(cricketTimer);
    cricketTimer = undefined;
  }

  async function createBall(matchId = demoId) {
    const matchRow = await db.prepare("SELECT * FROM matches WHERE id = ?").get(matchId);
    if (!matchRow) throw new HttpError(404, "Match not found.");
    if (matchRow.status === "completed" && matchId !== demoId) throw new HttpError(409, "This match is complete.");
    let innings = matchRow.current_innings;
    let stats = await inningsStats(db, matchId, innings);
    if (stats.legal_balls >= 120 || stats.wickets >= 10) {
      if (innings >= 2 && matchId !== demoId) {
        await db.prepare("UPDATE matches SET status = 'completed' WHERE id = ?").run(matchId);
        throw new HttpError(409, "This match is complete.");
      }
      innings += 1;
      await db.prepare("UPDATE matches SET current_innings = ? WHERE id = ?").run(innings, matchId);
      stats = await inningsStats(db, matchId, innings);
    }
    const battingTeam = teams[(innings - 1) % 2];
    const bowlingTeam = teams[innings % 2];
    const roll = Math.random();
    let runs = 0;
    let wickets = 0;
    let legal = 1;
    let event = "dot";
    if (roll < 0.26) {
      runs = 0;
      event = "dot";
    } else if (roll < 0.54) {
      runs = 1;
      event = "run";
    } else if (roll < 0.66) {
      runs = 2;
      event = "two";
    } else if (roll < 0.76) {
      runs = 4;
      event = "four";
    } else if (roll < 0.81) {
      runs = 6;
      event = "six";
    } else if (roll < 0.87) {
      wickets = 1;
      event = "wicket";
    } else if (roll < 0.94) {
      runs = 1;
      legal = 0;
      event = "wide";
    } else {
      runs = 1;
      legal = 0;
      event = "no-ball";
    }
    const overNumber = Math.floor(stats.legal_balls / 6) + 1;
    const ballNumber = (stats.legal_balls % 6) + 1;
    let battingState = await db.prepare(`
      SELECT striker, non_striker, next_batter_index FROM innings_batting_state
      WHERE match_id = ? AND innings = ?
    `).get(matchId, innings);
    if (!battingState) {
      battingState = {
        striker: battingTeam.players[0],
        non_striker: battingTeam.players[1],
        next_batter_index: 2
      };
      await db.prepare(`
        INSERT INTO innings_batting_state (match_id, innings, striker, non_striker, next_batter_index)
        VALUES (?, ?, ?, ?, ?)
      `).run(matchId, innings, battingState.striker, battingState.non_striker, battingState.next_batter_index);
    }
    const previousBall = await db.prepare(`
      SELECT bowler, over_number FROM balls
      WHERE match_id = ? AND innings = ? ORDER BY seq DESC LIMIT 1
    `).get(matchId, innings);
    const batter = battingState.striker;
    const bowler = previousBall?.over_number === overNumber
      ? previousBall.bowler
      : bowlingTeam.players[Math.floor(Math.random() * bowlingTeam.players.length)];
    const ball = {
      match_id: matchId,
      innings,
      over_number: overNumber,
      ball_number: ballNumber,
      batter,
      bowler,
      runs,
      wickets,
      legal,
      event,
      commentary: ""
    };
    ball.commentary = fallbackCommentary(ball);
    const result = await db.insertBall(`
      INSERT INTO balls (match_id, innings, over_number, ball_number, batter, bowler, runs, wickets, legal, event, commentary, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `, [
      ball.match_id, ball.innings, ball.over_number, ball.ball_number, ball.batter, ball.bowler,
      ball.runs, ball.wickets, ball.legal, ball.event, ball.commentary, new Date().toISOString()
    ]);
    ball.seq = Number(result.lastInsertRowid);
    ball.type = "ball";
    if (wickets && battingState.next_batter_index < battingTeam.players.length) {
      battingState.striker = battingTeam.players[battingState.next_batter_index];
      battingState.next_batter_index += 1;
    } else if (runs % 2 === 1) {
      [battingState.striker, battingState.non_striker] = [battingState.non_striker, battingState.striker];
    }
    if (legal && ballNumber === 6) {
      [battingState.striker, battingState.non_striker] = [battingState.non_striker, battingState.striker];
    }
    await db.prepare(`
      UPDATE innings_batting_state
      SET striker = ?, non_striker = ?, next_batter_index = ?
      WHERE match_id = ? AND innings = ?
    `).run(
      battingState.striker, battingState.non_striker, battingState.next_batter_index, matchId, innings
    );
    const afterStats = await inningsStats(db, matchId, innings);
    const inningsEnded = afterStats.wickets >= 10 || afterStats.legal_balls >= 120;
    await scorePredictions(db, matchId, innings, overNumber, inningsEnded);
    broadcast(matchId, ball);
    if (wickets) {
      void sendPush(matchId, "Wicket!", `${batter} is out in innings ${innings}.`)
        .catch((error) => console.error("Wicket push failed:", error.message));
    }
    if (inningsEnded) {
      const completedMatch = matchId !== demoId && innings >= 2;
      const nextInnings = completedMatch ? innings : innings + 1;
      await db.prepare("UPDATE matches SET current_innings = ?, status = ? WHERE id = ?")
        .run(nextInnings, completedMatch ? "completed" : "live", matchId);
      const inningsResult = await inningsScore(db, matchId, innings);
      broadcast(matchId, {
        type: "innings_end",
        innings,
        score: inningsResult,
        completed: completedMatch
      });
      void sendPush(
        matchId,
        completedMatch ? "Match complete" : "Innings complete",
        `${inningsResult.runs}/${inningsResult.wickets} in ${inningsResult.overs} overs.`
      ).catch((error) => console.error("Innings-end push failed:", error.message));
      void createInningsSummary(matchId, innings)
        .catch((error) => console.error("Innings summary persistence failed:", error.message));
    }
    if (geminiKey) {
      void geminiText(geminiKey, geminiModel,
        `Write one short, lively cricket commentary line using only these delivery facts. Do not add facts: ${JSON.stringify(ball)}`)
        .then(async (commentary) => {
          await db.prepare("UPDATE balls SET commentary = ? WHERE seq = ?").run(commentary, ball.seq);
          broadcast(matchId, { type: "commentary", seq: ball.seq, commentary });
        })
        .catch((error) => console.error("AI commentary failed:", error.message));
    }
    return ball;
  }

  async function handle(req, res) {
    const url = new URL(req.url, "http://localhost");
    const path = url.pathname;
    try {
      await ready;
      if (req.method === "GET" && path === "/api/health") {
        return json(res, 200, { status: "ok" });
      }
      if (req.method === "GET" && path === "/api/health/storage") {
        return json(res, 200, { storage: db.kind });
      }
      if (req.method === "GET" && path === "/api/push/vapid-public-key") {
        return json(res, 200, { enabled: pushConfigured, publicKey: pushConfigured ? vapidPublicKey : null });
      }
      if (req.method === "POST" && path === "/api/push/subscribe") {
        if (!pushConfigured) throw new HttpError(503, "Push notifications are not configured.");
        const user = await requireUser(req);
        const body = await readJson(req);
        const subscription = body.subscription;
        const matchId = typeof body.matchId === "string" ? body.matchId : "";
        if (!subscription || typeof subscription.endpoint !== "string" ||
            !isTrustedPushEndpoint(subscription.endpoint) ||
            typeof subscription.keys?.p256dh !== "string" || typeof subscription.keys?.auth !== "string") {
          throw new HttpError(400, "A valid browser push subscription is required.");
        }
        await requireMatch(matchId);
        await db.prepare(`
          INSERT INTO push_subscriptions (id, user_id, match_id, endpoint, subscription_json, created_at)
          VALUES (?, ?, ?, ?, ?, ?)
          ON CONFLICT(endpoint) DO UPDATE SET
            user_id = excluded.user_id, match_id = excluded.match_id,
            subscription_json = excluded.subscription_json
        `).run(
          randomBytes(16).toString("hex"), user.id, matchId, subscription.endpoint,
          JSON.stringify(subscription), new Date().toISOString()
        );
        return json(res, 201, { status: "subscribed" });
      }
      if (req.method === "POST" && path === "/api/push/unsubscribe") {
        const user = await requireUser(req);
        const body = await readJson(req);
        if (typeof body.endpoint !== "string" || !isTrustedPushEndpoint(body.endpoint)) {
          throw new HttpError(400, "A valid push subscription endpoint is required.");
        }
        await db.prepare("DELETE FROM push_subscriptions WHERE endpoint = ? AND user_id = ?")
          .run(body.endpoint, user.id);
        return json(res, 200, { status: "unsubscribed" });
      }
      if (req.method === "POST" && path === "/api/auth/forgot-password") {
        const body = await readJson(req);
        const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new HttpError(400, "Enter a valid email address.");
        if (!emailTransport || !emailFrom) {
          throw new HttpError(503, "Password reset email is not configured. Please contact the site administrator.");
        }
        const forwardedFor = req.headers["x-forwarded-for"];
        const clientIp = typeof forwardedFor === "string"
          ? forwardedFor.split(",").at(-1).trim() || req.socket.remoteAddress || "unknown"
          : req.socket.remoteAddress || "unknown";
        if (!rateLimit(resetRequestTimes, `ip:${clientIp}`, 20, 15 * 60 * 1000) ||
            !rateLimit(resetRequestTimes, `email:${email}`, 5, 15 * 60 * 1000)) {
          throw new HttpError(429, "Too many reset requests. Please wait before trying again.");
        }
        await db.prepare("DELETE FROM password_reset_tokens WHERE expires_at <= ?").run(new Date().toISOString());
        const user = await db.prepare("SELECT id, email FROM users WHERE email = ?").get(email);
        if (user) {
          const token = randomBytes(32).toString("base64url");
          const tokenHash = createHash("sha256").update(token).digest("hex");
          const createdAt = new Date();
          const expiresAt = new Date(createdAt.getTime() + resetTokenTtlMs).toISOString();
          await db.prepare("DELETE FROM password_reset_tokens WHERE user_id = ?").run(user.id);
          await db.prepare(`
            INSERT INTO password_reset_tokens (token_hash, user_id, expires_at, created_at)
            VALUES (?, ?, ?, ?)
          `).run(tokenHash, user.id, expiresAt, createdAt.toISOString());
          const resetUrl = new URL("/", appBaseUrl);
          resetUrl.hash = new URLSearchParams({ reset: token }).toString();
          try {
            await emailTransport.sendMail({
              from: emailFrom,
              to: user.email,
              subject: "Reset your PitchSync Live password",
              text: `Use this secure link to reset your password. It expires in one hour:\n\n${resetUrl.href}\n\nIf you did not request this, you can ignore this email.`
            });
          } catch (error) {
            await db.prepare("DELETE FROM password_reset_tokens WHERE token_hash = ?").run(tokenHash);
            console.error("Password reset email failed:", error.code || error.name);
            throw new HttpError(502, "Could not send a reset email. Please try again later.");
          }
        }
        return json(res, 202, { message: "If an account exists for that email, reset instructions have been sent." });
      }
      if (req.method === "POST" && path === "/api/auth/reset-password") {
        const body = await readJson(req);
        if (typeof body.token !== "string" || body.token.length < 32 || body.token.length > 200) {
          throw new HttpError(400, "Reset link is invalid or expired.");
        }
        validatePassword(body.password);
        const tokenHash = createHash("sha256").update(body.token).digest("hex");
        const now = new Date().toISOString();
        const nextPassword = passwordRecord(body.password);
        await db.transaction(async (transaction) => {
          const reset = await transaction.prepare(`
            SELECT user_id FROM password_reset_tokens
            WHERE token_hash = ? AND expires_at > ?
          `).get(tokenHash, now);
          if (!reset) throw new HttpError(400, "Reset link is invalid or expired.");
          const consumed = await transaction.prepare(`
            DELETE FROM password_reset_tokens WHERE token_hash = ? AND expires_at > ?
          `).run(tokenHash, now);
          if (!affectedRows(consumed)) throw new HttpError(400, "Reset link is invalid or expired.");
          await transaction.prepare(`
            UPDATE users SET password_salt = ?, password_hash = ? WHERE id = ?
          `).run(nextPassword.salt, nextPassword.hash, reset.user_id);
          await transaction.prepare(`
            INSERT INTO user_auth_versions (user_id, version) VALUES (?, 1)
            ON CONFLICT(user_id) DO UPDATE SET version = version + 1
          `).run(reset.user_id);
          await transaction.prepare("DELETE FROM password_reset_tokens WHERE user_id = ?").run(reset.user_id);
        });
        return json(res, 200, { status: "password_updated" });
      }
      if (req.method === "POST" && (path === "/api/auth/signup" || path === "/api/auth/login")) {
        const body = await readJson(req);
        const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new HttpError(400, "Enter a valid email address.");
        validatePassword(body.password);
        let user;
        if (path.endsWith("/signup")) {
          const name = typeof body.name === "string" ? body.name.trim().slice(0, 60) : "";
          if (!name) throw new HttpError(400, "Name is required.");
          if (await db.prepare("SELECT id FROM users WHERE email = ?").get(email)) {
            throw new HttpError(409, "An account with this email already exists.");
          }
          const id = randomBytes(16).toString("hex");
          const record = passwordRecord(body.password);
          await db.prepare(`
            INSERT INTO users (id, email, password_salt, password_hash, name, role, created_at)
            VALUES (?, ?, ?, ?, ?, 'fan', ?)
          `).run(id, email, record.salt, record.hash, name, new Date().toISOString());
          user = await getUserById(db, id);
        } else {
          const stored = await db.prepare("SELECT * FROM users WHERE email = ?").get(email);
          const candidate = stored && scryptSync(body.password, stored.password_salt, 64);
          const expected = stored && Buffer.from(stored.password_hash, "hex");
          if (!stored || !timingSafeEqual(candidate, expected)) throw new HttpError(401, "Email or password is incorrect.");
          user = safeUser(stored);
        }
        const authVersion = await db.prepare("SELECT version FROM user_auth_versions WHERE user_id = ?").get(user.id);
        return json(res, 200, {
          token: signToken(user, secret, Number(authVersion?.version || 0)),
          user: safeUser(user)
        });
      }
      if (req.method === "GET" && path === "/api/matches") {
        return json(res, 200, { matches: await getCurrentMatches() });
      }
      const ballsRoute = path.match(/^\/api\/matches\/([^/]+)\/balls$/);
      if (req.method === "GET" && ballsRoute) {
        const matchId = decodeURIComponent(ballsRoute[1]);
        await requireMatch(matchId);
        const since = Number(url.searchParams.get("since") || 0);
        if (!Number.isSafeInteger(since) || since < 0) throw new HttpError(400, "since must be a non-negative sequence number.");
        const balls = await db.prepare(`
          SELECT seq, match_id, innings, over_number, ball_number, batter, bowler,
                 runs, wickets, legal, event, commentary, created_at
          FROM balls WHERE match_id = ? AND seq > ? ORDER BY seq
        `).all(matchId, since);
        return json(res, 200, { balls: balls.map((ball) => ({ ...ball, seq: Number(ball.seq) })) });
      }
      const scorecardRoute = path.match(/^\/api\/matches\/([^/]+)\/scorecard$/);
      if (req.method === "GET" && scorecardRoute) {
        const matchId = decodeURIComponent(scorecardRoute[1]);
        await requireMatch(matchId);
        const match = await getMatch(db, matchId);
        return json(res, 200, await getScorecard(db, match, null));
      }
      const leaderboardRoute = path.match(/^\/api\/matches\/([^/]+)\/leaderboard$/);
      if (req.method === "GET" && leaderboardRoute) {
        const matchId = decodeURIComponent(leaderboardRoute[1]);
        await requireMatch(matchId);
        return json(res, 200, { leaderboard: await leaderboard(db, matchId) });
      }
      const predictionRoute = path.match(/^\/api\/matches\/([^/]+)\/predictions$/);
      if (req.method === "POST" && predictionRoute) {
        const user = await requireUser(req);
        const matchId = decodeURIComponent(predictionRoute[1]);
        await requireMatch(matchId);
        if (await db.prepare("SELECT match_id FROM external_score_snapshots WHERE match_id = ?").get(matchId)) {
          throw new HttpError(409, "Predictions need ball-by-ball data, which this score-snapshot feed does not provide.");
        }
        const body = await readJson(req);
        if (!Number.isSafeInteger(body.innings) || body.innings < 1 ||
            !Number.isSafeInteger(body.over) || body.over < 1 || !buckets.includes(body.bucket)) {
          throw new HttpError(400, "Provide an innings, over and bucket of 0-5, 6-10 or 11+.");
        }
        if (await db.prepare(`
          SELECT seq FROM balls WHERE match_id = ? AND innings = ? AND over_number = ? LIMIT 1
        `).get(matchId, body.innings, body.over)) {
          throw new HttpError(409, "Predictions for this over are locked.");
        }
        try {
          await db.prepare(`
            INSERT INTO predictions (id, match_id, user_id, innings, over_number, bucket, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?)
          `).run(randomBytes(16).toString("hex"), matchId, user.id, body.innings, body.over, body.bucket, new Date().toISOString());
        } catch (error) {
          if (error.errcode === 2067 || error.code === "23505") throw new HttpError(409, "You already predicted this over.");
          throw error;
        }
        return json(res, 201, { status: "saved", innings: body.innings, over: body.over, bucket: body.bucket });
      }
      const chatRoute = path.match(/^\/api\/matches\/([^/]+)\/chat$/);
      if (req.method === "GET" && chatRoute) {
        const matchId = decodeURIComponent(chatRoute[1]);
        await requireMatch(matchId);
        const messages = await db.prepare(`
          SELECT c.id, c.match_id AS "matchId", c.user_id AS "userId", c.user_name AS name,
                 c.text, c.created_at AS "createdAt",
                 COALESCE(s.status, 'approved') AS "moderationStatus"
          FROM chat_messages c
          LEFT JOIN chat_moderation_status s ON s.message_id = c.id
          WHERE c.match_id = ? ORDER BY c.created_at DESC, c.id DESC LIMIT 50
        `).all(matchId);
        messages.reverse();
        const reactionRows = await db.prepare(`
          SELECT r.message_id, r.reaction, COUNT(*) AS count
          FROM chat_reactions r JOIN chat_messages c ON c.id = r.message_id
          WHERE c.match_id = ? GROUP BY r.message_id, r.reaction
        `).all(matchId);
        const user = await currentUser(req);
        const selectedRows = user
          ? await db.prepare(`
            SELECT r.message_id, r.reaction FROM chat_reactions r
            JOIN chat_messages c ON c.id = r.message_id
            WHERE c.match_id = ? AND r.user_id = ?
          `).all(matchId, user.id)
          : [];
        const selected = new Set(selectedRows.map((row) => `${row.message_id}:${row.reaction}`));
        const reactionsByMessage = new Map();
        for (const row of reactionRows) {
          const reactions = reactionsByMessage.get(row.message_id) || [];
          reactions.push({
            reaction: row.reaction,
            count: Number(row.count),
            selected: selected.has(`${row.message_id}:${row.reaction}`)
          });
          reactionsByMessage.set(row.message_id, reactions);
        }
        for (const message of messages) message.reactions = reactionsByMessage.get(message.id) || [];
        return json(res, 200, { messages });
      }
      if (req.method === "POST" && chatRoute) {
        const user = await requireUser(req);
        const matchId = decodeURIComponent(chatRoute[1]);
        await requireMatch(matchId);
        const body = await readJson(req);
        const text = typeof body.text === "string" ? body.text.trim() : "";
        if (!text || text.length > 500) throw new HttpError(400, "Message must be between 1 and 500 characters.");
        const key = `${matchId}:${user.id}`;
        if (!await chatRateLimit(key)) {
          throw new HttpError(429, "Slow down — you can send 5 messages every 10 seconds.");
        }
        let moderated = textLooksAbusive(text);
        if (geminiKey) {
          try {
            const moderation = await geminiText(geminiKey, geminiModel,
              `Moderate this cricket fan chat message. Decide if it contains abuse, harassment, hate or threats. Reply with exactly SAFE or ABUSE. Message: ${JSON.stringify(text)}`);
            moderated = moderated || /\bABUSE\b/i.test(moderation);
          } catch (error) {
            console.error("AI chat moderation failed:", error.message);
          }
        }
        if (moderated) throw new HttpError(422, "This message was blocked by chat moderation.");
        const message = {
          id: randomBytes(16).toString("hex"),
          matchId,
          userId: user.id,
          name: user.name,
          text,
          createdAt: new Date().toISOString(),
          moderationStatus: "approved",
          reactions: []
        };
        await db.prepare(`
          INSERT INTO chat_messages (id, match_id, user_id, user_name, text, created_at)
          VALUES (?, ?, ?, ?, ?, ?)
        `).run(message.id, matchId, user.id, user.name, text, message.createdAt);
        await db.prepare(`
          INSERT INTO chat_moderation_status (message_id, status, updated_at) VALUES (?, 'approved', ?)
        `).run(message.id, message.createdAt);
        broadcast(matchId, { type: "chat", message });
        return json(res, 201, { message });
      }
      const reactionRoute = path.match(/^\/api\/matches\/([^/]+)\/chat\/([^/]+)\/reactions$/);
      if (req.method === "POST" && reactionRoute) {
        const user = await requireUser(req);
        const matchId = decodeURIComponent(reactionRoute[1]);
        const messageId = decodeURIComponent(reactionRoute[2]);
        await requireMatch(matchId);
        const body = await readJson(req);
        const allowedReactions = ["👏", "🔥", "❤️", "😂"];
        if (!allowedReactions.includes(body.reaction)) throw new HttpError(400, "Choose a supported chat reaction.");
        const message = await db.prepare("SELECT id FROM chat_messages WHERE id = ? AND match_id = ?")
          .get(messageId, matchId);
        if (!message) throw new HttpError(404, "Chat message not found.");
        const existing = await db.prepare(`
          SELECT message_id FROM chat_reactions WHERE message_id = ? AND user_id = ? AND reaction = ?
        `).get(messageId, user.id, body.reaction);
        if (existing) {
          await db.prepare("DELETE FROM chat_reactions WHERE message_id = ? AND user_id = ? AND reaction = ?")
            .run(messageId, user.id, body.reaction);
        } else {
          await db.prepare(`
            INSERT INTO chat_reactions (message_id, user_id, reaction, created_at) VALUES (?, ?, ?, ?)
          `).run(messageId, user.id, body.reaction, new Date().toISOString());
        }
        const counts = await db.prepare(`
          SELECT reaction, COUNT(*) AS count FROM chat_reactions
          WHERE message_id = ? GROUP BY reaction
        `).all(messageId);
        const selected = await db.prepare(`
          SELECT reaction FROM chat_reactions WHERE message_id = ? AND user_id = ?
        `).all(messageId, user.id);
        const selectedReactions = new Set(selected.map((row) => row.reaction));
        const reactions = counts.map((row) => ({
          reaction: row.reaction,
          count: Number(row.count),
          selected: selectedReactions.has(row.reaction)
        }));
        broadcast(matchId, {
          type: "chat_reactions",
          messageId,
          reactions: reactions.map(({ reaction, count }) => ({ reaction, count, selected: false }))
        });
        return json(res, 200, { reactions });
      }
      const reportRoute = path.match(/^\/api\/matches\/([^/]+)\/chat\/([^/]+)\/report$/);
      if (req.method === "POST" && reportRoute) {
        const user = await requireUser(req);
        const matchId = decodeURIComponent(reportRoute[1]);
        const messageId = decodeURIComponent(reportRoute[2]);
        await requireMatch(matchId);
        const body = await readJson(req);
        const reason = typeof body.reason === "string" ? body.reason.trim().slice(0, 120) : "";
        if (!reason) throw new HttpError(400, "A short report reason is required.");
        const message = await db.prepare("SELECT id FROM chat_messages WHERE id = ? AND match_id = ?")
          .get(messageId, matchId);
        if (!message) throw new HttpError(404, "Chat message not found.");
        try {
          await db.prepare(`
            INSERT INTO chat_reports (id, message_id, reporter_id, reason, created_at)
            VALUES (?, ?, ?, ?, ?)
          `).run(randomBytes(16).toString("hex"), messageId, user.id, reason, new Date().toISOString());
        } catch (error) {
          if (error.errcode === 2067 || error.code === "23505") {
            throw new HttpError(409, "You already reported this message.");
          }
          throw error;
        }
        const updatedAt = new Date().toISOString();
        await db.prepare(`
          INSERT INTO chat_moderation_status (message_id, status, updated_at)
          VALUES (?, 'under_review', ?)
          ON CONFLICT(message_id) DO UPDATE SET status = 'under_review', updated_at = excluded.updated_at
        `).run(messageId, updatedAt);
        broadcast(matchId, { type: "chat_moderation", messageId, status: "under_review" });
        return json(res, 201, { status: "under_review" });
      }
      const askRoute = path.match(/^\/api\/matches\/([^/]+)\/ask$/);
      if (req.method === "POST" && askRoute) {
        await requireUser(req);
        const matchId = decodeURIComponent(askRoute[1]);
        await requireMatch(matchId);
        const body = await readJson(req);
        const question = typeof body.question === "string" ? body.question.trim().slice(0, 300) : "";
        if (!question) throw new HttpError(400, "Question is required.");
        const match = await getMatch(db, matchId);
        const lowerQuestion = question.toLowerCase();
        const asksPlayerStats = /\b(top scorer|most runs|highest (?:run )?scorer|who scored (?:the )?most|top wicket.?taker|most wickets|leading wicket.?taker|last ball|latest ball|last delivery|what happened)\b/.test(lowerQuestion);
        const groundedAnswer = match.dataMode === "score-snapshot" && asksPlayerStats
          ? "This score-snapshot feed does not include player or delivery details, so I can't answer that from the available match data."
          : await describeAsk(question, match, db);
        let answer = groundedAnswer;
        if (geminiKey && !groundedAnswer.startsWith("I can only answer") &&
            !groundedAnswer.startsWith("This score-snapshot") &&
            !groundedAnswer.startsWith("There are no") && !groundedAnswer.startsWith("No deliveries")) {
          try {
            const generated = await geminiText(geminiKey, geminiModel,
              `Answer the user's cricket question in one sentence using only these recorded facts. Do not add names, events, or numbers. If the facts do not answer it, say so.\nFacts: ${groundedAnswer}\nQuestion: ${question}`);
            const allowedNumbers = new Set(groundedAnswer.match(/\d+(?:\.\d+)?/g) || []);
            const generatedNumbers = generated.match(/\d+(?:\.\d+)?/g) || [];
            if (generatedNumbers.every((number) => allowedNumbers.has(number))) answer = generated;
          } catch (error) {
            console.error("AI match Q&A failed:", error.message);
          }
        }
        return json(res, 200, { answer });
      }
      const simulateRoute = path.match(/^\/api\/matches\/([^/]+)\/simulate$/);
      if (req.method === "POST" && simulateRoute) {
        const user = await requireUser(req);
        if (user.role !== "admin") throw new HttpError(403, "Admin role required.");
        const matchId = decodeURIComponent(simulateRoute[1]);
        if (await db.prepare("SELECT match_id FROM external_score_snapshots WHERE match_id = ?").get(matchId)) {
          throw new HttpError(409, "Manual simulation is disabled for a real score-snapshot match.");
        }
        return json(res, 201, { ball: await createBall(matchId) });
      }
      if (req.method === "GET" && [
        "/", "/index.html", "/style.css", "/app.js", "/manifest.webmanifest",
        "/service-worker.js", "/icon.svg"
      ].includes(path)) {
        const file = path === "/" ? "index.html" : path.slice(1);
        const content = await readFile(join(publicDir, file));
        res.writeHead(200, { "content-type": mimeTypes[extname(file)], "cache-control": "no-cache" });
        return res.end(content);
      }
      return json(res, 404, { error: "Not found." });
    } catch (error) {
      if (error instanceof HttpError) return json(res, error.status, { error: error.message });
      console.error("Request failed:", error);
      if (!res.headersSent) return json(res, 500, { error: "Internal server error." });
      res.end();
    }
  }

  const server = createServer((req, res) => {
    void handle(req, res);
  });

  async function handleUpgrade(req, socket) {
    const url = new URL(req.url, "http://localhost");
    const matchId = url.searchParams.get("matchId");
    const since = Number(url.searchParams.get("since") || 0);
    const key = req.headers["sec-websocket-key"];
    await ready;
    if (url.pathname !== "/ws" || !matchId ||
        !Number.isSafeInteger(since) || since < 0 ||
        req.headers["sec-websocket-version"] !== "13" || !key) {
      socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
      return;
    }
    if (!await matchExists(db, matchId)) {
      socket.end("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
      return;
    }
    const accept = createHash("sha1").update(key + wsGuid).digest("base64");
    socket.write([
      "HTTP/1.1 101 Switching Protocols",
      "Upgrade: websocket",
      "Connection: Upgrade",
      `Sec-WebSocket-Accept: ${accept}`,
      "\r\n"
    ].join("\r\n"));
    const client = { socket, matchId, buffer: Buffer.alloc(0), replaying: true, pending: [] };
    activeSockets.add(client);
    const matchClients = clients.get(matchId) || new Set();
    clients.set(matchId, matchClients);
    matchClients.add(client);
    client.remove = () => {
      client.closed = true;
      matchClients.delete(client);
      activeSockets.delete(client);
      if (!matchClients.size) clients.delete(matchId);
      stopCricketPollingIfIdle();
    };
    socket.on("data", (chunk) => parseSocketFrames(client, chunk));
    socket.on("close", client.remove);
    socket.on("error", client.remove);
    let missed;
    try {
      missed = await db.prepare(`
        SELECT seq, match_id, innings, over_number, ball_number, batter, bowler,
               runs, wickets, legal, event, commentary, created_at
        FROM balls WHERE match_id = ? AND seq > ? ORDER BY seq
      `).all(matchId, since);
    } catch (error) {
      client.remove();
      socket.destroy();
      throw error;
    }
    if (client.closed) return;
    const replayed = new Set();
    for (const ball of missed) {
      const seq = Number(ball.seq);
      replayed.add(seq);
      sendSocket(socket, { type: "ball", ...ball, seq });
    }
    client.replaying = false;
    const pendingBalls = client.pending
      .filter((message) => message.type === "ball")
      .sort((left, right) => Number(left.seq) - Number(right.seq));
    for (const ball of pendingBalls) {
      const seq = Number(ball.seq);
      if (seq <= since || replayed.has(seq)) continue;
      replayed.add(seq);
      sendSocket(socket, ball);
    }
    for (const pending of client.pending) {
      if (pending.type !== "ball") sendSocket(socket, pending);
    }
    client.pending.length = 0;
    startCricketPolling();
  }

  server.on("upgrade", (req, socket) => {
    void handleUpgrade(req, socket).catch((error) => {
      console.error("WebSocket connection failed:", error);
      if (!socket.destroyed) socket.end("HTTP/1.1 500 Internal Server Error\r\nConnection: close\r\n\r\n");
    });
  });

  const autoSimulator = options.autoSimulator ?? (!cricketApiKey && (!redisUrl || process.env.SIMULATOR_ENABLED === "true"));
  if (autoSimulator) {
    simulatorTimer = setInterval(() => {
      void ready.then(() => createBall(demoId))
        .catch((error) => {
          if (error.status === 409 && simulatorTimer) {
            clearInterval(simulatorTimer);
            simulatorTimer = undefined;
          } else {
            console.error("Demo simulator failed:", error);
          }
        });
    }, options.simulatorInterval || 2000);
    simulatorTimer.unref();
  }

  return {
    server,
    db,
    ready,
    simulateBall: createBall,
    syncCricketSnapshot,
    close: async () => {
      if (simulatorTimer) clearInterval(simulatorTimer);
      if (cricketTimer) clearInterval(cricketTimer);
      for (const client of activeSockets) client.socket.destroy();
      try {
        await ready;
      } finally {
        try {
          await Promise.all([
            db.close(),
            redisPublisher?.isOpen ? redisPublisher.quit() : Promise.resolve(),
            redisSubscriber?.isOpen ? redisSubscriber.quit() : Promise.resolve()
          ]);
        } catch (error) {
          console.error("Application shutdown failed:", error.message);
        }
      }
    }
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const app = createApp();
  const port = Number(process.env.PORT || 3000);
  app.ready.then(() => {
    app.server.listen(port, () => {
      console.log(`PitchSync Live running at http://localhost:${port}`);
      console.log(`Database backend: ${app.db.kind}`);
    });
  }).catch((error) => {
    console.error("Application startup failed:", error);
    process.exitCode = 1;
  });
  const shutdown = () => {
    app.server.close(() => {
      void app.close().then(() => process.exit(0));
    });
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}
