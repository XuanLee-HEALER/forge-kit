import { expect, test } from "bun:test";
import { realpathSync } from "node:fs";
import { join } from "node:path";
import { isolateHome } from "../helpers/hermetic";
import { httpFixture, writeFixtureFile } from "./http-fixture";
import { expectStageContract, projectionFixture } from "./projection-fixture";

isolateHome();

async function waitForDrift(
  ui: ReturnType<ReturnType<typeof projectionFixture>["start"]>,
  id: string,
  drifted: boolean,
) {
  const deadline = performance.now() + 35_000;
  const specState = drifted ? "fail" : "pass";
  do {
    const detail = await ui.detail(id);
    const overview = await ui.overview();
    for (const row of overview.active_tasks) expectStageContract(row.stages);
    const active = overview.active_tasks.find(({ task_id }) => task_id === id);
    expect(active).toBeDefined();
    // The two read models refresh independently. Compare their full projections after convergence.
    if (
      detail.spec?.drift_detected === drifted &&
      active?.stages.find(({ id }) => id === "spec")?.state === specState
    ) {
      return ui.active(id);
    }
    await Bun.sleep(100);
  } while (performance.now() < deadline);
  throw new Error("Read model did not converge to current Git ignore rules");
}

test("L1 the UI and CLI agree on drift for tests ignored by a custom global excludes file", async () => {
  const f = httpFixture();
  try {
    // Use the same disposable global configuration in the in-process UI and CLI subprocesses.
    const home = realpathSync(process.env.HOME!);
    process.env.HOME = home;
    Object.assign(f.env, {
      HOME: home,
      GIT_CONFIG_GLOBAL: join(home, ".gitconfig"),
      XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME!,
    });
    const projection = projectionFixture(f);
    const { app, cli, git } = projection;
    const id = "globally-ignored-test";
    const artifact = "generated.test";
    const excludes = join(home, "fixture-excludes");
    writeFixtureFile(excludes, `/${artifact}\n`);
    git(app.dir, "config", "--global", "core.excludesFile", excludes);
    writeFixtureFile(join(app.dir, artifact), "Initial generated output\n");
    expect(git(app.dir, "check-ignore", "--", artifact)).toBe(artifact);
    projection.open(id);
    projection.evidence(id, projection.freeze(id, ["*.test"]));
    projection.sync(id);
    const status = () => JSON.parse(cli("spec-status", id));
    expect(Object.keys(status().locked_test_files)).toEqual(["app/contract.test"]);
    const ui = projection.start();

    writeFixtureFile(join(app.dir, artifact), "Rebuilt generated output\n");
    const unchanged = { drift_detected: false, drifted_locked_tests: [] };
    expect(status()).toMatchObject(unchanged);
    const original = await ui.active(id);
    expect(original.spec).toMatchObject(unchanged);
    expect(original.stages.map((stage) => stage.state)).toEqual(["pass", "pass", "pass", "pass"]);
    expect(JSON.parse(cli("readiness", id, "--json")).ready).toBe(true);

    git(app.dir, "config", "--global", "--unset", "core.excludesFile");
    const drift = { drift_detected: true, drifted_locked_tests: [`app/${artifact}`] };
    expect(status()).toMatchObject(drift);
    const changed = await waitForDrift(ui, id, true);
    expect(changed.spec).toMatchObject(drift);
    expect(changed.readiness!.state).toBe("fail");
    const denied = projection.call("ledger", "readiness", id, "--json");
    expect(denied.exitCode).toBe(1);
    expect(JSON.parse(denied.stdout.toString()).ready).toBe(false);

    git(app.dir, "config", "--global", "core.excludesFile", excludes);
    expect(status()).toMatchObject(unchanged);
    const recovered = await waitForDrift(ui, id, false);
    expect(recovered.spec).toMatchObject(unchanged);
    expect(recovered.stages).toEqual(original.stages);
    expect(recovered.readiness).toEqual(original.readiness);
    expect(JSON.parse(cli("readiness", id, "--json")).ready).toBe(true);
  } finally {
    await f.close();
  }
}, 90_000);
