import { hasEventHash } from "../../ledger/domain-queries/task-history";
import { ledgerStats } from "../../ledger/domain-queries/stats";
import type { Ledger } from "../../ledger/store";

export { ledgerStats } from "../../ledger/domain-queries/stats";

export function statsCli(ledger: Ledger, values: { days?: string; json?: boolean }) {
  const stats = ledgerStats(ledger, values.days === undefined ? undefined : Number(values.days));
  if (values.json) console.log(JSON.stringify(stats));
  else {
    console.log("Metric\tGroup\tValue");
    function print(group: string, obj: Record<string, unknown>) {
      for (const [key, value] of Object.entries(obj)) {
        if (value && typeof value === "object") print(group + " / " + key, value as Record<string, unknown>);
        else console.log([group, key, value ?? "—"].join("\t"));
      }
    }
    for (const [group, values] of Object.entries(stats)) print(group, values);
  }
}

export function tipCli(ledger: Ledger, id: string | undefined) {
  const task = id !== undefined && ledger.getTask(id);
  if (!task) throw new Error("Expected an existing task ID");
  console.log("Ledger-Tip: " + task.task_id + "@" + task.tip_hash);
}

export function verifyTipCli(
  ledger: Ledger,
  witness: string | undefined,
  values: { task?: string; tip?: string },
) {
  const pair =
    witness !== undefined && !values.task && !values.tip
      ? witness.split("@")
      : witness === undefined
        ? [values.task, values.tip]
        : [];
  const [id, hash] = pair;
  if (pair.length !== 2 || !id || !hash || !/^[0-9a-f]{64}$/.test(hash))
    throw new Error("Expected <task_id>@<tip_hash>");
  const match = ledger.db
    .transaction(() => {
      if (!ledger.verify(id).ok) return "mismatch";
      if (ledger.getTask(id)?.tip_hash === hash) return "head";
      return hasEventHash(ledger.db, id, hash) ? "prefix" : "mismatch";
    })
    .deferred();
  console.log(JSON.stringify({ task_id: id, match }));
  if (match === "mismatch") process.exitCode = 1;
}
