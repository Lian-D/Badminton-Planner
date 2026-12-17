import type { DatabaseSync } from "node:sqlite";

/**
 * Creates and upgrades the database schema. Kept free of Next.js imports so tests and
 * one-off scripts (migration checks on a database copy) can run it with plain Node.
 */
export function migrate(db: DatabaseSync) {
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;

    CREATE TABLE IF NOT EXISTS players (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      name       TEXT NOT NULL UNIQUE COLLATE NOCASE,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS sessions (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      date       TEXT NOT NULL,
      venue      TEXT NOT NULL,
      courts     INTEGER NOT NULL CHECK (courts > 0),
      hours      REAL NOT NULL CHECK (hours > 0),
      cost_cents INTEGER NOT NULL CHECK (cost_cents >= 0),
      paid_by    INTEGER NOT NULL REFERENCES players(id),
      notes      TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS session_players (
      session_id INTEGER NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      player_id  INTEGER NOT NULL REFERENCES players(id),
      paid       INTEGER NOT NULL DEFAULT 0, -- paid their share back to the host
      PRIMARY KEY (session_id, player_id)
    );

    CREATE TABLE IF NOT EXISTS payments (
      id           INTEGER PRIMARY KEY AUTOINCREMENT,
      from_id      INTEGER NOT NULL REFERENCES players(id),
      to_id        INTEGER NOT NULL REFERENCES players(id),
      amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
      date         TEXT NOT NULL,
      note         TEXT,
      created_at   TEXT NOT NULL DEFAULT (datetime('now')),
      CHECK (from_id <> to_id)
    );

    -- Court-manager accounts (separate from voters). The first one is the admin.
    CREATE TABLE IF NOT EXISTS accounts (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      username      TEXT NOT NULL UNIQUE COLLATE NOCASE,
      password_hash TEXT NOT NULL,
      role          TEXT NOT NULL DEFAULT 'host' CHECK (role IN ('admin', 'host')),
      created_at    TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS auth_sessions (
      token_hash TEXT PRIMARY KEY,
      account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
      expires_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS settings (
      key   TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    -- when2meet-style temporary voters (name + optional password)
    CREATE TABLE IF NOT EXISTS voters (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      name          TEXT NOT NULL UNIQUE COLLATE NOCASE,
      password_hash TEXT,
      token         TEXT NOT NULL UNIQUE,
      created_at    TEXT NOT NULL DEFAULT (datetime('now'))
    );

  `);
  db.exec(votesTable("votes"));

  // Migration: databases created before the "paid" checkbox existed.
  const cols = db.prepare("PRAGMA table_info(session_players)").all() as { name: string }[];
  if (!cols.some((c) => c.name === "paid")) {
    db.exec("ALTER TABLE session_players ADD COLUMN paid INTEGER NOT NULL DEFAULT 0");
  }

  // Migration: votes from before weekend slots only allowed Mon–Fri, 7–9/8–10.
  // SQLite can't change a CHECK constraint, so rebuild the table.
  const votesSql = (db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'votes'").get() as { sql: string }).sql;
  if (votesSql.includes("BETWEEN 0 AND 4")) {
    db.exec("BEGIN");
    try {
      db.exec(votesTable("votes_new"));
      db.exec("INSERT INTO votes_new (voter_id, week_start, day, slot) SELECT voter_id, week_start, day, slot FROM votes");
      db.exec("DROP TABLE votes");
      db.exec("ALTER TABLE votes_new RENAME TO votes");
      db.exec("COMMIT");
    } catch (err) {
      db.exec("ROLLBACK");
      throw err;
    }
  }
  migrateTransfers(db);
}

/**
 * e-Transfers recorded through /api/shares (phase 0 of the lduan-platform plan).
 * A transfer's unused money is credit: its amount minus the transfer_shares it covered.
 * Credit is always worked out from these rows, never stored as a running total.
 */
function migrateTransfers(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS transfers (
      id           INTEGER PRIMARY KEY AUTOINCREMENT,
      reference    TEXT UNIQUE,                        -- Interac reference number; NULL only while it's optional
      payer_name   TEXT,                               -- the sender's name as the bank wrote it
      player_id    INTEGER REFERENCES players(id),     -- NULL = unmatched, waiting for an admin
      host_id      INTEGER NOT NULL REFERENCES players(id),
      amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
      received_at  TEXT,
      actor        TEXT NOT NULL,
      result       TEXT,                               -- the first answer, replayed for a repeated reference
      created_at   TEXT NOT NULL DEFAULT (datetime('now'))
    );

    -- Which share each transfer paid. A share paid partly from older credit has one row per transfer.
    CREATE TABLE IF NOT EXISTS transfer_shares (
      transfer_id INTEGER NOT NULL REFERENCES transfers(id) ON DELETE CASCADE,
      session_id  INTEGER NOT NULL,
      player_id   INTEGER NOT NULL,
      share_cents INTEGER NOT NULL CHECK (share_cents > 0),
      PRIMARY KEY (transfer_id, session_id, player_id),
      -- Removing a player from a session, or deleting the session, frees the money as credit.
      FOREIGN KEY (session_id, player_id) REFERENCES session_players(session_id, player_id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS transfer_shares_share ON transfer_shares (session_id, player_id);

    -- Payer names learned when an admin assigns an unmatched transfer.
    CREATE TABLE IF NOT EXISTS payer_names (
      payer_name TEXT PRIMARY KEY,                       -- normalised: lower case, single spaces
      player_id  INTEGER NOT NULL REFERENCES players(id) ON DELETE CASCADE,
      actor      TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
  `);
}

/** day: 0 = Monday … 6 = Sunday. Keep the slot list in step with SLOTS in lib/dates.ts. */
const votesTable = (name: string) => `
  CREATE TABLE IF NOT EXISTS ${name} (
    voter_id   INTEGER NOT NULL REFERENCES voters(id) ON DELETE CASCADE,
    week_start TEXT NOT NULL,
    day        INTEGER NOT NULL CHECK (day BETWEEN 0 AND 6),
    slot       TEXT NOT NULL CHECK (slot IN ('10-12', '12-2', '2-4', '4-6', '7-9', '8-10')),
    PRIMARY KEY (voter_id, week_start, day, slot)
  );
`;
