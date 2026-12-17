import { allCredits, unmatchedTransfers, unpaidShares, type Db } from "./transfers.ts";

/** The shape every app's summary uses (lduan-platform phase 4). */
export type Summary = { asOf: string; headline: string; metrics: Record<string, number | string | null> };

const dollars = (cents: number) => `$${(cents / 100).toFixed(cents % 100 ? 2 : 0)}`;

/**
 * Numbers for one host (default Lian): what's owed, the next court, this month's courts.
 * Read only. `today` is YYYY-MM-DD in the server's timezone.
 */
export function summary(db: Db, opts: { host?: string; today: string; now?: Date }): Summary {
  const hostName = opts.host ?? "Lian";
  const host = db.prepare("SELECT id, name FROM players WHERE name = ? COLLATE NOCASE").get(hostName) as { id: number; name: string } | undefined;
  const asOf = (opts.now ?? new Date()).toISOString();
  const unmatched = unmatchedTransfers(db).length;
  const next = db
    .prepare("SELECT date, venue FROM sessions WHERE date >= ? ORDER BY date, id LIMIT 1")
    .get(opts.today) as { date: string; venue: string } | undefined;
  const month = opts.today.slice(0, 7);
  const m = db
    .prepare("SELECT COUNT(*) AS n, COALESCE(SUM(cost_cents), 0) AS cost FROM sessions WHERE substr(date, 1, 7) = ?")
    .get(month) as { n: number; cost: number };

  let owed = 0;
  let unpaid = 0;
  let oldest: { date: string; player: string; share_cents: number } | undefined;
  let credit = 0;
  if (host) {
    const shares = unpaidShares(db, { hostId: host.id });
    unpaid = shares.length;
    owed = shares.reduce((s, x) => s + x.share_cents, 0);
    oldest = shares[0];
    credit = allCredits(db).filter((c) => c.toId === host.id && c.amountCents > 0).reduce((s, c) => s + c.amountCents, 0);
  }

  const bits: string[] = [];
  if (unpaid) bits.push(`${unpaid} unpaid share${unpaid === 1 ? "" : "s"}, ${dollars(owed)} owed`);
  else if (host) bits.push("nothing owed");
  if (unmatched) bits.push(`${unmatched} unmatched transfer${unmatched === 1 ? "" : "s"}`);
  if (next) bits.push(`next court ${next.date}`);
  return {
    asOf,
    headline: bits.join(", ") || "no data",
    metrics: {
      host: host?.name ?? null,
      unpaidShares: unpaid,
      owedCents: owed,
      creditHeldCents: credit,
      oldestUnpaidDate: oldest?.date ?? null,
      oldestUnpaidPlayer: oldest?.player ?? null,
      oldestUnpaidCents: oldest?.share_cents ?? null,
      unmatchedTransfers: unmatched,
      nextCourtDate: next?.date ?? null,
      nextCourtVenue: next?.venue ?? null,
      sessionsThisMonth: m.n,
      costThisMonthCents: m.cost,
    },
  };
}
