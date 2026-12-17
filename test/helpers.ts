import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { migrate } from "../lib/schema.ts";
import { computeBalances, type Payment, type Player, type Session } from "../lib/split.ts";
import { allCredits, type Db } from "../lib/transfers.ts";

/** A fresh database file in a temporary folder (a file, so several connections can share it). */
export function tempDb(): { db: DatabaseSync; file: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bp-test-"));
  const file = path.join(dir, "test.db");
  const db = new DatabaseSync(file, { timeout: 5000 });
  migrate(db);
  return { db, file };
}

export function addPlayers(db: Db, ...names: string[]): Record<string, number> {
  const ids: Record<string, number> = {};
  for (const n of names) ids[n] = Number(db.prepare("INSERT INTO players (name) VALUES (?)").run(n).lastInsertRowid);
  return ids;
}

/** A session costing costCents, paid by host, shared by host + players (even split). */
export function addSession(db: Db, date: string, costCents: number, hostId: number, playerIds: number[]): number {
  const id = Number(
    db.prepare("INSERT INTO sessions (date, venue, courts, hours, cost_cents, paid_by) VALUES (?, 'Gym', 1, 2, ?, ?)")
      .run(date, costCents, hostId).lastInsertRowid,
  );
  for (const p of [hostId, ...playerIds]) db.prepare("INSERT INTO session_players (session_id, player_id) VALUES (?, ?)").run(id, p);
  return id;
}

export const isPaid = (db: Db, sessionId: number, playerId: number) =>
  (db.prepare("SELECT paid FROM session_players WHERE session_id = ? AND player_id = ?").get(sessionId, playerId) as { paid: number }).paid === 1;

/** Balances the way the dashboard computes them (lib/queries.ts + computeBalances). */
export function balances(db: Db) {
  const players = db.prepare("SELECT id, name FROM players").all().map((r) => ({ ...r })) as Player[];
  const rows = db.prepare("SELECT id, date, venue, courts, hours, cost_cents AS costCents, paid_by AS paidBy, notes FROM sessions").all() as Omit<Session, "playerIds" | "paidIds">[];
  const links = db.prepare("SELECT session_id AS s, player_id AS p, paid FROM session_players").all() as { s: number; p: number; paid: number }[];
  const sessions: Session[] = rows.map((s) => ({
    ...s,
    playerIds: links.filter((l) => l.s === s.id).map((l) => l.p),
    paidIds: links.filter((l) => l.s === s.id && l.paid).map((l) => l.p),
  }));
  const payments = db.prepare("SELECT id, from_id AS fromId, to_id AS toId, amount_cents AS amountCents, date, note FROM payments").all() as Payment[];
  return computeBalances(players, sessions, payments, allCredits(db));
}

export const netOf = (db: Db, playerId: number) => balances(db).find((b) => b.player.id === playerId)!.netCents;
export const totalNet = (db: Db) => balances(db).reduce((n, b) => n + b.netCents, 0);
