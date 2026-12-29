import { statSync } from "node:fs";
import { Ledger } from "../ledger/store";
import { ledgerDbPath } from "../ledger/base/types";
import { type HistoryRecord, readChangesHistory } from "../ledger/history-queries/changes-history";

type Coverage = "available" | "partial" | "unavailable";

export function readChangesLedger(root: string, repo: string, limit: number) {
  const warnings = ["Ledger history records local evidence and does not establish the deployed version."];
  let records: HistoryRecord[] = [];
  const unavailable = (warning: string) => {
    warnings.push(warning);
    const coverage: Coverage = "unavailable";
    return { ledger: { coverage, records }, warnings };
  };

  const dbPath = ledgerDbPath(root);
  try {
    const file = statSync(dbPath, { throwIfNoEntry: false });
    if (!file) return unavailable("Local ledger database is missing.");
    if (!file.isFile()) return unavailable("Local ledger database is unavailable for read-only history.");
  } catch {
    return unavailable("Local ledger database is unavailable for read-only history.");
  }

  let ledger: Ledger | undefined;
  try {
    ledger = new Ledger(root, { dbPath, readonly: true });
    const { db } = ledger;
    const history = readChangesHistory(db, root, repo, limit);
    if (!history) return unavailable("Local ledger schema is unavailable for read-only history.");
    const { partial } = history;
    records = history.records;
    if (partial) warnings.push("Some local ledger history could not be read or attributed.");
    if (!records.length) warnings.push("No matching local ledger history was found for this repository.");
    const coverage: Coverage = partial ? "partial" : "available";
    return { ledger: { coverage, records }, warnings };
  } catch {
    return unavailable("Local ledger database is unavailable for read-only history.");
  } finally {
    ledger?.closeDb();
  }
}
