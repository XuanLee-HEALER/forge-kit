import { type BigIntStats, lstatSync, realpathSync } from "node:fs";
import { ledgerDbPath } from "../../ledger/base/types";
import { sha256Hex } from "../../shared/hash";
import { notFound, UiError } from "./http-error";
import { instanceSnapshot } from "../instances";
import { missingPath } from "../projections/ledger-reader";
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
  private revision: string | undefined;
  private readonly knownRoots = new Map<string, string>();

  constructor(
    private readonly path: string,
    private readonly preview: Instance | undefined,
    private readonly invalidate: () => void,
  ) {}

  private reset(revision?: string): void {
    this.revision = revision;
    this.knownRoots.clear();
    this.invalidate();
  }

  private load() {
    try {
      const snapshot = instanceSnapshot(this.path, this.preview);
      if (this.revision !== snapshot.revision) this.reset(snapshot.revision);
      return snapshot;
    } catch (error) {
      this.reset();
      throw error;
    }
  }

  private bind(instance: Instance, revision: string): BoundInstance {
    const { binding, database } = rootBinding(instance);
    const signature = JSON.stringify([binding, database]);
    const previous = this.knownRoots.get(instance.id);
    if (previous && previous !== signature) this.invalidate();
    this.knownRoots.set(instance.id, signature);
    return { instance, binding, revision, database };
  }

  /** Preserve the registration order, including offline roots. */
  list(): BoundInstance[] {
    const { instances, revision } = this.load();
    return instances.map((instance) => this.bind(instance, revision));
  }

  /** Resolve only the requested registration after the fixed registry is validated. */
  get(id: string): BoundInstance {
    const { instances, revision } = this.load();
    const instance = instances.find((candidate) => candidate.id === id);
    if (!instance) throw notFound("The instance is not registered.", "instance");
    return this.bind(instance, revision);
  }

  /** Refuse to publish across a registration change or a physical root replacement. */
  verify(held: BoundInstance): void {
    const current = this.get(held.instance.id);
    if (
      current.binding !== held.binding ||
      current.revision !== held.revision ||
      current.database !== held.database
    )
      throw new UiError(
        503,
        "instance_offline",
        "The instance root cannot be verified. Check it locally and retry.",
        true,
      );
  }
}
