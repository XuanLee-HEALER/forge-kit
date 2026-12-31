import { expect, spyOn, test } from "bun:test";
import { cpSync, renameSync, rmSync, statSync, symlinkSync, utimesSync } from "node:fs";
import { join } from "node:path";
import { appendEventInTx } from "../../src/ledger/base/transactions";
import type { Overview, TaskDetail } from "../../ui/src/contracts";
import { isolateHome } from "../helpers/hermetic";
import { fixtureTime, httpFixture, openTask, writeFixtureFile } from "./http-fixture";
import {
  type CachePayload,
  cacheDetail,
  cacheFixture,
  cacheOverview,
  cacheTask,
  comparable,
  gitProbe,
  readProbe,
  sample,
  scopeDoc,
} from "./projection-cache-fixture";
import { seedApproval } from "./sse-fixture";

isolateHome();

test("H02 stable multi-repo overview and all lifecycle details reuse the projection after current reads", async () => {
  const f = httpFixture();
  const fixture = cacheFixture(f);
  const cases = [
    [cacheOverview(), null],
    [cacheDetail(), "OPEN"],
    [cacheDetail("closed-task"), "CLOSED"],
    [cacheDetail("cancelled-task"), "CANCELLED"],
  ] as const;
  fixture.seed("closed-task", "CLOSED");
  fixture.seed("cancelled-task", "CANCELLED");
  fixture.seed(cacheTask);
  f.registry();
  const probe = gitProbe();
  const reads = readProbe();
  const interval = spyOn(globalThis, "setInterval");
  const clearIntervalProbe = spyOn(globalThis, "clearInterval");
  try {
    for (const [path, status] of cases) {
      const server = f.start();
      reads.reset();
      const cold = await sample(f, server, path, probe);
      const projection = "task" in cold.body ? cold.body : cold.body.active_tasks[0];
      if ("task" in cold.body) expect(cold.body.task.status).toBe(status!);
      expect(projection.stages.map((s) => [s.id, s.state])).toEqual([
        ["spec", "pass"],
        ["review", "pass"],
        ["verify", "pass"],
        ["ship", "insufficient"],
      ]);
      expect(projection.readiness!.attachments.map(({ repo }) => repo)).toEqual(["app", "api"]);
      if (status === "CLOSED") {
        expect(cold.git).toHaveLength(0);
      } else {
        for (const mount of [fixture.app, fixture.api]) {
          const checkouts = cold.git.filter(
            (argv) =>
              argv[2] === mount.dir &&
              argv.slice(-3).join(" ") === "rev-parse HEAD refs/heads/" + mount.branch,
          );
          expect(checkouts.length, mount.repo).toBeGreaterThanOrEqual(2);
        }
      }
      const replayCount = reads.replays.length;
      const docCount = reads.documents.filter((path) => path.endsWith("/scope.md")).length;
      expect(replayCount).toBe(status === "CLOSED" ? 0 : 1);
      expect(docCount).toBe(status === "CLOSED" ? 0 : 1);

      // The ISO timestamp has millisecond precision, so take observations in distinct clock ticks.
      if ("doctor" in cold.body) {
        const prior = Date.parse(cold.body.doctor.checked_at);
        while (Date.now() <= prior) await Bun.sleep(1);
      }
      reads.reset();
      const hot = await sample(
        f,
        server,
        path,
        probe,
        "doctor" in cold.body ? cold.body.doctor.checked_at : undefined,
      );
      expect(comparable(hot.body)).toEqual(comparable(cold.body));
      expect(hot.git).toHaveLength(0);
      expect(
        reads.sql.some((sql) => /PRAGMA data_version/i.test(sql)),
        "hot read inspects the lightweight SQLite revision",
      ).toBe(true);
      console.log(
        JSON.stringify({
          case: "H02",
          resource: path,
          cold_git: cold.git.length,
          hot_git: hot.git.length,
          cold_ms: cold.ms,
          hot_ms: hot.ms,
          freeze_replays: replayCount,
          document_checks: docCount,
        }),
      );

      const activeEventStreams = await f.json<{ active_sse_clients: number }>(server, "/api/health");
      expect(activeEventStreams.active_sse_clients).toBe(0);
      const launches = probe.commands.length;
      const timers = interval.mock.results.map(({ value }) => value);
      await Bun.sleep(10);
      expect(probe.commands).toHaveLength(launches);
      expect(interval).toHaveBeenCalled();
      await server.stop(true);
      for (const handle of timers)
        expect(clearIntervalProbe.mock.calls).toContainEqual([handle as ReturnType<typeof setInterval>]);
    }
  } finally {
    clearIntervalProbe.mockRestore();
    interval.mockRestore();
    probe.restore();
    await f.close();
  }
}, 45_000);

type Fixture = ReturnType<typeof cacheFixture>;
type HttpFixture = ReturnType<typeof httpFixture>;
type Mutation<T> = (w: Fixture, f: HttpFixture) => (after: T, before: T) => void;

function invalidation<T extends CachePayload>(
  name: string,
  mutate: Mutation<T>,
  {
    path = cacheDetail(),
    setup,
    unsafe = false,
  }: {
    path?: string;
    setup?: (w: Fixture, f: HttpFixture) => void;
    unsafe?: boolean;
  } = {},
) {
  test("H03 refreshes when " + name, async () => {
    const f = httpFixture();
    const w = cacheFixture(f);
    w.seed(cacheTask);
    setup?.(w, f);
    f.registry();
    const server = f.start();
    const probe = gitProbe();
    try {
      const before = await sample<T>(f, server, path, probe);
      expect(before.git.length).toBeGreaterThan(0);
      expect(
        (
          await sample(
            f,
            server,
            path,
            probe,
            "doctor" in before.body ? before.body.doctor.checked_at : undefined,
          )
        ).git,
      ).toHaveLength(0);
      const assertMutation = mutate(w, f);
      const after = await sample<T>(f, server, path, probe, undefined, before.freshness?.refreshed_at);
      expect(after.freshness?.stale).toBe(false);
      expect(after.freshness?.refreshed_at).not.toBe(before.freshness?.refreshed_at);
      const control = await sample<T>(f, f.start(), path, probe);
      expect(after.git.length).toBeGreaterThan(0);
      expect(control.git.length).toBeGreaterThan(0);
      expect(comparable(after.body)).toEqual(comparable(control.body));
      assertMutation(after.body, before.body);
      const hot = await sample<T>(
        f,
        server,
        path,
        probe,
        "doctor" in after.body ? after.body.doctor.checked_at : undefined,
      );
      expect(comparable(hot.body)).toEqual(comparable(control.body));
      if (!unsafe) expect(hot.git).toHaveLength(0);
      console.log(
        JSON.stringify({
          case: "H03",
          input: name,
          invalidated_git: after.git.length,
          stable_git: hot.git.length,
          invalidated_ms: after.ms,
          stable_ms: hot.ms,
        }),
      );
    } finally {
      probe.restore();
      await f.close();
    }
  }, 45_000);
}

function keepTaskRevision(w: Fixture, mutate: () => void) {
  const original = w.ledger.getTask(cacheTask)!;
  mutate();
  w.ledger.db
    .query("UPDATE tasks SET updated_at=?, tip_hash=? WHERE task_id=?")
    .run(original.updated_at, original.tip_hash, cacheTask);
}

invalidation<Overview>(
  "task count changes",
  (w) => {
    openTask(w.ledger, "additional-task");
    return (after) => {
      expect(after.active_tasks.map((task) => task.task_id)).toContain("additional-task");
      expect(after.instance.active_task_count).toBe(2);
    };
  },
  { path: cacheOverview() },
);

invalidation<TaskDetail>("task update time changes", (w) => {
  w.ledger.db.query("UPDATE tasks SET updated_at=? WHERE task_id=?").run(fixtureTime, cacheTask);
  return (after, before) => {
    expect(after.task.updated_at).toBe(fixtureTime);
    expect(after.task.updated_at).not.toBe(before.task.updated_at);
  };
});

function assertBrokenChainProjection(after: TaskDetail, before: TaskDetail) {
  const missingVerification = /Missing completed verification for the configured environment and stages/;
  expect(before.stages.find((stage) => stage.id === "verify")?.state).toBe("pass");
  expect(before.readiness!.attachments.map(({ repo }) => repo)).toEqual(["app", "api"]);
  expect(after.task).toEqual(before.task);
  expect(after.stages.find((stage) => stage.id === "verify")?.state).toBe("fail");
  expect(after.readiness!.state).toBe("fail");
  expect(after.stages.filter(({ id }) => id !== "verify")).toEqual(
    before.stages.filter(({ id }) => id !== "verify"),
  );
  for (const attachment of before.readiness!.attachments) {
    expect(attachment.result!.missing).not.toEqual(
      expect.arrayContaining([expect.stringMatching(missingVerification)]),
    );
  }
  expect(after.readiness!.attachments.map(({ repo }) => repo)).toEqual(["app", "api"]);
  for (const attachment of after.readiness!.attachments) {
    expect(attachment.result!.ready).toBe(false);
    expect(attachment.result!.missing).toContainEqual(expect.stringMatching(missingVerification));
  }
}

invalidation<TaskDetail>("only the task tip changes", (w) => {
  expect(w.ledger.verify(cacheTask).ok).toBe(true);
  const before = w.ledger.getTask(cacheTask)!;
  w.ledger.db.query("UPDATE tasks SET tip_hash=? WHERE task_id=?").run("a".repeat(64), cacheTask);
  expect(w.ledger.getTask(cacheTask)).toEqual({ ...before, tip_hash: "a".repeat(64) });
  expect(w.ledger.verify(cacheTask).ok).toBe(false);
  return assertBrokenChainProjection;
});

invalidation<TaskDetail>("event sequence advances with fixed task timestamp and tip", (w) => {
  expect(w.ledger.verify(cacheTask).ok).toBe(true);
  const before = w.ledger.getTask(cacheTask)!;
  keepTaskRevision(w, () => {
    w.ledger.db.transaction(() =>
      appendEventInTx(w.ledger.db, {
        task_id: cacheTask,
        event_type: "CONTRACT_MARKER",
        actor: "fixture",
        payload: { marker: "new-event" },
      }),
    )();
  });
  expect(w.ledger.getTask(cacheTask)).toEqual(before);
  expect(w.ledger.verify(cacheTask).ok).toBe(false);
  return assertBrokenChainProjection;
});

invalidation<TaskDetail>("an attachment changes while task and events stay fixed", (w) => {
  w.ledger.db.query("DELETE FROM task_repos WHERE repo=? AND task_id=?").run("api", cacheTask);
  return (after) => expect(after.task_repos.map((row) => row.repo)).toEqual(["app"]);
});

for (const kind of ["runbook", "blocker"] as const) {
  invalidation<TaskDetail>(kind + " rows change independently", (w) => {
    seedApproval(
      w.ledger,
      { kind, id: "cache-marker", taskId: cacheTask, status: kind === "blocker" ? "OPEN" : "PENDING" },
      fixtureTime,
    );
    return (after) =>
      expect(after.approvals).toEqual(
        expect.arrayContaining([expect.objectContaining({ kind, id: "cache-marker", task_id: cacheTask })]),
      );
  });
}

invalidation<TaskDetail>("new verification evidence changes only the event source", (w) => {
  keepTaskRevision(w, () => {
    w.ledger.recordEvidence({
      task_id: cacheTask,
      repo: w.api.repo,
      branch: w.api.branch,
      sha: w.api.head,
      kind: "verify",
      source: "tool",
      actor: "tool",
      status: "fail",
      summary: "New failing verification",
      meta: {
        mode: "all",
        freeze_seq: w.ledger.getSpecState(cacheTask).freeze_seq,
        stages: [{ stage: "check", exit_code: 7 }],
      },
    });
  });
  return (after) => {
    expect(after.verification).toContainEqual(
      expect.objectContaining({
        repo: "api",
        status: "fail",
        summary: "New failing verification",
      }),
    );
  };
});

invalidation<Overview>(
  "the kit lock is replaced",
  (w, f) => {
    const lockPath = join(w.root, ".workbench/kit-lock.json");
    const lock = JSON.parse(f.read(lockPath));
    writeFixtureFile(lockPath + ".next", JSON.stringify({ ...lock, kit_version: "9.99-fixture" }));
    renameSync(lockPath + ".next", lockPath);
    return (after) => expect(after.instance.kit_version).toBe("9.99-fixture");
  },
  { path: cacheOverview() },
);

invalidation<TaskDetail>("workbench review requirements change", (w, f) => {
  const config = join(w.root, ".workbench/workbench.yaml");
  writeFixtureFile(config, f.read(config).replace("- quality", "- business"));
  return (after) => {
    expect(after.reviews.every((review) => review.required?.includes("business"))).toBe(true);
    expect(after.stages.find((stage) => stage.id === "review")?.state).toBe("insufficient");
  };
});

invalidation<Overview>(
  "the effective ship policy changes",
  (w, f) => {
    const policy = join(w.root, ".workbench/ship-policy.yaml");
    writeFixtureFile(policy, f.read(policy).replace("max_files_changed: 25", "max_files_changed: 26"));
    return (after, before) => expect(comparable(after)).toEqual(comparable(before));
  },
  { path: cacheOverview() },
);

invalidation<Overview>(
  "the referenced external models file changes",
  (_w, f) => {
    const path = join(f.root, "effective-models.toml");
    writeFixtureFile(path, f.read(path).replace('quality = "deep"', 'quality = "standard"'));
    return (after, before) => expect(comparable(after)).toEqual(comparable(before));
  },
  {
    path: cacheOverview(),
    setup: (w, f) => {
      const path = join(f.root, "effective-models.toml");
      cpSync(join(w.root, ".workbench/models.toml"), path);
      process.env.FORGE_MODELS_TOML = path;
    },
  },
);

invalidation<TaskDetail>("the second checkout is physically replaced", (w) => {
  const old = join(w.root, "former-api");
  renameSync(w.api.dir, old);
  cpSync(old, w.api.dir, { recursive: true });
  expect(statSync(old).ino).not.toBe(statSync(w.api.dir).ino);
  return (after, before) => expect(after).toEqual(before);
});

invalidation<TaskDetail>("the second checkout HEAD switches from symbolic to detached", (w) => {
  writeFixtureFile(join(w.api.dir, ".git/HEAD"), w.api.head + "\n");
  return (after, before) => expect(after.task_repos).toEqual(before.task_repos);
});

invalidation<TaskDetail>("the second checkout live branch ref advances", (w) => {
  writeFixtureFile(join(w.api.dir, ".git/refs/heads", w.api.branch), w.api.base + "\n");
  return (after) =>
    expect(after.stages[1].attachments.find((row) => row.repo === "api")?.state).not.toBe("pass");
});

invalidation<TaskDetail>(
  "the second checkout packed-only branch ref advances",
  (w, f) => {
    const packed = join(w.api.dir, ".git/packed-refs");
    const oldRef = w.api.head + " refs/heads/" + w.api.branch;
    expect(f.read(packed)).toContain(oldRef);
    writeFixtureFile(packed, f.read(packed).replace(oldRef, w.api.base + " refs/heads/" + w.api.branch));
    return (after) =>
      expect(after.stages[1].attachments.find((row) => row.repo === "api")?.state).not.toBe("pass");
  },
  {
    setup: (w) => w.git(w.api.dir, "pack-refs", "--all"),
  },
);

invalidation<TaskDetail>("the second checkout index changes", (w) => {
  w.git(w.api.dir, "update-index", "--assume-unchanged", "contract.test");
  return (after, before) => expect(after).toEqual(before);
});

invalidation<TaskDetail>("the second checkout attributes change", (w) => {
  writeFixtureFile(join(w.api.dir, ".gitattributes"), "*.test -text\n");
  return (after, before) => expect(after).toEqual(before);
});

invalidation<TaskDetail>("the second checkout Git configuration changes", (w) => {
  w.git(w.api.dir, "config", "core.autocrlf", "false");
  return (after, before) => expect(after).toEqual(before);
});

invalidation<Overview>(
  "the frozen document changes",
  (w) => {
    writeFixtureFile(scopeDoc(w.root), "Edited after freeze\n");
    return (after) => {
      expect(after.attention).toContainEqual(
        expect.objectContaining({ kind: "spec_drift", task_id: cacheTask }),
      );
      expect(after.active_tasks[0].stages[0].state).toBe("fail");
    };
  },
  { path: cacheOverview() },
);

const drift = (path: string) => (after: TaskDetail) => {
  expect(after.spec!.drifted_locked_tests).toContain(path);
  expect(after.stages[0].state).toBe("fail");
};

invalidation<TaskDetail>(
  "locked content changes at the same size and mtime",
  (w) => {
    const path = join(w.api.dir, "contract.test");
    const before = statSync(path, { bigint: true });
    writeFixtureFile(path, "X" + w.lockContents.slice(1));
    utimesSync(path, before.atime, before.mtime);
    const after = statSync(path, { bigint: true });
    expect(after.size).toBe(before.size);
    expect(after.mtimeNs).toBe(before.mtimeNs);
    return drift("api/contract.test");
  },
  {
    setup: (w) => {
      const time = new Date(fixtureTime);
      utimesSync(join(w.api.dir, "contract.test"), time, time);
    },
  },
);

invalidation<TaskDetail>("a new file matches the locked glob", (w) => {
  writeFixtureFile(join(w.api.dir, "additional.test"), "New locked match\n");
  return (after) => {
    expect(after.spec!.drifted_locked_tests).toEqual([]);
    expect(after.stages[0].state).toBe("pass");
  };
});

invalidation<TaskDetail>("a matching locked file is deleted", (w) => {
  rmSync(join(w.api.dir, "contract.test"));
  return drift("api/contract.test");
});

invalidation<TaskDetail>("a matching locked file is replaced", (w) => {
  const path = join(w.api.dir, "contract.test");
  writeFixtureFile(path + ".replacement", "Replacement test\n");
  renameSync(path + ".replacement", path);
  return drift("api/contract.test");
});

invalidation<TaskDetail>(
  "a matching file becomes an out-of-bounds symbolic link",
  (w, f) => {
    const path = join(w.api.dir, "contract.test");
    const outside = join(f.root, "outside.txt");
    const sentinel = "OUTSIDE_LOCKED_TEST_SENTINEL";
    writeFixtureFile(outside, sentinel);
    rmSync(path);
    symlinkSync(outside, path);
    return (after) => {
      expect(after.stages[0].state).not.toBe("pass");
      expect(JSON.stringify(after)).not.toContain(sentinel);
      expect(JSON.stringify(after)).not.toContain(outside);
    };
  },
  { unsafe: true },
);
