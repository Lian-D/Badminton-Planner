// One-off at rollout: teach the planner payer names already known elsewhere (Sordin's address book),
// so transfers from people who paid before match straight away instead of waiting as unmatched.
//   node scripts/seed-payer-names.ts <database> <pairs.json>
// pairs.json: [{"payer_name": "Qing Yun Yao", "player": "Annie"}, ...]. Exact player names only;
// existing payer names are left alone. Prints what it added, nothing else.
import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import { migrate } from "../lib/schema.ts";
import { normalizeName } from "../lib/transfers.ts";

const [file, pairsFile] = process.argv.slice(2);
if (!file || !pairsFile) {
  console.error("usage: node scripts/seed-payer-names.ts <database> <pairs.json>");
  process.exit(2);
}
const db = new DatabaseSync(file, { timeout: 5000 });
migrate(db);
const pairs = JSON.parse(fs.readFileSync(pairsFile, "utf8")) as { payer_name: string; player: string }[];
const add = db.prepare("INSERT OR IGNORE INTO payer_names (payer_name, player_id, actor) VALUES (?, ?, 'seed')");
let added = 0;
for (const { payer_name, player } of pairs) {
  const p = db.prepare("SELECT id FROM players WHERE name = ? COLLATE NOCASE").get(String(player)) as { id: number } | undefined;
  const key = normalizeName(payer_name);
  if (!p || !key) {
    console.log(`skipped: ${payer_name} -> ${player} (no such player)`);
    continue;
  }
  if (add.run(key, p.id).changes) {
    added++;
    console.log(`added: ${key} -> ${player}`);
  }
}
console.log(`${added} payer name(s) added`);
