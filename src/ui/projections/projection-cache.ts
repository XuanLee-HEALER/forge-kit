import { ledgerRevision } from "../../ledger/ui-queries/revision";
import { withSpecReadScope } from "../../ledger/spec/spec-read-scope";
import type { ReadLedger } from "./ledger-reader";
import { PatchCache } from "../changes/patch-cache";
import { ProjectionInputs, verifyWitness } from "./projection-witness";
import { redactUiValue } from "../../instance-registry/response-redaction";

type Projection = {
  ledger: string;
  inputs: NonNullable<ReturnType<ProjectionInputs["complete"]>>;
  value: unknown;
};

/** Scope entries to one serving process, with a fixed entry and serialized byte limit. */
export class ProjectionCache {
  private entries = new PatchCache<Projection>();
  private epoch = 0;
  private stopped = false;

  /** Prevent a previous registry or root generation from returning or publishing an entry. */
  invalidate(): void {
    this.entries = new PatchCache<Projection>();
    this.epoch++;
  }

  close(): void {
    this.stopped = true;
    this.invalidate();
  }

  /** Look up or compute inside SQLite. Commit to the cache only when the caller finishes its checks. */
  read(
    ledger: ReadLedger,
    database: string,
    key: string,
    id: string | undefined,
    project: () => unknown,
    allowHit = true,
    excluded?: ReadonlySet<string>,
  ) {
    const epoch = this.epoch;
    const revision = ledgerRevision(ledger, database, id);
    const cached = allowHit ? this.entries.get(key) : undefined;
    if (cached?.ledger === revision && verifyWitness(cached.inputs)) {
      return {
        value: cached.value,
        hit: true,
        check: () => ({ stable: verifyWitness(cached.inputs), repair: undefined }),
        publish: () => {},
      };
    }

    const observed = new ProjectionInputs(excluded);
    const value = observed.collect(() => withSpecReadScope(() => redactUiValue(project())));
    const inputs = observed.complete();
    return {
      value,
      hit: false,
      check: () => observed.unstable(),
      publish: () => {
        if (!this.stopped && this.epoch === epoch && inputs)
          this.entries.set(key, { ledger: revision, inputs, value });
      },
    };
  }
}
