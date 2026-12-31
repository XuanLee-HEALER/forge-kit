import { ledgerDataVersion } from "../../ledger/ui-queries/revision";
import { withSpecReadScope } from "../../ledger/spec/spec-read-scope";
import type { ReadLedger } from "./ledger-reader";
import { PatchCache } from "../changes/patch-cache";
import { ProjectionInputs } from "./projection-witness";
import { redactUiValue } from "../../instance-registry/response-redaction";

type Projection = { revision: string; value: unknown };

/** Bounded projection storage; revisions are scoped to their originating SQLite connection. */
export class ProjectionCache {
  private entries = new PatchCache<Projection>();
  private connection?: ReadLedger["db"];
  private epoch = 0;
  private stopped = false;

  invalidate(): void {
    this.entries = new PatchCache<Projection>();
    this.epoch++;
  }

  close(): void {
    this.connection = undefined;
    this.stopped = true;
    this.invalidate();
  }

  read(
    ledger: ReadLedger,
    database: string,
    key: string,
    _id: string | undefined,
    project: () => unknown,
    allowHit = true,
    excluded?: ReadonlySet<string>,
  ) {
    if (this.connection !== ledger.db) {
      this.invalidate();
      this.connection = ledger.db;
    }
    const epoch = this.epoch;
    const revision = database + ":" + ledgerDataVersion(ledger.db);
    const cached = allowHit ? this.entries.get(key) : undefined;
    if (cached?.revision === revision) {
      return {
        value: cached.value,
        hit: true,
        check: () => ({ stable: true, repair: undefined }),
        publish: () => {},
      };
    }
    const observed = new ProjectionInputs(excluded);
    const value = observed.collect(() => withSpecReadScope(() => redactUiValue(project())));
    return {
      value,
      hit: false,
      check: () => observed.unstable(),
      publish: () => {
        if (!this.stopped && this.epoch === epoch && observed.complete())
          this.entries.set(key, { revision, value });
      },
    };
  }
}
