"use client";

import { useActionState } from "react";
import { assignTransfer } from "@/app/actions";
import { formatMoney, type Player } from "@/lib/split";
import type { Unmatched } from "@/lib/transfers";
import { Card, ErrorText } from "./ui";

/** Transfers whose sender didn't match a player. Assigning one remembers the sender's name. */
export function UnmatchedTransfers({ transfers, players }: { transfers: Unmatched[]; players: Player[] }) {
  const [state, action, saving] = useActionState(assignTransfer, undefined);
  if (transfers.length === 0) return null;
  return (
    <Card title="Unmatched transfers" subtitle="Pick who sent each one. Their name is remembered for next time.">
      <ErrorText>{state?.error}</ErrorText>
      <ul className="space-y-3">
        {transfers.map((t) => (
          <li key={t.id}>
            <form action={action} className="flex flex-wrap items-center gap-2">
              <input type="hidden" name="transferId" value={t.id} />
              <div className="min-w-0 flex-1 text-sm">
                <div className="font-medium">{t.payer_name ?? "Unknown sender"} · {formatMoney(t.amount_cents)}</div>
                <div className="text-white/50">
                  to {t.host}
                  {t.received_at ? ` · ${t.received_at.slice(0, 10)}` : ""}
                </div>
              </div>
              <select name="playerId" className="glass-input" required defaultValue="">
                <option value="" disabled>Who sent it?</option>
                {players.map((p) => (
                  <option key={p.id} value={p.id}>{p.name}</option>
                ))}
              </select>
              <button className="glass-button" disabled={saving}>Assign</button>
            </form>
          </li>
        ))}
      </ul>
    </Card>
  );
}
