// Runs the schema migration on a COPY of a database and checks nothing changed in the money.
//   sqlite copy first:  sqlite3 /data/badminton.db "VACUUM INTO '/tmp/copy.db'"  (or the backup API)
//   then:               node scripts/check-migration.ts /tmp/copy.db
// Refuses to touch a file named badminton.db, so it can't be pointed at the live database by mistake.
import { DatabaseSync } from "node:sqlite";
import path from "node:path";
import { migrate } from "../lib/schema.ts";
import { computeBalances, type Payment, type Player, type Session } from "../lib/split.ts";
import { allCredits, unpaidShares } from "../lib/transfers.ts";

const file = process.argv[2];
if (!file || path.basename(file) === "badminton.db") {
  console.error("usage: node scripts/check-migration.ts <copy of the database> (not badminton.db itself)");
  process.exit(2);
}
const db = new DatabaseSync(file);

function snapshot(withCredits: boolean) {
  const players = db.prepare("SELECT id, name FROM players").all().map((r) => ({ ...r })) as Player[];
  const rows = db.prepare("SELECT id, date, venue, courts, hours, cost_cents AS costCents, paid_by AS paidBy, notes FROM sessions").all() as Omit<Session, "playerIds" | "paidIds">[];
  const links = db.prepare("SELECT session_id AS s, player_id AS p, paid FROM session_players").all() as { s: number; p: number; paid: number }[];
  const sessions = rows.map((s) => ({ ...s, playerIds: links.filter((l) => l.s === s.id).map((l) => l.p), paidIds: links.filter((l) => l.s === s.id && l.paid).map((l) => l.p) }));
  const payments = db.prepare("SELECT id, from_id AS fromId, to_id AS toId, amount_cents AS amountCents, date, note FROM payments").all() as Payment[];
  const balances = computeBalances(players, sessions, payments, withCredits ? allCredits(db) : []);
  return {
    counts: Object.fromEntries(["players", "sessions", "session_players", "payments"].map((t) => [t, (db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get() as { n: number }).n])),
    ticked: links.filter((l) => l.paid).length,
    balances: Object.fromEntries(balances.map((b) => [b.player.id, b.netCents])),
    unpaid: unpaidShares(db).length,
  };
}

const tables = () => (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as { name: string }[]).map((t) => t.name);
const before = snapshot(false);
console.log(`tables before: ${tables().join(", ")}`);
migrate(db);
migrate(db); // a second run must be a no-op
const after = snapshot(true);
const integrity = (db.prepare("PRAGMA integrity_check").get() as { integrity_check: string }).integrity_check;
const fk = db.prepare("PRAGMA foreign_key_check").all();
const sum = Object.values(after.balances).reduce((n, v) => n + v, 0);

const checks = {
  "new tables created": ["transfers", "transfer_shares", "payer_names"].every((t) => tables().includes(t)),
  "row counts unchanged": JSON.stringify(before.counts) === JSON.stringify(after.counts),
  "ticked shares unchanged": before.ticked === after.ticked,
  "unpaid shares unchanged": before.unpaid === after.unpaid,
  "every balance unchanged": JSON.stringify(before.balances) === JSON.stringify(after.balances),
  "balances add up to zero": sum === 0,
  "integrity_check ok": integrity === "ok",
  "no foreign key errors": fk.length === 0,
};
console.log(JSON.stringify({ counts: after.counts, ticked: after.ticked, unpaid: after.unpaid, balance_sum_cents: sum }, null, 2));
for (const [name, ok] of Object.entries(checks)) console.log(`${ok ? "PASS" : "FAIL"}  ${name}`);
process.exit(Object.values(checks).every(Boolean) ? 0 : 1);
