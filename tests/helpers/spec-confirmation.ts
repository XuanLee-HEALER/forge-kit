import { confirmSpecFromPrompt } from "../../src/ledger/spec/spec";
import { Ledger } from "../../src/ledger/ledger";

export function confirmFixtureSpec(root: string, taskId: string, sessionId = "fixture") {
  const ledger = new Ledger(root);
  try {
    return confirmSpecFromPrompt(ledger, taskId, sessionId);
  } finally {
    ledger.closeDb();
  }
}
