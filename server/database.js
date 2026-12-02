import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';

export function createDatabase(databasePath = process.env.DATABASE_PATH || path.resolve('data/banana-quest.sqlite')) {
  if (databasePath !== ':memory:') fs.mkdirSync(path.dirname(databasePath), { recursive: true });
  const db = new Database(databasePath);
  db.pragma('foreign_keys = ON');
  db.pragma('journal_mode = WAL');
  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      username TEXT NOT NULL COLLATE NOCASE UNIQUE,
      email TEXT NOT NULL COLLATE NOCASE UNIQUE,
      password_hash TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS game_attempts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      current_obstacle INTEGER NOT NULL DEFAULT 0,
      current_checkpoint INTEGER NOT NULL DEFAULT 0,
      correct_answers INTEGER NOT NULL DEFAULT 0,
      lives_remaining INTEGER NOT NULL DEFAULT 3,
      score INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active', 'game_over', 'completed')),
      started_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      completed_at TEXT
    );
    CREATE TABLE IF NOT EXISTS puzzles (
      id TEXT PRIMARY KEY,
      attempt_id INTEGER NOT NULL REFERENCES game_attempts(id) ON DELETE CASCADE,
      image_url TEXT NOT NULL,
      solution INTEGER NOT NULL,
      answer_submitted INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS game_results (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      attempt_id INTEGER NOT NULL UNIQUE REFERENCES game_attempts(id) ON DELETE CASCADE,
      final_score INTEGER NOT NULL,
      result TEXT NOT NULL,
      completed_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS achievements (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      achievement_name TEXT NOT NULL,
      awarded_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(user_id, achievement_name)
    );
    CREATE TABLE IF NOT EXISTS quest_sessions (
      sid TEXT PRIMARY KEY,
      sess TEXT NOT NULL,
      expires INTEGER NOT NULL,
      user_id INTEGER
    );
    CREATE TABLE IF NOT EXISTS password_reset_tokens (
      token_hash TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      used_at INTEGER
    );
    CREATE TABLE IF NOT EXISTS user_mfa (
      user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      secret_ciphertext TEXT,
      secret_iv TEXT,
      secret_tag TEXT,
      enabled INTEGER NOT NULL DEFAULT 0 CHECK(enabled IN (0, 1)),
      last_totp_step INTEGER,
      pending_secret_ciphertext TEXT,
      pending_secret_iv TEXT,
      pending_secret_tag TEXT,
      pending_expires_at INTEGER,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS recovery_codes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      code_hash TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      used_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS attempts_by_user ON game_attempts(user_id, started_at DESC);
    CREATE INDEX IF NOT EXISTS sessions_by_expiry ON quest_sessions(expires);
    CREATE INDEX IF NOT EXISTS reset_tokens_by_user ON password_reset_tokens(user_id, expires_at);
    CREATE INDEX IF NOT EXISTS recovery_codes_by_user ON recovery_codes(user_id, used_at);
  `);
  const sessionColumns = db.prepare('PRAGMA table_info(quest_sessions)').all();
  if (!sessionColumns.some(column => column.name === 'user_id')) {
    db.exec('ALTER TABLE quest_sessions ADD COLUMN user_id INTEGER');
  }
  db.exec('CREATE INDEX IF NOT EXISTS sessions_by_user ON quest_sessions(user_id)');
  const legacySessions = db.prepare('SELECT sid, sess FROM quest_sessions WHERE user_id IS NULL').all();
  const setSessionUser = db.prepare('UPDATE quest_sessions SET user_id = ? WHERE sid = ? AND user_id IS NULL');
  for (const row of legacySessions) {
    const stored = JSON.parse(row.sess);
    const userId = stored.user?.id ?? stored.pendingAuth?.userId ?? null;
    if (userId !== null) setSessionUser.run(userId, row.sid);
  }
  return db;
}