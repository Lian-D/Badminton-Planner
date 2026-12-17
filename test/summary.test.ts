import { test } from "node:test";
import assert from "node:assert/strict";
import { summary } from "../lib/summary.ts";
import { recordTransfer } from "../lib/transfers.ts";
import { bearerMatches } from "../lib/api-auth.ts";
import { addPlayers, addSession, tempDb } from "./helpers.ts";

const TODAY = "2026-12-17";

test("summary: what's owed to the host, the oldest unpaid share, the next court and this month", () => {
  const { db } = tempDb();
  const p = addPlayers(db, "Lian", "Annie", "Arion", "Walter");
  addSession(db, "2026-11-28", 3000, p.Lian, [p.Annie, p.Arion]); // $10 each
  addSession(db, "2026-12-06", 2400, p.Lian, [p.Annie]); // $12 each
  addSession(db, "2026-12-10", 2000, p.Walter, [p.Annie]); // someone else's court: not owed to Lian
  addSession(db, "2026-12-20", 4000, p.Lian, [p.Annie, p.Arion, p.Walter]); // $10 each
  const s = summary(db, { today: TODAY, now: new Date("2026-12-17T18:00:00Z") });
  assert.equal(s.asOf, "2026-12-17T18:00:00.000Z");
  assert.equal(s.metrics.unpaidShares, 6);
  assert.equal(s.metrics.owedCents, 1000 + 1000 + 1200 + 1000 * 3);
  assert.equal(s.metrics.oldestUnpaidDate, "2026-11-28");
  assert.equal(s.metrics.nextCourtDate, "2026-12-20");
  assert.equal(s.metrics.sessionsThisMonth, 3);
  assert.equal(s.metrics.costThisMonthCents, 2400 + 2000 + 4000);
  assert.equal(s.headline, "6 unpaid shares, $62 owed, next court 2026-12-20");
});

test("summary: a payment lowers what's owed, and an unmatched transfer shows", () => {
  const { db } = tempDb();
  const p = addPlayers(db, "Lian", "Annie");
  addSession(db, "2026-12-06", 2400, p.Lian, [p.Annie]);
  recordTransfer(db, { reference: "CAtest01", player: "Annie", amount_cents: 1200 }, {});
  recordTransfer(db, { reference: "CAtest02", payer_name: "Somebody Unknown", amount_cents: 500 }, {});
  const s = summary(db, { today: TODAY });
  assert.equal(s.metrics.unpaidShares, 0);
  assert.equal(s.metrics.owedCents, 0);
  assert.equal(s.metrics.unmatchedTransfers, 1);
  assert.equal(s.headline, "nothing owed, 1 unmatched transfer");
});

test("summary token: its own route only, never the payments token, never short", () => {
  const req = (t: string) => new Request("http://x/api/summary", { headers: { authorization: `Bearer ${t}` } });
  const env = { ...process.env };
  try {
    process.env.API_TOKEN = "a".repeat(32);
    process.env.SUMMARY_TOKEN = "s".repeat(32);
    assert.equal(bearerMatches(req("s".repeat(32)), "SUMMARY_TOKEN"), true);
    assert.equal(bearerMatches(req("s".repeat(32)), "API_TOKEN"), false, "the summary token can't use /api/shares");
    assert.equal(bearerMatches(req("a".repeat(32)), "SUMMARY_TOKEN"), false, "the payments token can't read the summary");
    process.env.SUMMARY_TOKEN = process.env.API_TOKEN;
    assert.equal(bearerMatches(req("a".repeat(32)), "SUMMARY_TOKEN"), false, "the same value for both turns the summary off");
    process.env.SUMMARY_TOKEN = "short";
    assert.equal(bearerMatches(req("short"), "SUMMARY_TOKEN"), false);
  } finally {
    process.env = env;
  }
});
