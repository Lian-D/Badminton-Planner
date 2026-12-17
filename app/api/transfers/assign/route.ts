import { db } from "@/lib/db";
import { CacheKeys, invalidate } from "@/lib/cache";
import { postTicks } from "@/lib/transfer-posts";
import { assignByReference } from "@/lib/transfers";
import { bearerMatches, unauthorized } from "@/lib/api-auth";

/**
 * POST /api/transfers/assign {reference, player, actor?, dry_run?}
 * Says who sent an unmatched transfer, the same as the admin page picker: the payer name is
 * remembered for next time and the money ticks that player's oldest unpaid shares. Safe to repeat
 * (duplicate: true); a transfer already given to someone else gets 409.
 * Auth: `Authorization: Bearer <API_TOKEN>`, like /api/shares.
 */
export async function POST(req: Request) {
  if (!bearerMatches(req, "API_TOKEN")) return unauthorized();
  let body: Record<string, unknown>;
  try {
    body = await req.json();
  } catch {
    return Response.json({ error: "send JSON: {reference, player, actor?, dry_run?}" }, { status: 400 });
  }
  const outcome = assignByReference(db, body);
  if (outcome.ticked.length) postTicks(outcome.ticked, String(body.actor ?? "").trim().slice(0, 60) || "API");
  if (outcome.status < 300 && !outcome.body.dry_run && !outcome.body.duplicate) await invalidate(CacheKeys.costs);
  return Response.json(outcome.body, { status: outcome.status });
}
