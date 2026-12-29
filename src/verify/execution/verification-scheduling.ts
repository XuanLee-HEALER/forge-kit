import { sha256Hex } from "../../shared/hash";
import { randomUUID } from "node:crypto";
import { closeSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { runGit } from "../../git/git";
import type { executionSnapshot } from "../../ledger/delivery-checks/execution";
import type { Ledger } from "../../ledger/store";
import { withImmediateTx } from "../../ledger/base/transactions";
import { atomicWriteFile } from "../../shared/fs-safe";
import {
  resumeVerificationOwner,
  resumeVerificationSupervisor,
  verificationProcessIdentity,
  verifyPausedVerificationOwner,
} from "../../verification-runtime/execution/verification-process-identity";

import type { VerificationSupervisorLease } from "../../verification-runtime/execution/verification-lease";

type ProcessOwner = { pid: number; process_identity?: string };
type Owner = ProcessOwner & {
  token: string;
  sha: string;
  started_at: string;
  mode: "all";
  metadata_timeout_ms?: number;
  superseded?: true;
  completed?: true;
};
type SupervisorOwner = { supervisor_pid: number; process_identity: string };
type Lease = { owner?: Owner; contender?: string };
type Slot = { lease: string; token: string };

export class VerificationSchedulingError extends Error {}

function read<T>(path: string): T | undefined {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

function readLease(path: string): Lease {
  const value = read<Partial<Owner> & { contender?: string }>(path);
  if (!value) return {};
  const { contender, ...owner } = value;
  return { ...(owner.token && { owner: owner as Owner }), contender };
}

/**
 * Publish a newline-terminated scheduling record by atomic replacement. Write and rename
 * errors propagate to the surrounding lease or slot operation.
 */
function write(path: string, value: object) {
  atomicWriteFile(path, JSON.stringify(value) + "\n");
}

function alive(owner: ProcessOwner | undefined) {
  if (!owner) return false;
  const identity = verificationProcessIdentity(owner.pid);
  return identity !== undefined && (!owner.process_identity || owner.process_identity === identity);
}

function tokenFile(path: string, token: string, kind: "owner" | "supervisor") {
  if (/^[a-zA-Z0-9-]{1,80}$/.test(token)) return path + "." + token + "." + kind;
}

function supervisorFor(path: string, token: string) {
  const registration = tokenFile(path, token, "supervisor");
  return registration ? read<SupervisorOwner>(registration) : undefined;
}

function active(path: string, owner: Owner) {
  if (alive(owner)) return true;
  const supervisor = supervisorFor(path, owner.token);
  return (
    !!supervisor && alive({ pid: supervisor.supervisor_pid, process_identity: supervisor.process_identity })
  );
}

export class VerificationSchedule {
  readonly lease: VerificationSupervisorLease;
  private readonly owner: Owner;
  private readonly slotDirectory: string;
  private slot?: string;
  private held = false;

  /**
   * Prepare the repository-scoped lease and its process identity before acquisition.
   * Throw if the process identity needed to recognize the lease owner is unavailable.
   */
  constructor(
    private readonly ledger: Ledger,
    private readonly snap: ReturnType<typeof executionSnapshot>,
    logDirectory: string,
    started: number,
    metadataTimeout: number,
  ) {
    const identity = verificationProcessIdentity(process.pid);
    if (!identity) throw new VerificationSchedulingError("Cannot identify the current verification process");
    const token = randomUUID();
    const key = sha256Hex(snap.repo);
    this.lease = { path: join(logDirectory, "lease-" + key + ".json"), token, pid: process.pid };
    this.owner = {
      pid: process.pid,
      process_identity: identity,
      token,
      sha: snap.head,
      started_at: new Date(started).toISOString(),
      mode: "all",
      metadata_timeout_ms: metadataTimeout,
    };
    this.slotDirectory = join(dirname(logDirectory), "..", "@verify-slots");
  }

  private leaseState() {
    return readLease(this.lease.path);
  }

  private writeLease(lease: Lease) {
    if (lease.owner || lease.contender)
      write(this.lease.path, { ...lease.owner, contender: lease.contender });
    else rmSync(this.lease.path, { force: true });
  }

  private verifyCandidate() {
    const head = runGit(this.snap.dir, ["rev-parse", "HEAD"], 2_000);
    if (head.code || head.stdout.trim() !== this.snap.head)
      throw new VerificationSchedulingError("Verification candidate HEAD changed while scheduling");
  }

  acquire(replace: boolean, maxConcurrent: number | undefined) {
    try {
      this.acquireLease(replace);
      if (maxConcurrent !== undefined) this.acquireSlot(maxConcurrent);
    } catch (error) {
      if (error instanceof VerificationSchedulingError) throw error;
      throw new VerificationSchedulingError(
        "Cannot schedule verification: " + (error instanceof Error ? error.message : String(error)),
      );
    }
  }

  private acquireLease(replace: boolean) {
    let waiting = false;
    let deadline = 0;
    for (;;) {
      const waitingFor = withImmediateTx(this.ledger.db, () => {
        const lease = this.leaseState();
        if (waiting && lease.contender !== this.lease.token)
          throw new VerificationSchedulingError("Verification superseded by a newer request");
        this.verifyCandidate();
        const old = lease.owner;
        if (!old || !active(this.lease.path, old)) {
          if (old)
            for (const type of ["owner", "supervisor"] as const) {
              const stale = tokenFile(this.lease.path, old.token, type);
              if (stale) rmSync(stale, { force: true });
            }
          const witness = tokenFile(this.lease.path, this.lease.token, "owner")!;
          this.lease.ownerFd = openSync(witness, "wx", 0o600);
          this.writeLease({ owner: this.owner });
          return;
        }
        if (!waiting && old.sha === this.owner.sha && !replace)
          throw new VerificationSchedulingError(
            "Verification already running for task " +
              this.snap.task_id +
              ", repository " +
              this.snap.repo +
              ", SHA " +
              old.sha +
              " (PID " +
              old.pid +
              ", started " +
              old.started_at +
              "). Use --replace to replace it.",
          );
        if (!waiting) {
          const witness = tokenFile(this.lease.path, old.token, "owner");
          verifyPausedVerificationOwner(old.pid, old.process_identity, witness);
          const supervisor = supervisorFor(this.lease.path, old.token);
          if (supervisor)
            verifyPausedVerificationOwner(supervisor.supervisor_pid, supervisor.process_identity, witness);
          // Structured Git metadata still uses the direct subprocess path.
          // Allow the existing operation timeout plus stage-tree cleanup time.
          const timeout = old.metadata_timeout_ms ?? 10_000;
          deadline = performance.now() + Math.max(10_000, timeout) + 2_500;
          lease.contender = this.lease.token;
          if (!old.completed) old.superseded = true;
          this.writeLease(lease);
        }
        return old;
      });
      if (!waitingFor) {
        this.held = true;
        return;
      }
      waiting = true;
      this.resumeStopped(waitingFor);
      if (performance.now() >= deadline)
        throw new VerificationSchedulingError("Previous verification did not release its lease in time");
      Bun.sleepSync(200);
    }
  }

  private resumeStopped(owner: Owner) {
    const witness = tokenFile(this.lease.path, owner.token, "owner");
    if (!witness) return;
    if (owner.process_identity) resumeVerificationOwner(owner.pid, owner.process_identity, witness);
    const supervisor = supervisorFor(this.lease.path, owner.token);
    if (supervisor?.process_identity)
      resumeVerificationSupervisor(supervisor.supervisor_pid, supervisor.process_identity, witness);
  }

  private acquireSlot(limit: number) {
    mkdirSync(this.slotDirectory, { recursive: true, mode: 0o700 });
    if (!lstatSync(this.slotDirectory).isDirectory())
      throw new VerificationSchedulingError("Expected a verification slot directory: " + this.slotDirectory);
    let waiting = false;
    for (;;) {
      const acquired = withImmediateTx(this.ledger.db, () => {
        this.checkpoint();
        const occupied = new Set<number>();
        for (const entry of readdirSync(this.slotDirectory)) {
          const name = /^([1-9]\d*)\.json$/.exec(entry);
          if (!name) continue;
          const path = join(this.slotDirectory, entry);
          const slot = read<Slot>(path);
          const owner = slot && readLease(slot.lease).owner;
          if (owner && owner.token === slot?.token && active(slot.lease, owner))
            occupied.add(Number(name[1]));
          else rmSync(path, { force: true });
        }
        if (occupied.size >= limit) return;
        let number = 1;
        while (occupied.has(number)) number++;
        const path = join(this.slotDirectory, number + ".json");
        write(path, { lease: this.lease.path, token: this.lease.token });
        return path;
      });
      if (acquired) {
        this.slot = acquired;
        return;
      }
      if (!waiting) {
        process.stderr.write("Verification queued while all instance verification slots are occupied.\n");
        waiting = true;
      }
      Bun.sleepSync(250);
    }
  }

  checkpoint() {
    if (!this.held) return;
    const owner = this.leaseState().owner;
    if (owner?.token !== this.lease.token || owner.superseded)
      throw new VerificationSchedulingError("Verification superseded by a newer request");
  }

  // The caller performs this check and the evidence write in one immediate transaction.
  complete() {
    this.checkpoint();
    const state = this.leaseState();
    if (state.owner?.token !== this.lease.token) return;
    state.owner.completed = true;
    this.writeLease(state);
  }

  dispose() {
    try {
      withImmediateTx(this.ledger.db, () => {
        if (this.slot && read<Slot>(this.slot)?.token === this.lease.token)
          rmSync(this.slot, { force: true });
        const lease = this.leaseState();
        const owned = lease.owner?.token === this.lease.token;
        const queued = lease.contender === this.lease.token;
        if (owned) delete lease.owner;
        if (queued) delete lease.contender;
        if (owned || queued) this.writeLease(lease);
      });
    } finally {
      if (this.lease.ownerFd !== undefined) {
        closeSync(this.lease.ownerFd);
        const witness = tokenFile(this.lease.path, this.lease.token, "owner");
        if (witness) rmSync(witness, { force: true });
      }
    }
  }
}
