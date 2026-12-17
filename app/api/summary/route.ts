import { db } from "@/lib/db";
import { localToday } from "@/lib/dates";
import { bearerMatches, unauthorized } from "@/lib/api-auth";
import { summary } from "@/lib/summary";

/**
 * GET /api/summary: read-only numbers for lduan-platform (what's owed, the next court, this month).
 * Auth: `Authorization: Bearer <SUMMARY_TOKEN>`, a separate token that can't record payments;
 * API_TOKEN isn't accepted here, and SUMMARY_TOKEN isn't accepted by /api/shares.
 */
export const dynamic = "force-dynamic";

export function GET(req: Request) {
  if (!bearerMatches(req, "SUMMARY_TOKEN")) return unauthorized();
  return Response.json(summary(db, { host: process.env.SUMMARY_HOST || "Lian", today: localToday() }), {
    headers: { "Cache-Control": "no-store" },
  });
}
