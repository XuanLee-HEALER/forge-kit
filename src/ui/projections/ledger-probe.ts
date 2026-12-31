import type { Database } from "bun:sqlite";
import { ledgerDataVersion, ledgerHasTask } from "../../ledger/ui-queries/revision";
import { openReadonlySqliteWithMode } from "../../shared/sqlite-readonly";
import { checkLedger, checkSchema, ledgerError, readLedger, withReadLedger } from "./ledger-reader";

/** Hold only locking readonly connections; compare revisions within each probe generation. */
export class LedgerProbe {
  private connection?: Database;
  private checked?: ReturnType<typeof checkLedger>;
  private mode?: "locking" | "immutable";
  private watermark?: string;
  private generation = 0;

  sample(
    root: string,
    taskId?: string,
  ): { identity: string; generation: number; watermark: string; taskExists?: boolean } {
    try {
      let current = checkLedger(root);
      if (
        this.checked?.layout !== current.layout ||
        (this.mode === "immutable" && this.checked?.quiet !== current.quiet)
      ) {
        this.close();
        current = checkLedger(root);
      }
      if (!this.checked) {
        const { db, mode } = openReadonlySqliteWithMode(current.path);
        try {
          const opened = checkLedger(root);
          if (
            opened.identity !== current.identity ||
            (mode === "immutable" && opened.quiet !== current.quiet)
          )
            throw ledgerError(new Error());
          if (mode === "immutable") {
            checkSchema(readLedger(db, root));
            if (checkLedger(root).quiet !== opened.quiet) throw ledgerError(new Error());
          }
          this.checked = opened;
          this.mode = mode;
          if (mode === "locking") this.connection = db;
        } finally {
          if (this.connection !== db) db.close();
        }
      }
      const watermark = this.connection ? String(ledgerDataVersion(this.connection)) : this.checked.quiet;
      let taskExists: boolean | undefined;
      if (this.connection) {
        // A cached schema check applies only to the data revision on this connection.
        const changed = this.watermark !== watermark;
        if (changed) checkSchema(readLedger(this.connection, root));
        if (taskId !== undefined) taskExists = ledgerHasTask(this.connection, taskId);
        if (changed || taskId !== undefined) {
          if (String(ledgerDataVersion(this.connection)) !== watermark) throw ledgerError(new Error());
        }
        this.watermark = watermark;
      } else if (taskId !== undefined) {
        taskExists = withReadLedger(root, (ledger) => ledgerHasTask(ledger.db, taskId));
        if (checkLedger(root).quiet !== this.checked.quiet) throw ledgerError(new Error());
      }
      return { identity: this.checked.identity, generation: this.generation, watermark, taskExists };
    } catch (error) {
      this.close();
      throw ledgerError(error);
    }
  }

  close(): void {
    this.connection?.close();
    this.connection = undefined;
    this.checked = undefined;
    this.mode = undefined;
    this.watermark = undefined;
    this.generation++;
  }
}
