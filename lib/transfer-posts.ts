import "server-only";
import { notify } from "./discord";
import { formatMoney } from "./split";
import type { Ticked } from "./transfers";

/** One Discord post per share ticked from a transfer or credit; notify() sends after the response. */
export function postTicks(ticked: Ticked[], actor: string) {
  for (const s of ticked) {
    notify("payments", () => ({
      title: `✅ ${s.player} paid ${formatMoney(s.share_cents)}`,
      description: `Their share for ${s.venue} on ${s.date}, paid to **${s.host}**${s.from_credit ? " (paid from credit)" : ""}`,
      actor,
      path: "/",
    }));
  }
}
