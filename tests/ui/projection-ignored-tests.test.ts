import { expect, test } from "bun:test";
import { realpathSync } from "node:fs";
import { join } from "node:path";
import { isolateHome } from "../helpers/hermetic";
import { httpFixture, writeFixtureFile } from "./http-fixture";
import { projectionFixture } from "./projection-fixture";

isolateHome();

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
    projection.freeze(id, ["*.test"]);
    const status = () => JSON.parse(cli("spec-status", id));
    expect(Object.keys(status().locked_test_files)).toEqual(["app/contract.test"]);
    const ui = projection.start();

    writeFixtureFile(join(app.dir, artifact), "Rebuilt generated output\n");
    const unchanged = { drift_detected: false, drifted_locked_tests: [] };
    expect(status()).toMatchObject(unchanged);
    expect((await ui.detail(id)).spec).toMatchObject(unchanged);

    git(app.dir, "config", "--global", "--unset", "core.excludesFile");
    const drift = { drift_detected: true, drifted_locked_tests: [`app/${artifact}`] };
    expect(status()).toMatchObject(drift);
    expect((await ui.detail(id)).spec).toMatchObject(drift);
  } finally {
    await f.close();
  }
}, 30_000);
