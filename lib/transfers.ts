import type { DatabaseSync } from "node:sqlite";
import { splitCost } from "./split.ts";

/**
 * Transfers and credit: the money side of /api/shares.
 *
 * A transfer (an e-Transfer, identified by its bank reference) pays shares oldest first. Money it
 * can't spend yet is the payer's credit with that host: the sum of their transfers minus the
 * transfer_shares rows those transfers paid. Credit is worked out from rows every time, never
 * stored, so unticking a share, removing a player or deleting a session frees money by itself.
 *
 * Plain Node (no Next.js imports) so tests can run it against a temporary database.
 */

export type Db = Pick<DatabaseSync, "prepare" | "exec">;

export type Share = {
  session_id: number;
  date: string;
  venue: string;
  host: string;
  host_id: number;
  player: string;
  player_id: number;
  share_cents: number;
};

export type Ticked = {
  session_id: number;
  player: string;
  host: string;
  date: string;
  venue: string;
  share_cents: number;
  /** Paid at least partly from money sent before this transfer (or from credit, when a session is logged). */
  from_credit: boolean;
};

/** "CHRIS+KAI+BOK  YUNG" → "chris kai bok yung" (Interac writes spaces as +). */
export const normalizeName = (s: unknown) =>
  String(s ?? "").replace(/[\s+]+/g, " ").trim().toLowerCase();

type Row = Record<string, unknown>;
const one = <T,>(db: Db, sql: string, ...args: (string | number | null)[]) =>
  db.prepare(sql).get(...args) as T | undefined;
const all = <T,>(db: Db, sql: string, ...args: (string | number | null)[]) =>
  db.prepare(sql).all(...args) as T[];

/**
 * Runs fn in a savepoint: a transaction of its own, or nested inside the caller's.
 * With rollback: true everything is undone (dry runs).
 */
export function atomically<T>(db: Db, fn: () => T, opts: { rollback?: boolean } = {}): T {
  const name = `sp_${Math.random().toString(36).slice(2, 10)}`;
  db.exec(`SAVEPOINT ${name}`);
  try {
    const out = fn();
    if (opts.rollback) db.exec(`ROLLBACK TO ${name}`);
    db.exec(`RELEASE ${name}`);
    return out;
  } catch (err) {
    db.exec(`ROLLBACK TO ${name}`);
    db.exec(`RELEASE ${name}`);
    throw err;
  }
}

function shareMap(db: Db, sessionId: number): Map<number, number> {
  const s = one<{ cost: number }>(db, "SELECT cost_cents AS cost FROM sessions WHERE id = ?", sessionId);
  if (!s) return new Map();
  const ids = all<{ p: number }>(db, "SELECT player_id AS p FROM session_players WHERE session_id = ?", sessionId).map((r) => r.p);
  return splitCost(s.cost, ids);
}

/** Unpaid shares (the host's own share excluded), oldest session first. */
export function unpaidShares(db: Db, filter: { playerId?: number; hostId?: number } = {}): Share[] {
  const sessions = all<{ id: number; date: string; venue: string; cost: number; paid_by: number; host: string }>(
    db,
    `SELECT s.id, s.date, s.venue, s.cost_cents AS cost, s.paid_by, h.name AS host
       FROM sessions s JOIN players h ON h.id = s.paid_by
      WHERE (?1 IS NULL OR s.paid_by = ?1) ORDER BY s.date, s.id`,
    filter.hostId ?? null,
  );
  const out: Share[] = [];
  for (const s of sessions) {
    const rows = all<{ player_id: number; paid: number; name: string }>(
      db,
      `SELECT sp.player_id, sp.paid, p.name FROM session_players sp
         JOIN players p ON p.id = sp.player_id WHERE sp.session_id = ?`,
      s.id,
    );
    const shares = splitCost(s.cost, rows.map((r) => r.player_id));
    for (const r of rows) {
      if (r.paid || r.player_id === s.paid_by) continue;
      if (filter.playerId !== undefined && r.player_id !== filter.playerId) continue;
      out.push({
        session_id: s.id, date: s.date, venue: s.venue, host: s.host, host_id: s.paid_by,
        player: r.name, player_id: r.player_id, share_cents: shares.get(r.player_id) ?? 0,
      });
    }
  }
  return out;
}

/** Each of the player's transfers to the host with money left, oldest first. */
function creditPools(db: Db, playerId: number, hostId: number) {
  return all<{ id: number; left: number }>(
    db,
    `SELECT t.id, t.amount_cents - COALESCE((SELECT SUM(share_cents) FROM transfer_shares ts WHERE ts.transfer_id = t.id), 0) AS left
       FROM transfers t WHERE t.player_id = ? AND t.host_id = ? ORDER BY t.id`,
    playerId, hostId,
  ).filter((p) => p.left > 0);
}

export function creditCents(db: Db, playerId: number, hostId: number): number {
  return creditPools(db, playerId, hostId).reduce((n, p) => n + p.left, 0);
}

/** Unused credit per (player, host), for balances: money sent that no ticked share accounts for yet. */
export function allCredits(db: Db): { fromId: number; toId: number; amountCents: number }[] {
  return all<{ fromId: number; toId: number; amountCents: number }>(
    db,
    `SELECT t.player_id AS fromId, t.host_id AS toId,
            SUM(t.amount_cents) - COALESCE(SUM((SELECT SUM(share_cents) FROM transfer_shares ts WHERE ts.transfer_id = t.id)), 0) AS amountCents
       FROM transfers t WHERE t.player_id IS NOT NULL
      GROUP BY t.player_id, t.host_id`,
  ).filter((c) => c.amountCents > 0).map((c) => ({ ...c }));
}

/**
 * Ticks the player's oldest unpaid shares owed to the host while their credit covers each one,
 * oldest share first, spending the oldest transfers first. Stops at the first share it can't cover.
 * newTransferId: shares not paid wholly by that transfer are marked from_credit.
 */
export function applyCredit(db: Db, playerId: number, hostId: number, newTransferId?: number): Ticked[] {
  const pools = creditPools(db, playerId, hostId);
  let available = pools.reduce((n, p) => n + p.left, 0);
  if (available <= 0) return [];
  const ticked: Ticked[] = [];
  const addRow = db.prepare(
    `INSERT INTO transfer_shares (transfer_id, session_id, player_id, share_cents) VALUES (?, ?, ?, ?)
     ON CONFLICT (transfer_id, session_id, player_id) DO UPDATE SET share_cents = share_cents + excluded.share_cents`,
  );
  const tick = db.prepare("UPDATE session_players SET paid = 1 WHERE session_id = ? AND player_id = ? AND paid = 0");
  for (const s of unpaidShares(db, { playerId, hostId })) {
    if (s.share_cents <= 0) continue;
    if (s.share_cents > available) break;
    let need = s.share_cents;
    let fromOther = false;
    for (const pool of pools) {
      if (need === 0) break;
      if (pool.left === 0) continue;
      const take = Math.min(pool.left, need);
      addRow.run(pool.id, s.session_id, playerId, take);
      pool.left -= take;
      need -= take;
      if (pool.id !== newTransferId) fromOther = true;
    }
    tick.run(s.session_id, playerId);
    available -= s.share_cents;
    ticked.push({
      session_id: s.session_id, player: s.player, host: s.host, date: s.date, venue: s.venue,
      share_cents: s.share_cents, from_credit: fromOther,
    });
  }
  return ticked;
}

/** A payer name from the bank → a player id: a learned payer name first, then an exact player name. */
export function resolvePayer(db: Db, payerName: string): number | null {
  const key = normalizeName(payerName);
  if (!key) return null;
  const learned = one<{ id: number }>(db, "SELECT player_id AS id FROM payer_names WHERE payer_name = ?", key);
  if (learned) return learned.id;
  const players = all<{ id: number; name: string }>(db, "SELECT id, name FROM players");
  const exact = players.filter((p) => normalizeName(p.name) === key);
  return exact.length === 1 ? exact[0].id : null;
}

export type TransferInput = {
  reference?: unknown;
  payer_name?: unknown;
  player?: unknown;
  host?: unknown;
  amount_cents?: unknown;
  received_at?: unknown;
  actor?: unknown;
  dry_run?: unknown;
};

export type TransferOutcome = {
  status: number;
  body: Row;
  /** Shares ticked, for Discord posts after the commit. Empty for dry runs and repeats. */
  ticked: Ticked[];
};

const REFERENCE = /^[A-Za-z0-9-]{4,40}$/;

/**
 * Records a payment. With a reference it is idempotent: the same reference again returns the
 * first answer with duplicate: true and changes nothing; the same reference with a different
 * amount or payer is refused with 409. The transfer row is inserted before any share is ticked,
 * so two calls racing on one reference can't both tick (the second hits the UNIQUE constraint).
 */
export function recordTransfer(db: Db, input: TransferInput, opts: { requireReference?: boolean } = {}): TransferOutcome {
  const bad = (error: string, status = 400): TransferOutcome => ({ status, body: { error }, ticked: [] });
  const reference = input.reference == null || input.reference === "" ? null : String(input.reference).trim();
  const payerName = String(input.payer_name ?? "").replace(/\+/g, " ").replace(/\s+/g, " ").trim().slice(0, 120) || null;
  const playerName = String(input.player ?? "").trim() || null;
  const hostName = String(input.host ?? "Lian").trim();
  const amount = Number(input.amount_cents);
  const receivedAt = input.received_at == null ? null : String(input.received_at).slice(0, 40);
  const actor = String(input.actor ?? "").trim().slice(0, 60) || "API";
  const dryRun = input.dry_run === true;

  if (!Number.isInteger(amount) || amount <= 0) return bad("amount_cents must be a positive integer");
  if (!playerName && !payerName) return bad("send player (a planner name) or payer_name (the name on the transfer)");
  if (reference !== null && !REFERENCE.test(reference)) return bad("reference must be 4-40 letters, digits or dashes");
  if (reference === null && opts.requireReference) return bad("reference is required");

  const host = one<{ id: number; name: string }>(db, "SELECT id, name FROM players WHERE name = ? COLLATE NOCASE", hostName);
  if (!host) return bad(`no player named "${hostName}" to be the host`, 404);

  let playerId: number | null = null;
  if (playerName) {
    const p = one<{ id: number }>(db, "SELECT id FROM players WHERE name = ? COLLATE NOCASE", playerName);
    if (!p) {
      const players = all<{ name: string }>(db, "SELECT name FROM players ORDER BY name").map((r) => r.name);
      return { status: 404, body: { error: `no player named "${playerName}"`, players }, ticked: [] };
    }
    playerId = p.id;
  } else if (payerName) {
    playerId = resolvePayer(db, payerName);
  }
  if (playerId === null && reference === null) {
    return bad(`no player matches "${payerName}"; send a reference so it can be saved as unmatched`, 404);
  }

  if (reference !== null) {
    const seen = repeatOf(db, reference, amount, playerName ? playerId : null, payerName);
    if (seen) return seen;
  }

  try {
    return atomically(db, () => {
      const { lastInsertRowid } = db
        .prepare(
          `INSERT INTO transfers (reference, payer_name, player_id, host_id, amount_cents, received_at, actor)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(reference, payerName, playerId, host.id, amount, receivedAt, actor);
      const transferId = Number(lastInsertRowid);
      const ticked = playerId === null ? [] : applyCredit(db, playerId, host.id, transferId);
      const body = summary(db, { transferId, reference, playerId, host, amount, dryRun, ticked });
      if (!dryRun) db.prepare("UPDATE transfers SET result = ? WHERE id = ?").run(JSON.stringify(body), transferId);
      return { status: playerId === null ? 202 : 200, body, ticked: dryRun ? [] : ticked };
    }, { rollback: dryRun });
  } catch (err) {
    // Another call with the same reference committed first: answer as a repeat of it.
    if (reference !== null && String(err).includes("UNIQUE")) {
      const seen = repeatOf(db, reference, amount, playerName ? playerId : null, payerName);
      if (seen) return seen;
    }
    throw err;
  }
}

function repeatOf(db: Db, reference: string, amount: number, playerId: number | null, payerName: string | null): TransferOutcome | null {
  const t = one<{ id: number; amount_cents: number; player_id: number | null; payer_name: string | null; result: string | null }>(
    db, "SELECT id, amount_cents, player_id, payer_name, result FROM transfers WHERE reference = ?", reference,
  );
  if (!t) return null;
  const samePayer =
    (playerId === null || t.player_id === playerId) &&
    (payerName === null || t.payer_name === null || normalizeName(t.payer_name) === normalizeName(payerName));
  if (t.amount_cents !== amount || !samePayer) {
    return {
      status: 409,
      body: { error: "this reference was already recorded with a different amount or payer", reference, transfer_id: t.id },
      ticked: [],
    };
  }
  const first = t.result ? (JSON.parse(t.result) as Row) : { transfer_id: t.id, reference };
  return { status: 200, body: { ...first, duplicate: true }, ticked: [] };
}

function summary(
  db: Db,
  a: { transferId: number; reference: string | null; playerId: number | null; host: { id: number; name: string }; amount: number; dryRun: boolean; ticked: Ticked[] },
): Row {
  const player = a.playerId === null ? null : one<{ name: string }>(db, "SELECT name FROM players WHERE id = ?", a.playerId)?.name ?? null;
  const owed = a.playerId === null ? [] : unpaidShares(db, { playerId: a.playerId, hostId: a.host.id });
  const credit = a.playerId === null ? 0 : creditCents(db, a.playerId, a.host.id);
  const tickedCents = a.ticked.reduce((n, s) => n + s.share_cents, 0);
  return {
    transfer_id: a.dryRun ? null : a.transferId,
    reference: a.reference,
    status: a.playerId === null ? "unmatched" : tickedCents > 0 ? "ticked" : "nothing_owed",
    player,
    host: a.host.name,
    dry_run: a.dryRun,
    duplicate: false,
    amount_cents: a.amount,
    ticked: a.ticked.map(({ session_id, date, venue, share_cents, from_credit }) => ({ session_id, date, venue, share_cents, from_credit })),
    ticked_cents: tickedCents,
    credit_cents: credit,
    leftover_cents: credit, // older clients read this name
    still_owed: owed.map(({ session_id, date, venue, share_cents }) => ({ session_id, date, venue, share_cents })),
    still_owed_cents: owed.reduce((n, s) => n + s.share_cents, 0),
  };
}

/** Unticking Paid: shares a transfer paid give their money back as credit (not re-applied). */
export function uncoverShare(db: Db, sessionId: number, playerId: number) {
  db.prepare("DELETE FROM transfer_shares WHERE session_id = ? AND player_id = ?").run(sessionId, playerId);
}

/**
 * After a session's cost, host or players change: shares a transfer paid are checked against
 * the new split. A smaller share frees the difference as credit; a larger share, or a share now
 * owed to a different host, is unticked and its money freed. Returns the (player, host) pairs whose
 * credit should be applied again.
 */
export function reconcileSession(db: Db, sessionId: number): { playerId: number; hostId: number }[] {
  const session = one<{ host: number }>(db, "SELECT paid_by AS host FROM sessions WHERE id = ?", sessionId);
  if (!session) return [];
  const shares = shareMap(db, sessionId);
  const rows = all<{ transfer_id: number; player_id: number; share_cents: number; t_host: number }>(
    db,
    `SELECT ts.transfer_id, ts.player_id, ts.share_cents, t.host_id AS t_host
       FROM transfer_shares ts JOIN transfers t ON t.id = ts.transfer_id
      WHERE ts.session_id = ? ORDER BY ts.player_id, ts.transfer_id DESC`,
    sessionId,
  );
  const byPlayer = new Map<number, typeof rows>();
  for (const r of rows) byPlayer.set(r.player_id, [...(byPlayer.get(r.player_id) ?? []), r]);
  const reapply: { playerId: number; hostId: number }[] = [];
  for (const [playerId, list] of byPlayer) {
    const share = playerId === session.host ? 0 : shares.get(playerId) ?? 0;
    const covered = list.reduce((n, r) => n + r.share_cents, 0);
    const hostMoved = list.some((r) => r.t_host !== session.host);
    if (share === 0 || hostMoved || covered < share) {
      uncoverShare(db, sessionId, playerId);
      db.prepare("UPDATE session_players SET paid = 0 WHERE session_id = ? AND player_id = ?").run(sessionId, playerId);
      for (const h of new Set(list.map((r) => r.t_host))) reapply.push({ playerId, hostId: h });
      if (share > 0 && hostMoved) reapply.push({ playerId, hostId: session.host });
    } else if (covered > share) {
      // Give back the newest money first, keep the oldest paying the share.
      let excess = covered - share;
      for (const r of list) {
        if (excess === 0) break;
        const cut = Math.min(excess, r.share_cents);
        if (cut === r.share_cents) {
          db.prepare("DELETE FROM transfer_shares WHERE transfer_id = ? AND session_id = ? AND player_id = ?").run(r.transfer_id, sessionId, playerId);
        } else {
          db.prepare("UPDATE transfer_shares SET share_cents = share_cents - ? WHERE transfer_id = ? AND session_id = ? AND player_id = ?")
            .run(cut, r.transfer_id, sessionId, playerId);
        }
        excess -= cut;
      }
      reapply.push({ playerId, hostId: session.host });
    }
  }
  return reapply;
}

/** Credit for everyone in a session, e.g. right after it's logged. */
export function applyCreditForSession(db: Db, sessionId: number): Ticked[] {
  const s = one<{ host: number }>(db, "SELECT paid_by AS host FROM sessions WHERE id = ?", sessionId);
  if (!s) return [];
  const players = all<{ p: number }>(db, "SELECT player_id AS p FROM session_players WHERE session_id = ? AND player_id <> ?", sessionId, s.host);
  return players.flatMap(({ p }) => applyCredit(db, p, s.host).map((t) => ({ ...t, from_credit: true })));
}

export type Unmatched = { id: number; reference: string | null; payer_name: string | null; amount_cents: number; received_at: string | null; host: string };

export function unmatchedTransfers(db: Db): Unmatched[] {
  return all<Unmatched>(
    db,
    `SELECT t.id, t.reference, t.payer_name, t.amount_cents, t.received_at, h.name AS host
       FROM transfers t JOIN players h ON h.id = t.host_id
      WHERE t.player_id IS NULL ORDER BY t.id`,
  ).map((r) => ({ ...r }));
}

/** Admin assigns an unmatched transfer: the payer name is remembered and the money applied. */
export function assignTransfer(db: Db, transferId: number, playerId: number, actor: string): Ticked[] | { error: string } {
  return atomically(db, () => {
    const t = one<{ payer_name: string | null; host_id: number; player_id: number | null }>(
      db, "SELECT payer_name, host_id, player_id FROM transfers WHERE id = ?", transferId,
    );
    if (!t) return { error: "That transfer no longer exists." };
    if (t.player_id !== null) return { error: "That transfer is already assigned." };
    if (!one(db, "SELECT 1 AS x FROM players WHERE id = ?", playerId)) return { error: "Pick a player." };
    if (playerId === t.host_id) return { error: "A player can't pay themselves." };
    db.prepare("UPDATE transfers SET player_id = ? WHERE id = ?").run(playerId, transferId);
    const key = normalizeName(t.payer_name);
    if (key) {
      db.prepare(
        `INSERT INTO payer_names (payer_name, player_id, actor) VALUES (?, ?, ?)
         ON CONFLICT (payer_name) DO UPDATE SET player_id = excluded.player_id, actor = excluded.actor`,
      ).run(key, playerId, actor.slice(0, 60));
    }
    return applyCredit(db, playerId, t.host_id, transferId);
  });
}

/**
 * The same as the admin page picker, for /api/transfers/assign: an unmatched transfer, found by its
 * bank reference, is given to a player by name. Safe to repeat: the same reference and player again
 * answers duplicate: true and changes nothing; a reference already given to someone else gets 409.
 */
export function assignByReference(
  db: Db,
  input: { reference?: unknown; player?: unknown; actor?: unknown; dry_run?: unknown },
): TransferOutcome {
  const bad = (error: string, status = 400, extra: Row = {}): TransferOutcome => ({ status, body: { error, ...extra }, ticked: [] });
  const reference = String(input.reference ?? "").trim();
  const playerName = String(input.player ?? "").trim();
  const actor = String(input.actor ?? "").trim().slice(0, 60) || "API";
  const dryRun = input.dry_run === true;
  if (!REFERENCE.test(reference)) return bad("reference must be 4-40 letters, digits or dashes");
  if (!playerName) return bad("send player (a planner name)");
  const t = one<{ id: number; player_id: number | null; host_id: number; amount_cents: number }>(
    db, "SELECT id, player_id, host_id, amount_cents FROM transfers WHERE reference = ?", reference,
  );
  if (!t) return bad(`no transfer with reference ${reference}`, 404);
  const p = one<{ id: number }>(db, "SELECT id FROM players WHERE name = ? COLLATE NOCASE", playerName);
  if (!p) {
    const players = all<{ name: string }>(db, "SELECT name FROM players ORDER BY name").map((r) => r.name);
    return bad(`no player named "${playerName}"`, 404, { players });
  }
  const host = one<{ id: number; name: string }>(db, "SELECT id, name FROM players WHERE id = ?", t.host_id)!;
  if (t.player_id !== null) {
    if (t.player_id !== p.id) return bad("this transfer is already assigned to someone else", 409, { reference });
    return { status: 200, body: { ...summary(db, { transferId: t.id, reference, playerId: p.id, host, amount: t.amount_cents, dryRun, ticked: [] }), duplicate: true }, ticked: [] };
  }
  return atomically(db, () => {
    const r = assignTransfer(db, t.id, p.id, actor);
    if ("error" in r) return bad(r.error, 409);
    const body = summary(db, { transferId: t.id, reference, playerId: p.id, host, amount: t.amount_cents, dryRun, ticked: r });
    if (!dryRun) db.prepare("UPDATE transfers SET result = ? WHERE id = ?").run(JSON.stringify(body), t.id);
    return { status: 200, body, ticked: dryRun ? [] : r };
  }, { rollback: dryRun });
}
