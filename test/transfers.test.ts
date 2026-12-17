import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { Worker } from "node:worker_threads";
import type { DatabaseSync } from "node:sqlite";
import {
  applyCreditForSession, assignByReference, assignTransfer, creditCents, reconcileSession, recordTransfer, uncoverShare, unmatchedTransfers,
} from "../lib/transfers.ts";
import { addPlayers, addSession, isPaid, netOf, tempDb, totalNet } from "./helpers.ts";

// Every test ends by checking that balances still add up to zero across all players.
let current: DatabaseSync | null = null;
afterEach(() => {
  if (current) assert.equal(totalNet(current), 0, "balances must add up to zero");
  current?.close();
  current = null;
});

function setup() {
  const { db, file } = tempDb();
  current = db;
  const ids = addPlayers(db, "Lian", "Annie", "Walter", "Chris Yung", "Chris Wong");
  return { db, file, ids };
}

const pay = (db: DatabaseSync, body: Record<string, unknown>, opts = {}) =>
  recordTransfer(db, { host: "Lian", actor: "test", ...body }, opts);

test("the same request sent twice ticks shares once and posts once", () => {
  const { db, ids } = setup();
  const s = addSession(db, "2026-12-01", 2400, ids.Lian, [ids.Annie]); // Annie owes $12
  const first = pay(db, { reference: "CAref0001", payer_name: "Annie", amount_cents: 1200 });
  const again = pay(db, { reference: "CAref0001", payer_name: "Annie", amount_cents: 1200 });
  assert.equal(first.status, 200);
  assert.equal(first.body.status, "ticked");
  assert.equal(first.ticked.length, 1, "one Discord post");
  assert.equal(again.status, 200);
  assert.equal(again.body.duplicate, true);
  assert.equal(again.ticked.length, 0, "no second Discord post");
  assert.deepEqual({ ...again.body, duplicate: false }, first.body, "the first answer is replayed");
  assert.ok(isPaid(db, s, ids.Annie));
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM transfers").get() as { n: number }).n, 1);
  assert.equal(creditCents(db, ids.Annie, ids.Lian), 0);
});

test("same reference with a different amount or payer gets 409 and changes nothing", () => {
  const { db, ids } = setup();
  addSession(db, "2026-12-01", 2400, ids.Lian, [ids.Annie]);
  pay(db, { reference: "CAref0002", payer_name: "Annie", amount_cents: 1200 });
  assert.equal(pay(db, { reference: "CAref0002", payer_name: "Annie", amount_cents: 1300 }).status, 409);
  assert.equal(pay(db, { reference: "CAref0002", payer_name: "Walter", amount_cents: 1200 }).status, 409);
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM transfers").get() as { n: number }).n, 1);
});

test("two identical requests at the same moment give one transfer", async () => {
  const { db, file, ids } = setup();
  const s = addSession(db, "2026-12-01", 2400, ids.Lian, [ids.Annie]);
  const gate = new SharedArrayBuffer(4);
  const body = { reference: "CAref0003", payer_name: "Annie", amount_cents: 1200, host: "Lian", actor: "race" };
  const run = () =>
    new Promise<{ status: number; duplicate: boolean; ticked: number }>((resolve, reject) => {
      const w = new Worker(new URL("./race-worker.ts", import.meta.url), { workerData: { file, body, gate } });
      w.once("message", resolve);
      w.once("error", reject);
    });
  const racing = Promise.all([run(), run()]);
  setTimeout(() => {
    Atomics.store(new Int32Array(gate), 0, 1);
    Atomics.notify(new Int32Array(gate), 0);
  }, 200);
  const [a, b] = await racing;
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM transfers").get() as { n: number }).n, 1, "one transfer row");
  assert.equal(a.ticked + b.ticked, 1, "one share ticked, one Discord post");
  assert.equal([a, b].filter((r) => r.duplicate).length, 1, "the other call is answered as a repeat");
  assert.ok(isPaid(db, s, ids.Annie));
  assert.equal(creditCents(db, ids.Annie, ids.Lian), 0);
});

test("$20 against two $12 shares ticks one and leaves $8 credit; a later $4 ticks the second", () => {
  const { db, ids } = setup();
  const s1 = addSession(db, "2026-12-01", 2400, ids.Lian, [ids.Annie]);
  const s2 = addSession(db, "2026-12-08", 2400, ids.Lian, [ids.Annie]);
  const r1 = pay(db, { reference: "CAref0004", payer_name: "Annie", amount_cents: 2000 });
  assert.deepEqual(r1.body.ticked, [{ session_id: s1, date: "2026-12-01", venue: "Gym", share_cents: 1200, from_credit: false }]);
  assert.equal(r1.body.credit_cents, 800);
  assert.equal(r1.body.leftover_cents, 800);
  assert.ok(!isPaid(db, s2, ids.Annie));
  assert.equal(netOf(db, ids.Annie), -400, "Annie still owes $4");
  const r2 = pay(db, { reference: "CAref0005", payer_name: "Annie", amount_cents: 400 });
  assert.equal(r2.body.status, "ticked");
  assert.equal((r2.body.ticked as { from_credit: boolean }[])[0].from_credit, true, "the post says paid from credit");
  assert.ok(isPaid(db, s2, ids.Annie));
  assert.equal(creditCents(db, ids.Annie, ids.Lian), 0);
  assert.equal(netOf(db, ids.Annie), 0);
  const rows = db.prepare("SELECT transfer_id, share_cents FROM transfer_shares WHERE session_id = ? ORDER BY transfer_id").all(s2) as { share_cents: number }[];
  assert.deepEqual(rows.map((r) => r.share_cents), [800, 400], "the second share is paid by both transfers");
});

test("$10 against one $12 share ticks nothing and leaves $10 credit", () => {
  const { db, ids } = setup();
  const s = addSession(db, "2026-12-01", 2400, ids.Lian, [ids.Annie]);
  const r = pay(db, { reference: "CAref0006", payer_name: "Annie", amount_cents: 1000 });
  assert.equal(r.body.status, "nothing_owed");
  assert.equal(r.body.credit_cents, 1000);
  assert.ok(!isPaid(db, s, ids.Annie));
  assert.equal(netOf(db, ids.Annie), -200, "Annie owes the last $2");
});

test("credit pays a newly logged session", () => {
  const { db, ids } = setup();
  pay(db, { reference: "CAref0007", payer_name: "Annie", amount_cents: 1500 });
  const s = addSession(db, "2026-12-15", 2400, ids.Lian, [ids.Annie]);
  const ticked = applyCreditForSession(db, s);
  assert.equal(ticked.length, 1);
  assert.equal(ticked[0].from_credit, true);
  assert.ok(isPaid(db, s, ids.Annie));
  assert.equal(creditCents(db, ids.Annie, ids.Lian), 300);
});

test("unticking a share paid by a transfer turns it back into credit without ticking it again", () => {
  const { db, ids } = setup();
  const s = addSession(db, "2026-12-01", 2400, ids.Lian, [ids.Annie]);
  pay(db, { reference: "CAref0008", payer_name: "Annie", amount_cents: 1200 });
  uncoverShare(db, s, ids.Annie);
  db.prepare("UPDATE session_players SET paid = 0 WHERE session_id = ? AND player_id = ?").run(s, ids.Annie);
  assert.ok(!isPaid(db, s, ids.Annie), "the box stays unticked");
  assert.equal(creditCents(db, ids.Annie, ids.Lian), 1200);
  assert.equal(netOf(db, ids.Annie), 0, "the money still counts for Annie");
});

test("editing a session's cost down frees the difference as credit", () => {
  const { db, ids } = setup();
  const s = addSession(db, "2026-12-01", 2400, ids.Lian, [ids.Annie]);
  pay(db, { reference: "CAref0009", payer_name: "Annie", amount_cents: 1200 });
  db.prepare("UPDATE sessions SET cost_cents = 2000 WHERE id = ?").run(s); // share 12 -> 10
  reconcileSession(db, s);
  assert.ok(isPaid(db, s, ids.Annie));
  assert.equal(creditCents(db, ids.Annie, ids.Lian), 200);
});

test("editing a session's cost up unticks the share and keeps the money as credit", () => {
  const { db, ids } = setup();
  const s = addSession(db, "2026-12-01", 2400, ids.Lian, [ids.Annie]);
  pay(db, { reference: "CAref0010", payer_name: "Annie", amount_cents: 1200 });
  db.prepare("UPDATE sessions SET cost_cents = 3000 WHERE id = ?").run(s); // share 12 -> 15
  reconcileSession(db, s);
  assert.ok(!isPaid(db, s, ids.Annie));
  assert.equal(creditCents(db, ids.Annie, ids.Lian), 1200);
  assert.equal(netOf(db, ids.Annie), -300);
});

test("adding a player shrinks the covered share and the difference becomes credit", () => {
  const { db, ids } = setup();
  const s = addSession(db, "2026-12-01", 2400, ids.Lian, [ids.Annie]);
  pay(db, { reference: "CAref0011", payer_name: "Annie", amount_cents: 1200 });
  db.prepare("INSERT INTO session_players (session_id, player_id) VALUES (?, ?)").run(s, ids.Walter); // shares 8 each
  reconcileSession(db, s);
  assert.ok(isPaid(db, s, ids.Annie));
  assert.equal(creditCents(db, ids.Annie, ids.Lian), 400);
});

test("removing a player or deleting a session doesn't lose their money", () => {
  const { db, ids } = setup();
  const s1 = addSession(db, "2026-12-01", 3600, ids.Lian, [ids.Annie, ids.Walter]);
  const s2 = addSession(db, "2026-12-08", 3600, ids.Lian, [ids.Annie, ids.Walter]);
  pay(db, { reference: "CAref0012", payer_name: "Annie", amount_cents: 2400 });
  db.prepare("DELETE FROM session_players WHERE session_id = ? AND player_id = ?").run(s1, ids.Annie);
  reconcileSession(db, s1);
  assert.equal(creditCents(db, ids.Annie, ids.Lian), 1200);
  db.prepare("DELETE FROM sessions WHERE id = ?").run(s2);
  assert.equal(creditCents(db, ids.Annie, ids.Lian), 2400);
});

test("changing a session's host gives the money back to the old host's credit", () => {
  const { db, ids } = setup();
  const s = addSession(db, "2026-12-01", 3600, ids.Lian, [ids.Annie, ids.Walter]);
  pay(db, { reference: "CAref0013", payer_name: "Annie", amount_cents: 1200 });
  db.prepare("UPDATE sessions SET paid_by = ? WHERE id = ?").run(ids.Walter, s);
  reconcileSession(db, s);
  assert.ok(!isPaid(db, s, ids.Annie));
  assert.equal(creditCents(db, ids.Annie, ids.Lian), 1200);
});

test("an unknown payer is saved as unmatched; after one assignment their next transfer matches", () => {
  const { db, ids } = setup();
  const s1 = addSession(db, "2026-12-01", 2400, ids.Lian, [ids.Annie]);
  const s2 = addSession(db, "2026-12-08", 2400, ids.Lian, [ids.Annie]);
  const r = pay(db, { reference: "CAref0014", payer_name: "QING+YUN+YAO", amount_cents: 1200 });
  assert.equal(r.status, 202);
  assert.equal(r.body.status, "unmatched");
  assert.equal(unmatchedTransfers(db).length, 1);
  assert.ok(!isPaid(db, s1, ids.Annie));
  const ticked = assignTransfer(db, unmatchedTransfers(db)[0].id, ids.Annie, "admin");
  assert.ok(Array.isArray(ticked) && ticked.length === 1);
  assert.ok(isPaid(db, s1, ids.Annie));
  assert.equal(unmatchedTransfers(db).length, 0);
  const next = pay(db, { reference: "CAref0015", payer_name: "Qing Yun  Yao", amount_cents: 1200 });
  assert.equal(next.status, 200);
  assert.equal(next.body.player, "Annie");
  assert.ok(isPaid(db, s2, ids.Annie));
});

test("two players with the same first name never get each other's payment", () => {
  const { db, ids } = setup();
  const s = addSession(db, "2026-12-01", 3600, ids.Lian, [ids["Chris Yung"], ids["Chris Wong"]]);
  const r = pay(db, { reference: "CAref0016", payer_name: "CHRIS", amount_cents: 1200 });
  assert.equal(r.body.status, "unmatched");
  const exact = pay(db, { reference: "CAref0017", payer_name: "CHRIS+YUNG", amount_cents: 1200 });
  assert.equal(exact.body.player, "Chris Yung");
  assert.ok(isPaid(db, s, ids["Chris Yung"]));
  assert.ok(!isPaid(db, s, ids["Chris Wong"]));
});

test("dry_run writes nothing, including the transfer", () => {
  const { db, ids } = setup();
  const s = addSession(db, "2026-12-01", 2400, ids.Lian, [ids.Annie]);
  const r = pay(db, { reference: "CAref0018", payer_name: "Annie", amount_cents: 1200, dry_run: true });
  assert.equal(r.body.status, "ticked");
  assert.equal(r.ticked.length, 0, "no Discord post");
  assert.ok(!isPaid(db, s, ids.Annie));
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM transfers").get() as { n: number }).n, 0);
});

test("reference can be made required; without one an unknown payer is refused, not saved", () => {
  const { db, ids } = setup();
  addSession(db, "2026-12-01", 2400, ids.Lian, [ids.Annie]);
  assert.equal(pay(db, { payer_name: "Annie", amount_cents: 1200 }, { requireReference: true }).status, 400);
  assert.equal(pay(db, { payer_name: "Nobody", amount_cents: 1200 }).status, 404);
  assert.equal(pay(db, { player: "Annie", amount_cents: 1200 }).status, 200, "older clients naming the player still work");
});

test("assign by reference: dry run changes nothing, then it ticks once, repeats are duplicates, another player gets 409", () => {
  const { db, ids } = setup();
  const s = addSession(db, "2026-12-01", 2400, ids.Lian, [ids.Annie]);
  pay(db, { reference: "CAref0020", payer_name: "QING+YUN+YAO", amount_cents: 1200 });
  const dry = assignByReference(db, { reference: "CAref0020", player: "annie", dry_run: true });
  assert.equal(dry.status, 200);
  assert.equal(dry.body.dry_run, true);
  assert.equal(dry.body.status, "ticked");
  assert.equal(dry.ticked.length, 0, "no Discord post for a dry run");
  assert.ok(!isPaid(db, s, ids.Annie));
  assert.equal(unmatchedTransfers(db).length, 1);
  const first = assignByReference(db, { reference: "CAref0020", player: "Annie", actor: "Sordin" });
  assert.equal(first.status, 200);
  assert.equal(first.body.player, "Annie");
  assert.equal(first.ticked.length, 1);
  assert.ok(isPaid(db, s, ids.Annie));
  const again = assignByReference(db, { reference: "CAref0020", player: "Annie" });
  assert.equal(again.body.duplicate, true);
  assert.equal(again.ticked.length, 0);
  assert.equal(assignByReference(db, { reference: "CAref0020", player: "Walter" }).status, 409);
  assert.equal(assignByReference(db, { reference: "CAref9999", player: "Annie" }).status, 404);
  const nobody = assignByReference(db, { reference: "CAref0020", player: "Nobody" });
  assert.equal(nobody.status, 404);
  assert.ok(Array.isArray(nobody.body.players));
  assert.equal(assignByReference(db, { reference: "x", player: "Annie" }).status, 400);
});
