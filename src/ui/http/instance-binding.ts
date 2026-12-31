import { type BigIntStats, lstatSync, realpathSync } from "node:fs";
import { ledgerDbPath } from "../../ledger/base/types";
import { sha256Hex } from "../../shared/hash";
import { notFound, UiError } from "./http-error";
import { instanceSnapshot } from "../instances";
import { ledgerError, missingPath } from "../projections/ledger-reader";
import type { Instance } from "../../instance-registry/registry";

/** Bind browser responses to the registration and the physical directory behind its canonical root. */
function rootBinding(instance: Instance): { binding: string; database?: string } {
  let stat: BigIntStats | undefined;
  let root: string | undefined;
  let state = "unavailable";
  try {
    stat = lstatSync(instance.root, { bigint: true });
    root = realpathSync.native(instance.root);
    state = stat.isDirectory() && root === instance.root ? "online" : "unverified";
  } catch (error) {
    if (missingPath(error)) state = "missing";
  }
  let database: string | undefined;
  if (state === "online") {
    try {
      const path = ledgerDbPath(instance.root);
      const main = lstatSync(path, { bigint: true });
      if (main.isFile() && realpathSync.native(path) === path) database = `${main.dev}:${main.ino}`;
    } catch {
      // A missing or unavailable database still has an observable registration binding.
    }
  }
  return {
    database,
    binding: sha256Hex(
      JSON.stringify([
        instance.id,
        instance.registered_at,
        instance.root,
        root,
        state,
        stat?.dev.toString(),
        stat?.ino.toString(),
      ]),
    ),
  };
}

export type BoundInstance = { instance: Instance; binding: string; revision: string; database?: string };

export class InstanceBindings {
  private generation = 0;
  private readonly knownRoots = new Map<string, { signature: string; revision: string }>();

  constructor(
    private readonly path: string,
    private readonly preview: Instance | undefined,
    private readonly invalidate: (id?: string) => void,
  ) {}

  private load() {
    try {
      const snapshot = instanceSnapshot(this.path, this.preview);
      const current = new Set(snapshot.instances.map(({ id }) => id));
      for (const id of this.knownRoots.keys()) {
        if (!current.has(id)) {
          this.knownRoots.delete(id);
          this.invalidate(id);
        }
      }
      return snapshot;
    } catch (error) {
      this.knownRoots.clear();
      this.invalidate();
      throw error;
    }
  }

  private bind(instance: Instance): BoundInstance {
    const { binding, database } = rootBinding(instance);
    const signature = JSON.stringify([binding, database, instance.name]);
    const previous = this.knownRoots.get(instance.id);
    if (previous?.signature === signature)
      return { instance, binding, revision: previous.revision, database };
    const revision = String(++this.generation);
    this.knownRoots.set(instance.id, { signature, revision });
    if (previous) this.invalidate(instance.id);
    return { instance, binding, revision, database };
  }

  /** Preserve the registration order, including offline roots. */
  list(): BoundInstance[] {
    const { instances } = this.load();
    return instances.map((instance) => this.bind(instance));
  }

  /** Resolve only the requested registration after the fixed registry is validated. */
  get(id: string): BoundInstance {
    const { instances } = this.load();
    const instance = instances.find((candidate) => candidate.id === id);
    if (!instance) throw notFound("The instance is not registered.", "instance");
    return this.bind(instance);
  }

  /** Refuse to publish across a registration or physical identity change. */
  verify(held: BoundInstance): void {
    const current = this.get(held.instance.id);
    if (current.binding === held.binding && current.database !== held.database)
      throw ledgerError(new Error());
    if (current.binding !== held.binding || current.revision !== held.revision)
      throw new UiError(
        503,
        "instance_offline",
        "The instance root cannot be verified. Check it locally and retry.",
        true,
      );
  }
}
