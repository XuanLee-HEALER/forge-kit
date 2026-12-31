import { Ledger } from "../../../src/ledger/store";

import { hostTime } from "./timing";

const [root, task_id] = process.argv.slice(2);
const ledger = new Ledger(root);
try {
  ledger.openTask({ task_id, title: "Independent writer fixture", endpoint: "local", depth: "targeted" });
  console.log(hostTime());
} finally {
  ledger.closeDb();
}
