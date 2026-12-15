import { timingSafeEqual } from "node:crypto";
import { db, transaction } from "@/lib/db";
import { CacheKeys, invalidate } from "@/lib/cache";
import { notify } from "@/lib/discord";
import { formatMoney, splitCost } from "@/lib/split";

/**
 * Shares API for scripts and integrations (bank-transfer matchers, assistants, bots).
 * Auth: `Authorization: Bearer <API_TOKEN>`; with no token configured the API is off.
 *
 * GET  /api/shares                    -> players, and every unpaid share (oldest first) with its host
 * POST /api/shares {player, amount_cents, host?, actor?, dry_run?}
 *   Records a payment: ticks the player's oldest unpaid shares owed to `host` (default "Lian")
 *   while the amount covers them, exactly like ticking Paid in the court log (same update, same
 *   Discord post, credited to `actor`, default "API").
 */

type Share = {
  session_id: number;
  date: string;
  venue: string;
  host: string;
  player: string;
  player_id: number;
  share_cents: number;
};

function authorized(req: Request): boolean {
  const token = process.env.API_TOKEN ?? "";
  if (token.length < 24) return false;
  const given = (req.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "");
  const a = Buffer.from(given);
  const b = Buffer.from(token);
  return a.length === b.length && timingSafeEqual(a, b);
}

const denied = () => Response.json({ error: "unauthorized" }, { status: 401 });

/** Unpaid shares (host's own share excluded), oldest session first. */
function unpaidShares(): Share[] {
  const sessions = db
    .prepare(
      `SELECT s.id, s.date, s.venue, s.cost_cents AS cost, s.paid_by, h.name AS host
         FROM sessions s JOIN players h ON h.id = s.paid_by ORDER BY s.date, s.id`,
    )
    .all() as { id: number; date: string; venue: string; cost: number; paid_by: number; host: string }[];
  const out: Share[] = [];
  for (const s of sessions) {
    const rows = db
      .prepare(
        `SELECT sp.player_id, sp.paid, p.name FROM session_players sp
           JOIN players p ON p.id = sp.player_id WHERE sp.session_id = ?`,
      )
      .all(s.id) as { player_id: number; paid: number; name: string }[];
    const shares = splitCost(s.cost, rows.map((r) => r.player_id));
    for (const r of rows) {
      if (r.paid || r.player_id === s.paid_by) continue;
      out.push({
        session_id: s.id, date: s.date, venue: s.venue, host: s.host,
        player: r.name, player_id: r.player_id, share_cents: shares.get(r.player_id) ?? 0,
      });
    }
  }
  return out;
}

export async function GET(req: Request) {
  if (!authorized(req)) return denied();
  const players = (db.prepare("SELECT name FROM players ORDER BY name").all() as { name: string }[]).map((p) => p.name);
  return Response.json({ players, unpaid: unpaidShares() });
}

export async function POST(req: Request) {
  if (!authorized(req)) return denied();
  let body: { player?: unknown; amount_cents?: unknown; host?: unknown; actor?: unknown; dry_run?: unknown };
  try {
    body = await req.json();
  } catch {
    return Response.json({ error: "send JSON: {player, amount_cents, host?, actor?, dry_run?}" }, { status: 400 });
  }
  const name = String(body.player ?? "").trim();
  const host = String(body.host ?? "Lian").trim();
  const amount = Number(body.amount_cents);
  const dryRun = body.dry_run === true;
  const actor = String(body.actor ?? "").trim().slice(0, 60) || "API";
  if (!name || !Number.isInteger(amount) || amount <= 0) {
    return Response.json({ error: "player (a planner name) and a positive integer amount_cents are required" }, { status: 400 });
  }
  const player = db.prepare("SELECT id, name FROM players WHERE name = ? COLLATE NOCASE").get(name) as
    { id: number; name: string } | undefined;
  if (!player) {
    const players = (db.prepare("SELECT name FROM players ORDER BY name").all() as { name: string }[]).map((p) => p.name);
    return Response.json({ error: `no player named "${name}"`, players }, { status: 404 });
  }

  const owed = unpaidShares().filter(
    (s) => s.player_id === player.id && s.host.toLowerCase() === host.toLowerCase(),
  );
  const ticked: Share[] = [];
  let left = amount;
  for (const s of owed) {
    if (s.share_cents > left) break; // oldest first; stop at the first share the money can't cover
    ticked.push(s);
    left -= s.share_cents;
  }

  if (!dryRun && ticked.length) {
    transaction(() => {
      const upd = db.prepare("UPDATE session_players SET paid = 1 WHERE session_id = ? AND player_id = ? AND paid = 0");
      for (const s of ticked) upd.run(s.session_id, s.player_id);
    });
    for (const s of ticked) {
      notify("payments", () => ({
        title: `✅ ${s.player} paid ${formatMoney(s.share_cents)}`,
        description: `Their share for ${s.venue} on ${s.date}, paid to **${s.host}**`,
        actor,
        path: "/",
      }));
    }
    await invalidate(CacheKeys.costs);
  }

  const stillOwed = owed.filter((s) => !ticked.includes(s));
  return Response.json({
    player: player.name,
    host,
    dry_run: dryRun,
    amount_cents: amount,
    ticked: ticked.map(({ session_id, date, venue, share_cents }) => ({ session_id, date, venue, share_cents })),
    ticked_cents: amount - left,
    leftover_cents: left,
    still_owed: stillOwed.map(({ session_id, date, venue, share_cents }) => ({ session_id, date, venue, share_cents })),
    still_owed_cents: stillOwed.reduce((n, s) => n + s.share_cents, 0),
  });
}
