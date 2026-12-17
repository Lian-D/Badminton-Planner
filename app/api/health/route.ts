import { connection } from "next/server";
import { db } from "@/lib/db";

/** GET /api/health: no token, no data. 200 when the database answers, 503 when it doesn't. */
export async function GET() {
  await connection(); // answer at request time, never prerendered at build
  try {
    db.prepare("SELECT 1").get();
    return Response.json({ ok: true }, { headers: { "Cache-Control": "no-store" } });
  } catch {
    return Response.json({ ok: false, error: "database not readable" }, { status: 503, headers: { "Cache-Control": "no-store" } });
  }
}
