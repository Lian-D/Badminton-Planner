import { timingSafeEqual } from "node:crypto";
import { db } from "@/lib/db";
import { CacheKeys, invalidate } from "@/lib/cache";
import { postTicks } from "@/lib/transfer-posts";
import { allCredits, recordTransfer, unmatchedTransfers, unpaidShares } from "@/lib/transfers";

/**
 * Shares API for scripts and integrations (bank-transfer matchers, assistants, bots).
 * Auth: `Authorization: Bearer <API_TOKEN>`; with no token configured the API is off.
 *
 * GET  /api/shares -> players, every unpaid share (oldest first) with its host, unused credit, unmatched transfers
 * POST /api/shares {reference?, payer_name?, player?, amount_cents, received_at?, host?, actor?, dry_run?}
 *   Records a payment and ticks the payer's oldest unpaid shares owed to `host` (default "Lian")
 *   that their credit covers. Money left over stays as credit for later shares.
 *   - reference (the bank's transfer reference) makes it safe to repeat: the same reference again
 *     returns the first answer with duplicate: true and changes nothing; a different amount or
 *     payer for a known reference gets 409. Set TRANSFERS_REQUIRE_REFERENCE=1 to require it.
 *   - payer_name is matched to a player (a learned payer name, then an exact player name); `player`
 *     names the player directly. Unknown payer with a reference: saved as unmatched, 202, for an
 *     admin to assign.
 */

function authorized(req: Request): boolean {
  const token = process.env.API_TOKEN ?? "";
  if (token.length < 24) return false;
  const given = (req.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "");
  const a = Buffer.from(given);
  const b = Buffer.from(token);
  return a.length === b.length && timingSafeEqual(a, b);
}

const denied = () => Response.json({ error: "unauthorized" }, { status: 401 });

export async function GET(req: Request) {
  if (!authorized(req)) return denied();
  const players = db.prepare("SELECT id, name FROM players ORDER BY name").all() as { id: number; name: string }[];
  const name = new Map(players.map((p) => [p.id, p.name]));
  const unpaid = unpaidShares(db).map(({ session_id, date, venue, host, player, share_cents }) => ({ session_id, date, venue, host, player, share_cents }));
  const credit = allCredits(db).map((c) => ({ player: name.get(c.fromId), host: name.get(c.toId), credit_cents: c.amountCents }));
  return Response.json({ players: players.map((p) => p.name), unpaid, credit, unmatched: unmatchedTransfers(db) });
}

export async function POST(req: Request) {
  if (!authorized(req)) return denied();
  let body: Record<string, unknown>;
  try {
    body = await req.json();
  } catch {
    return Response.json({ error: "send JSON: {reference, payer_name or player, amount_cents, received_at?, host?, actor?, dry_run?}" }, { status: 400 });
  }
  const outcome = recordTransfer(db, body, { requireReference: process.env.TRANSFERS_REQUIRE_REFERENCE === "1" });
  if (outcome.ticked.length) {
    const actor = String(body.actor ?? "").trim().slice(0, 60) || "API";
    postTicks(outcome.ticked, actor);
  }
  if (outcome.status < 300 && !outcome.body.dry_run && !outcome.body.duplicate) await invalidate(CacheKeys.costs);
  return Response.json(outcome.body, { status: outcome.status });
}
