import { expect, test } from "bun:test";
import { join } from "node:path";
import { writeFileSync } from "node:fs";
import { parse, stringify } from "yaml";
import { bootstrap } from "../helpers/sandbox";
import { changeSelectionFixture, selectionTask } from "./change-selection-fixture";

test("V06 an unstarted configured stage aborts the run while a started timeout permits independent work", () => {
  const f = changeSelectionFixture();
  try {
    const stages = [
      { id: "first" },
      { id: "broken" },
      { id: "independent" },
      { id: "dependent", dependsOn: ["broken"] },
    ];
    f.configure(stages, { timeout_ms: 1000 });
    const r = f.changedRepo();
    f.open([r]);
    f.review(r);
    const configPath = ".workbench/workbench.yaml";
    const config = parse(f.s.read(configPath));
    const original = config.extensions.actions.broken.argv;
    const runner = join(f.s.root, "broken-runner");
    writeFileSync(runner, `#!${join(f.s.root, "missing-interpreter")}\nexit 0\n`, { mode: 0o755 });
    config.extensions.actions.broken.argv = [runner];
    f.s.privateFile(configPath, stringify(config));
    const verify = () => f.s.run([bootstrap, "verify", "--task", selectionTask, "--cwd", r.dir]);
    const rejected = verify();
    expect(rejected.code, rejected.err + rejected.out).toBe(1);
    expect(f.events().map(({ id }) => id)).toEqual(["first"]);
    expect(f.evidence()).toHaveLength(1);
    expect(f.evidence()[0]).toMatchObject({
      status: "fail",
      meta: {
        mode: "all",
        startup_failure: true,
        failed_phase: "stage broken",
        selected_stages: stages.map(({ id }) => id),
        stages: [{ stage: "first", exit_code: 0 }],
        log_path: expect.any(String),
      },
    });
    expect(f.evidence()[0].meta.blocked_stages ?? []).toEqual([]);
    expect(f.readiness(r.name)).toMatchObject({ ready: false });

    config.extensions.actions.broken.argv = original;
    f.s.privateFile(configPath, stringify(config));
    writeFileSync(f.control, JSON.stringify({ broken: { sleep: true } }));
    const offset = f.events().length;
    expect(verify().code).toBe(1);
    expect(
      f
        .events()
        .slice(offset)
        .map(({ id }) => id),
    ).toEqual(["first", "broken", "independent"]);
    expect(f.evidence()).toHaveLength(2);
    const timeout = f.evidence()[1];
    expect(timeout).toMatchObject({
      status: "fail",
      meta: {
        stages: [
          { stage: "first", exit_code: 0 },
          { stage: "broken", termination: expect.stringMatching(/timeout|timed out/i) },
          { stage: "independent", exit_code: 0 },
        ],
        blocked_stages: [{ id: "dependent", reason: "dependency_failed", blocked_by: ["broken"] }],
      },
    });
    expect(timeout.meta).not.toHaveProperty("startup_failure");
    expect(timeout.meta).not.toHaveProperty("failed_phase");
    expect(f.readiness(r.name)).toMatchObject({ ready: false });
    writeFileSync(f.control, "{}");
    expect(verify().code).toBe(0);
    expect(f.evidence()).toHaveLength(3);
    expect(f.readiness(r.name)).toMatchObject({ ready: true });
  } finally {
    f.s.cleanup();
  }
}, 30_000);
