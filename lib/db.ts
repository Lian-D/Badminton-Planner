import "server-only";
import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import path from "node:path";
import { migrate } from "./schema";

const DB_PATH =
  process.env.DB_PATH ?? path.join(process.cwd(), "data", "badminton.db");

function open(): DatabaseSync {
  fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
  const db = new DatabaseSync(DB_PATH, { timeout: 5000 });
  migrate(db);
  return db;
}

// Opened lazily (build workers import this module in parallel) and reused
// across hot reloads in dev.
const g = globalThis as unknown as { __badmintonDb?: DatabaseSync };
const conn = () => (g.__badmintonDb ??= open());

export const db = {
  prepare: (sql: string) => conn().prepare(sql),
  exec: (sql: string) => conn().exec(sql),
};

export function transaction<T>(fn: () => T): T {
  db.exec("BEGIN");
  try {
    const result = fn();
    db.exec("COMMIT");
    return result;
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}
