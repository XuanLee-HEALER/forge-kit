import { expect, test } from "bun:test";
import { statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Ledger } from "../../src/ledger/ledger";
import { finalVerificationWitness } from "../../src/ledger/phase/verification-witness";
import { selectionTask } from "./change-selection-fixture";
import { incrementalFixture } from "./incremental-fixture";

test("T06 final verification gates reject a broken event chain even for a real full pass", () => {
  const f = incrementalFixture();
  try {
    const r = f.initial([{ id: "stageA" }]);
    f.review(r);
    const first = f.run(r, ["stageA"]).receipt;
    const restore = f.saveLedger();
    const witness = () => {
      const ledger = new Ledger(f.s.work);
      try {
        return finalVerificationWitness(
          ledger,
          selectionTask,
          ledger.getTaskRepos(selectionTask)[0],
          r.dir,
          r.head,
          Number(first.meta.freeze_seq),
        );
      } finally {
        ledger.closeDb();
      }
    };
    expect(witness()).toBe(first.seq);
    expect(f.readiness(r.name).ready).toBe(true);
    const ledger = new Ledger(f.s.work);
    try {
      // The disposable ledger alone has an inconsistent chain tip.
      ledger.db.run("UPDATE tasks SET tip_hash=? WHERE task_id=?", ["a".repeat(64), selectionTask]);
    } finally {
      ledger.closeDb();
    }
    expect(witness()).toBeUndefined();
    expect(f.readiness(r.name).ready).toBe(false);
    expect(f.call("ledger", "close", selectionTask).code).not.toBe(0);
    restore();
    expect(witness()).toBe(first.seq);
    expect(f.readiness(r.name).ready).toBe(true);
  } finally {
    f.s.cleanup();
  }
}, 30_000);

test("T10 same-path replacement worktree requires real execution even at the same HEAD", () => {
  const f = incrementalFixture();
  try {
    const r = f.initial([{ id: "stageA" }]);
    const first = f.run(r, ["stageA"]).receipt;
    // An unchanged worktree still qualifies for whole-run reuse.
    expect(f.run(r, []).output.reused).toBe(true);
    const prior = statSync(r.dir, { bigint: true });
    const previousCheckout = join(f.s.root, "previous-checkout");
    // Keep the previous directory alive to guarantee a distinct inode.
    f.git(r.source, "worktree", "move", r.dir, previousCheckout);
    f.git(previousCheckout, "switch", "--detach");
    f.git(r.source, "worktree", "add", r.dir, r.branch);
    expect(f.git(r.dir, "rev-parse", "HEAD")).toBe(r.head);
    expect(f.git(r.dir, "status", "--porcelain")).toBe("");
    expect(statSync(r.dir, { bigint: true }).ino).not.toBe(prior.ino);

    writeFileSync(f.control, JSON.stringify({ id: "stageA", exit: 19 }));
    const offset = f.events().length;
    const result = f.verify(r, "--mode", "all");
    expect(result.code, result.out + result.err).toBe(1);
    expect(
      f
        .events()
        .slice(offset)
        .map(({ id }) => id),
    ).toEqual(["stageA"]);
    const latest = f.evidence().at(-1)!;
    expect(latest.seq).toBeGreaterThan(first.seq);
    expect(latest).toMatchObject({ status: "fail", meta: { stages: [{ stage: "stageA", exit_code: 19 }] } });
    expect(latest.meta.stages[0].reused).not.toBe(true);
  } finally {
    f.s.cleanup();
  }
}, 30_000);

test("T01 saves a full receipt after only the consumed manifest's ctime changes", () => {
  const f = incrementalFixture();
  try {
    const r = f.initial([
      {
        id: "stageA",
        globs: ["a/**"],
        argvExtra: `
          const before = statSync(manifest, {bigint:true});
          const bytes = readFileSync(manifest);
          const {chmodSync} = await import("node:fs");
          // Darwin requires owner write permission for xattr. Restore the initial mode before returning.
          chmodSync(manifest, 0o600);
          const result = Bun.spawnSync(["/usr/bin/xattr", "-w", "com.forge.fixture", "changed", manifest]);
          chmodSync(manifest, Number(before.mode & 0o777n));
          if (result.exitCode !== 0) throw Error(result.stderr.toString());
          const after = statSync(manifest, {bigint:true});
          for (const key of ["dev","ino","mode","uid","gid","size","mtimeNs"])
            if (before[key] !== after[key]) throw Error("unexpected mutation of " + key);
          if (before.ctimeNs === after.ctimeNs || !bytes.equals(readFileSync(manifest))) throw Error("invalid xattr fixture");
        `,
      },
    ]);
    const first = f.run(r, ["stageA"]).receipt;
    expect(first.meta.stages[0]).toMatchObject({ stage: "stageA", exit_code: 0 });
    expect(first.meta.stages[0].reused).not.toBe(true);
  } finally {
    f.s.cleanup();
  }
}, 30_000);
