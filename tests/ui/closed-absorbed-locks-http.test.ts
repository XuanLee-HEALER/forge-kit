import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { renameSync, symlinkSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { isolateHome } from "../helpers/hermetic";
import { type ClosedDetail, closedReadProbe } from "./closed-gate-fixture";
import { httpFixture, taskPath, writeFixtureFile } from "./http-fixture";
import { projectionFixture } from "./projection-fixture";

isolateHome();

const instance = "gates";
const parent = "parent-release";
const child = "child-adjustment";
const parentSession = "fixture-parent-session";
const childSession = "fixture-child-session";
const changed = "contract.test";
const unchanged = "product.txt";
const changedKey = "app/" + changed;
const unchangedKey = "app/" + unchanged;
const sha256 = (contents: string) => createHash("sha256").update(contents).digest("hex");

test("Q2 closed task detail replays absorbed lock digests without a current checkout", async () => {
  const f = httpFixture();
  try {
    Object.assign(f.env, { CODEX_THREAD_ID: parentSession });
    const w = projectionFixture(f, instance);
    const { app, git, ledger } = w;
    const root = w.workspace.path;
    const api = w.clone();

    const options = { endpoint: "local", depth: "targeted" } as const;
    ledger.openTask({ ...options, task_id: parent, title: parent, session_id: parentSession });
    w.attach(parent);
    const parentFreeze = w.freeze(parent, [changed, unchanged]);
    const childDir = join(root, "child-checkout");
    const childBranch = "child-contract";
    git(app.dir, "worktree", "add", "-b", childBranch, childDir, app.head);
    const approved = "Reviewed child contract\n";
    writeFixtureFile(join(childDir, changed), approved);
    git(childDir, "commit", "-am", "Update locked contract");
    const childHead = git(childDir, "rev-parse", "HEAD");
    const childMount = { ...app, branch: childBranch, dir: childDir, base: app.head, head: childHead };
    ledger.openTask({
      ...options,
      task_id: child,
      title: child,
      session_id: childSession,
      parent_task_id: parent,
    });
    w.attach(child, childMount);
    w.evidence(child, w.freeze(child), childMount);
    ledger.closeTask({ task_id: child, archive: false, session_id: childSession });

    git(app.dir, "merge", "--ff-only", childBranch);
    const receipt = JSON.parse(w.cli("absorb", parent, "--child", child, "--json"));
    const expected = { [changedKey]: sha256(approved), [unchangedKey]: sha256("Candidate\n") };
    expect(receipt).toMatchObject({
      results: [
        {
          repo: "app",
          locked_test_updates: [
            { path: changedKey, old_sha256: sha256(w.lockContents), new_sha256: expected[changedKey] },
          ],
        },
      ],
    });
    w.evidence(parent, parentFreeze, { ...app, head: childHead });
    ledger.closeTask({ task_id: parent, archive: false, session_id: parentSession });

    f.registry();
    async function readClosed(label: string) {
      const server = f.start();
      const probe = closedReadProbe(root, ["app", "api", "original-app", "child-checkout"]);
      try {
        for (const temperature of ["cold", "cached"]) {
          const detail = await f.json<ClosedDetail>(server, taskPath(instance, parent));
          expect(detail.closure).toMatchObject({ status: "available", force_incomplete: false });
          expect(detail.spec?.locked_test_files, label + " " + temperature).toEqual(expected);
          probe.assertClosed(label + " " + temperature);
          probe.reset();
        }
      } finally {
        probe.restore();
        await server.stop(true);
      }
    }

    await readClosed("original checkout");
    renameSync(app.dir, join(root, "original-app"));
    await readClosed("missing checkout");
    symlinkSync(api.dir, app.dir, "dir");
    try {
      await readClosed("redirected checkout");
    } finally {
      unlinkSync(app.dir);
    }
  } finally {
    await f.close();
  }
}, 45_000);
