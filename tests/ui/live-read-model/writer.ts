import { Ledger } from "../../../src/ledger/store";

const [root, task_id] = process.argv.slice(2);
const ledger = new Ledger(root);
try {
  ledger.openTask({ task_id, title: "Independent writer fixture", endpoint: "local", depth: "targeted" });
  console.log(Number(process.hrtime.bigint()) / 1e6);
} finally {
  ledger.closeDb();
}
