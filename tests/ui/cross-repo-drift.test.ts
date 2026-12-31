import { expect, test } from "bun:test";
import { join } from "node:path";
import type { workflow } from "../../src/ui/projections/workflow";
import { httpFixture, taskPath, writeFixtureFile } from "./http-fixture";
import { projectionFixture } from "./projection-fixture";

const taskId = "cross-repo-lock";
type Fixture = ReturnType<typeof projectionFixture>;
type Mount = Fixture["app"];
type Detail = Awaited<ReturnType<ReturnType<Fixture["start"]>["active"]>>;

function cliReadiness(fixture: Fixture, mount: Mount) {
  const response = fixture.call("ledger", "readiness", taskId, "--repo", mount.repo, "--json");
  const report = JSON.parse(response.stdout.toString()) as { ready: boolean; missing: string[] };
  expect(response.exitCode).toBe(report.ready ? 0 : 1);
  const prefix = `${mount.repo}:${mount.branch} · `;
  expect(report.missing.every((gap) => gap.startsWith(prefix))).toBe(true);
  return { ready: report.ready, missing: report.missing.map((gap) => gap.slice(prefix.length)) };
}

function expectReadiness(fixture: Fixture, detail: Detail, mount: Mount, drift: string | null) {
  const cli = cliReadiness(fixture, mount);
  expect(cli.ready).toBe(drift === null);
  if (drift) expect(cli.missing).toEqual([expect.stringContaining(drift)]);
  else expect(cli.missing).toEqual([]);
  const attachment = detail.readiness!.attachments.find(({ repo }) => repo === mount.repo);
  expect(attachment).toMatchObject({
    repo: mount.repo,
    reason: null,
    result: { ...cli, hasExplicitFailure: drift !== null },
  });
  const specGate = detail.stages.find(({ id }) => id === "spec")!;
  expect(specGate.attachments.find(({ repo }) => repo === mount.repo)).toMatchObject({
    state: drift ? "fail" : "pass",
    missing: cli.missing,
  });
  for (const gap of cli.missing)
    expect(detail.readiness!.missing).toContain(`${mount.repo}:${mount.branch} · ${gap}`);
}

test("INV-03/04/05 each readable repository reports task-wide locked-test drift like CLI readiness", async () => {
  const f = httpFixture();
  try {
    const fixture = projectionFixture(f);
    fixture.ledger.openTask({ task_id: taskId, title: taskId, endpoint: "local", depth: "targeted" });
    fixture.attach(taskId);
    const sibling = fixture.clone();
    fixture.attach(taskId, sibling);
    const seq = fixture.freeze(taskId);
    for (const mount of [fixture.app, sibling]) fixture.evidence(taskId, seq, mount);
    f.registry();
    async function read() {
      const detail = await fixture.start().active(taskId);
      const page = await f.json<
        Omit<ReturnType<typeof workflow>, "readiness"> & { readiness: Detail["readiness"] }
      >(f.start(), taskPath("gates", taskId) + "/workflow");
      expect(page.readiness).toEqual(detail.readiness!);
      expect(page.spec).toMatchObject({
        drift_detected: detail.spec!.drift_detected,
        drifted_locked_tests: detail.spec!.drifted_locked_tests,
      });
      expect(page.gaps.missing).toEqual(detail.readiness!.missing);
      return detail;
    }
    const baseline = await read();
    for (const mount of [fixture.app, sibling]) expectReadiness(fixture, baseline, mount, null);
    for (const changed of [fixture.app, sibling]) {
      const file = join(changed.dir, "contract.test");
      const drift = `${changed.repo}/contract.test`;
      writeFixtureFile(file, "Changed fixture test\n");
      const detail = await read();
      expect(detail.spec).toMatchObject({ drift_detected: true, drifted_locked_tests: [drift] });
      expect(detail.stages[0].state).toBe("fail");
      for (const mount of [fixture.app, sibling]) expectReadiness(fixture, detail, mount, drift);
      writeFixtureFile(file, fixture.lockContents);
      const restored = await read();
      expect(restored.spec).toEqual(baseline.spec);
      expect(restored.readiness).toEqual(baseline.readiness);
      expect(restored.stages).toEqual(baseline.stages);
    }
  } finally {
    await f.close();
  }
}, 90_000);

test("INV-03/04/05 a rejected Git checkout keeps the other attachment diagnosable", async () => {
  const f = httpFixture();
  try {
    const fixture = projectionFixture(f);
    fixture.ledger.openTask({ task_id: taskId, title: taskId, endpoint: "local", depth: "targeted" });
    fixture.attach(taskId);
    const sibling = fixture.clone();
    fixture.attach(taskId, sibling);
    const seq = fixture.freeze(taskId);
    for (const mount of [fixture.app, sibling]) fixture.evidence(taskId, seq, mount);
    const baseline = await fixture.start().active(taskId);
    const include = join(sibling.dir, "fixture-git-config");
    writeFixtureFile(include, "[core]\n  bare = false\n");
    fixture.git(sibling.dir, "config", "include.path", include);
    try {
      const rejected = await fixture.start().active(taskId);
      const good = (detail: Detail) =>
        detail.readiness!.attachments.find(({ repo }) => repo === fixture.app.repo);
      expect(good(rejected)).toEqual(good(baseline));
      expect(rejected.readiness!.attachments.find(({ repo }) => repo === sibling.repo)).toMatchObject({
        state: "insufficient",
        result: null,
        reason: expect.any(String),
      });
      writeFixtureFile(fixture.testFile, "Changed fixture test\n");
      const drifted = await fixture.start().active(taskId);
      expect(good(drifted)).toMatchObject({
        state: "fail",
        result: {
          ready: false,
          hasExplicitFailure: true,
          missing: [expect.stringContaining("app/contract.test")],
        },
      });
      expect(drifted.spec).toMatchObject({
        drift_detected: true,
        drifted_locked_tests: ["app/contract.test"],
      });
      expect(drifted.readiness!.attachments.find(({ repo }) => repo === sibling.repo)?.result).toBeNull();
    } finally {
      fixture.git(sibling.dir, "config", "--unset", "include.path");
      writeFixtureFile(fixture.testFile, fixture.lockContents);
    }
    const recovered = await fixture.start().active(taskId);
    expect(recovered.readiness).toEqual(baseline.readiness);
    expect(recovered.stages).toEqual(baseline.stages);
  } finally {
    await f.close();
  }
}, 90_000);
