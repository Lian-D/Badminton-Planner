// Records one transfer from a worker thread, after the test opens the gate, so two of these race.
import { parentPort, workerData } from "node:worker_threads";
import { DatabaseSync } from "node:sqlite";
import { recordTransfer } from "../lib/transfers.ts";

const { file, body, gate } = workerData as { file: string; body: Record<string, unknown>; gate: SharedArrayBuffer };
const db = new DatabaseSync(file, { timeout: 5000 });
Atomics.wait(new Int32Array(gate), 0, 0);
const out = recordTransfer(db, body);
db.close();
parentPort!.postMessage({ status: out.status, duplicate: out.body.duplicate === true, ticked: out.ticked.length });
