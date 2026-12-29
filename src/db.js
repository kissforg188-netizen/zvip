import { mkdirSync } from 'node:fs';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, lang TEXT NOT NULL,
  voice TEXT NOT NULL CHECK (voice IN ('male','female')),
  token_hash TEXT NOT NULL UNIQUE, created_at TIMESTAMPTZ NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), created_at TIMESTAMPTZ NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS device_codes (
  code_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), expires_at TIMESTAMPTZ NOT NULL);
CREATE TABLE IF NOT EXISTS rooms (id TEXT PRIMARY KEY, created_at TIMESTAMPTZ NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS room_members (
  room_id TEXT NOT NULL REFERENCES rooms(id), user_id TEXT NOT NULL REFERENCES users(id),
  PRIMARY KEY (room_id, user_id));
CREATE INDEX IF NOT EXISTS room_members_user ON room_members(user_id);
CREATE TABLE IF NOT EXISTS invites (
  token_hash TEXT PRIMARY KEY, created_by TEXT NOT NULL REFERENCES users(id),
  expires_at TIMESTAMPTZ NOT NULL, used_by TEXT REFERENCES users(id));
CREATE TABLE IF NOT EXISTS calls (
  id TEXT PRIMARY KEY, room_id TEXT NOT NULL REFERENCES rooms(id), caller_id TEXT NOT NULL REFERENCES users(id),
  status TEXT NOT NULL CHECK (status IN ('ringing','active','ended')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(), answered_at TIMESTAMPTZ, ended_at TIMESTAMPTZ,
  end_reason TEXT, minutes_billed INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY, seq BIGINT GENERATED ALWAYS AS IDENTITY, room_id TEXT NOT NULL REFERENCES rooms(id),
  sender_id TEXT NOT NULL REFERENCES users(id), call_id TEXT REFERENCES calls(id),
  client_id TEXT NOT NULL, lang TEXT NOT NULL, text TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending','done','failed')), attempt INTEGER NOT NULL DEFAULT 1,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(), UNIQUE (sender_id, client_id));
CREATE INDEX IF NOT EXISTS messages_room ON messages(room_id, seq DESC);
CREATE TABLE IF NOT EXISTS message_translations (
  message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE, lang TEXT NOT NULL, text TEXT NOT NULL,
  PRIMARY KEY (message_id, lang));
CREATE TABLE IF NOT EXISTS ledger (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id),
  amount BIGINT NOT NULL, kind TEXT NOT NULL, ref TEXT NOT NULL UNIQUE, created_at TIMESTAMPTZ NOT NULL DEFAULT now());
CREATE INDEX IF NOT EXISTS ledger_user ON ledger(user_id, id DESC);
CREATE TABLE IF NOT EXISTS usage_events (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id),
  call_id TEXT, kind TEXT NOT NULL, provider TEXT NOT NULL, model TEXT NOT NULL,
  from_lang TEXT, to_lang TEXT, units NUMERIC NOT NULL, unit TEXT NOT NULL, cost BIGINT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now());
ALTER TABLE users ADD COLUMN IF NOT EXISTS voice_name TEXT;
CREATE TABLE IF NOT EXISTS voice_samples (
  voice TEXT NOT NULL, lang TEXT NOT NULL, mime TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY (voice, lang));
CREATE TABLE IF NOT EXISTS checks (setup TEXT PRIMARY KEY, passed_at TIMESTAMPTZ NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS push_subscriptions (
  endpoint TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), p256dh TEXT NOT NULL, auth TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now());
CREATE INDEX IF NOT EXISTS push_user ON push_subscriptions(user_id);
CREATE INDEX IF NOT EXISTS usage_created ON usage_events(created_at);
`;

export async function openDb({ databaseUrl, dataDir }) {
  let db;
  if (databaseUrl) {
    const { default: pg } = await import('pg');
    const pool = new pg.Pool({ connectionString: databaseUrl });
    db = {
      query: async (sql, params) => (await pool.query(sql, params)).rows,
      async tx(fn) {
        const client = await pool.connect();
        try {
          await client.query('BEGIN');
          const result = await fn({ query: async (sql, params) => (await client.query(sql, params)).rows });
          await client.query('COMMIT');
          return result;
        } catch (error) {
          await client.query('ROLLBACK');
          throw error;
        } finally {
          client.release();
        }
      },
      exec: (sql) => pool.query(sql),
      close: () => pool.end(),
    };
  } else {
    const { PGlite } = await import('@electric-sql/pglite');
    if (dataDir !== 'memory://') mkdirSync(dataDir, { recursive: true });
    const lite = new PGlite(dataDir);
    db = {
      query: async (sql, params) => (await lite.query(sql, params)).rows,
      tx: (fn) => lite.transaction((t) => fn({ query: async (sql, params) => (await t.query(sql, params)).rows })),
      exec: (sql) => lite.exec(sql),
      close: () => lite.close(),
    };
  }
  await db.exec(SCHEMA);
  return db;
}
