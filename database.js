import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import pg from "pg";

const { Pool } = pg;

const schema = `
  CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    email TEXT NOT NULL UNIQUE,
    password_salt TEXT NOT NULL,
    password_hash TEXT NOT NULL,
    name TEXT NOT NULL,
    role TEXT NOT NULL CHECK (role IN ('fan', 'admin')),
    created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS password_reset_tokens (
    token_hash TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id),
    expires_at TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS password_reset_user ON password_reset_tokens(user_id);
  CREATE TABLE IF NOT EXISTS user_auth_versions (
    user_id TEXT PRIMARY KEY REFERENCES users(id),
    version INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS matches (
    id TEXT PRIMARY KEY,
    team_a TEXT NOT NULL,
    team_b TEXT NOT NULL,
    status TEXT NOT NULL,
    current_innings INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS balls (
    seq __SEQUENCE__ PRIMARY KEY,
    match_id TEXT NOT NULL REFERENCES matches(id),
    innings INTEGER NOT NULL,
    over_number INTEGER NOT NULL,
    ball_number INTEGER NOT NULL,
    batter TEXT NOT NULL,
    bowler TEXT NOT NULL,
    runs INTEGER NOT NULL,
    wickets INTEGER NOT NULL DEFAULT 0,
    legal INTEGER NOT NULL,
    event TEXT NOT NULL,
    commentary TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS balls_match_seq ON balls(match_id, seq);
  CREATE INDEX IF NOT EXISTS balls_innings_over ON balls(match_id, innings, over_number);
  CREATE TABLE IF NOT EXISTS innings_batting_state (
    match_id TEXT NOT NULL REFERENCES matches(id),
    innings INTEGER NOT NULL,
    striker TEXT NOT NULL,
    non_striker TEXT NOT NULL,
    next_batter_index INTEGER NOT NULL,
    PRIMARY KEY (match_id, innings)
  );
  CREATE TABLE IF NOT EXISTS predictions (
    id TEXT PRIMARY KEY,
    match_id TEXT NOT NULL REFERENCES matches(id),
    user_id TEXT NOT NULL REFERENCES users(id),
    innings INTEGER NOT NULL,
    over_number INTEGER NOT NULL,
    bucket TEXT NOT NULL CHECK (bucket IN ('0-5', '6-10', '11+')),
    points INTEGER NOT NULL DEFAULT 0,
    scored INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    UNIQUE (match_id, user_id, innings, over_number)
  );
  CREATE TABLE IF NOT EXISTS chat_messages (
    id TEXT PRIMARY KEY,
    match_id TEXT NOT NULL REFERENCES matches(id),
    user_id TEXT NOT NULL REFERENCES users(id),
    user_name TEXT NOT NULL,
    text TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS chat_reactions (
    message_id TEXT NOT NULL REFERENCES chat_messages(id),
    user_id TEXT NOT NULL REFERENCES users(id),
    reaction TEXT NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (message_id, user_id, reaction)
  );
  CREATE TABLE IF NOT EXISTS chat_reports (
    id TEXT PRIMARY KEY,
    message_id TEXT NOT NULL REFERENCES chat_messages(id),
    reporter_id TEXT NOT NULL REFERENCES users(id),
    reason TEXT NOT NULL,
    created_at TEXT NOT NULL,
    UNIQUE (message_id, reporter_id)
  );
  CREATE TABLE IF NOT EXISTS chat_moderation_status (
    message_id TEXT PRIMARY KEY REFERENCES chat_messages(id),
    status TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS innings_summaries (
    match_id TEXT NOT NULL REFERENCES matches(id),
    innings INTEGER NOT NULL,
    highlights_json TEXT NOT NULL,
    source TEXT NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (match_id, innings)
  );
  CREATE TABLE IF NOT EXISTS push_subscriptions (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id),
    match_id TEXT NOT NULL REFERENCES matches(id),
    endpoint TEXT NOT NULL UNIQUE,
    subscription_json TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS external_score_snapshots (
    match_id TEXT PRIMARY KEY REFERENCES matches(id),
    source_match_id TEXT NOT NULL,
    match_name TEXT NOT NULL,
    match_format TEXT NOT NULL,
    batting_team TEXT NOT NULL,
    bowling_team TEXT NOT NULL,
    current_innings INTEGER NOT NULL,
    runs INTEGER NOT NULL,
    wickets INTEGER NOT NULL,
    legal_balls INTEGER NOT NULL,
    run_rate REAL NOT NULL,
    match_status TEXT NOT NULL,
    innings_json TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS provider_sync_state (
    provider TEXT PRIMARY KEY,
    checked_at TEXT NOT NULL
  );
`;

function postgresPlaceholders(sql) {
  let index = 0;
  return sql.replace(/\?/g, () => `$${++index}`);
}

class SQLiteStore {
  constructor(path) {
    this.kind = "sqlite";
    if (path !== ":memory:") mkdirSync(dirname(resolve(path)), { recursive: true });
    this.connection = new DatabaseSync(path);
    this.connection.exec(`PRAGMA foreign_keys = ON; ${path === ":memory:" ? "" : "PRAGMA journal_mode = WAL;"}`);
  }

  async initialize() {
    this.connection.exec(schema.replace("__SEQUENCE__", "INTEGER"));
  }

  async get(sql, values = []) {
    return this.connection.prepare(sql).get(...values);
  }

  prepare(sql) {
    return {
      get: (...values) => this.get(sql, values),
      all: (...values) => this.all(sql, values),
      run: (...values) => this.run(sql, values)
    };
  }

  async transaction(callback) {
    this.connection.exec("BEGIN IMMEDIATE");
    try {
      const result = await callback(this);
      this.connection.exec("COMMIT");
      return result;
    } catch (error) {
      this.connection.exec("ROLLBACK");
      throw error;
    }
  }

  async all(sql, values = []) {
    return this.connection.prepare(sql).all(...values);
  }

  async run(sql, values = []) {
    return this.connection.prepare(sql).run(...values);
  }

  async insertBall(sql, values) {
    return this.run(sql, values);
  }

  async close() {
    this.connection.close();
  }
}

class PostgresStore {
  constructor(connectionString) {
    this.kind = "postgres";
    this.pool = new Pool({ connectionString });
  }

  async initialize() {
    await this.pool.query(schema.replace("__SEQUENCE__", "BIGSERIAL"));
  }

  async get(sql, values = []) {
    const result = await this.pool.query(postgresPlaceholders(sql), values);
    return result.rows[0];
  }

  prepare(sql) {
    return {
      get: (...values) => this.get(sql, values),
      all: (...values) => this.all(sql, values),
      run: (...values) => this.run(sql, values)
    };
  }

  async transaction(callback) {
    const client = await this.pool.connect();
    const transactionStore = {
      prepare: (sql) => ({
        get: async (...values) => {
          const result = await client.query(postgresPlaceholders(sql), values);
          return result.rows[0];
        },
        all: async (...values) => {
          const result = await client.query(postgresPlaceholders(sql), values);
          return result.rows;
        },
        run: (...values) => client.query(postgresPlaceholders(sql), values)
      })
    };
    try {
      await client.query("BEGIN");
      const result = await callback(transactionStore);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  async all(sql, values = []) {
    const result = await this.pool.query(postgresPlaceholders(sql), values);
    return result.rows;
  }

  async run(sql, values = []) {
    return this.pool.query(postgresPlaceholders(sql), values);
  }

  async insertBall(sql, values) {
    const result = await this.pool.query(`${postgresPlaceholders(sql)} RETURNING seq`, values);
    return { lastInsertRowid: Number(result.rows[0].seq) };
  }

  async close() {
    await this.pool.end();
  }
}

export function createDatabase({ databaseUrl, dbPath }) {
  if (databaseUrl) return new PostgresStore(databaseUrl);
  if (!dbPath) throw new Error("Set DATABASE_URL for PostgreSQL or DB_PATH for local SQLite.");
  return new SQLiteStore(dbPath);
}
