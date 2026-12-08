import { expect, test } from "bun:test";
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parse, stringify } from "yaml";
import { executorFixture } from "../helpers/executor";

const f = executorFixture("0.5");
const header = "fixed project header\n";

function prepare(requireHeader: boolean) {
  const remote = join(f.root, "module-origin");
  mkdirSync(remote);
  const git = (...args: string[]) => f.git("-C", remote, ...args);
  git("init", "-b", "main");
  git("config", "user.name", "Fixture");
  git("config", "user.email", "fixture@example.invalid");
  writeFileSync(join(remote, "header.txt"), header);
  git("add", "--", "header.txt");
  git("commit", "-m", "fixed header");
  const revision = git("rev-parse", "HEAD");
  f.git("-c", "protocol.file.allow=always", "submodule", "add", remote, "module");
  const trace = join(f.root, "probe-runs");
  writeFileSync(
    join(f.repo, "probe.ts"),
    `
import {appendFileSync} from "node:fs";
const input = Bun.file("module/header.txt");
const content = await input.exists() ? await input.text() : null;
appendFileSync(${JSON.stringify(trace)}, JSON.stringify({environment: process.env.FORGE_VERIFY_ENVIRONMENT, content}) + "\\n");
if (${requireHeader} && content !== ${JSON.stringify(header)}) process.exit(19);
`,
  );
  f.git("add", "--", "probe.ts");
  f.git("commit", "-m", "verify the pinned gitlink");

  const workbench = join(f.root, ".workbench");
  for (const name of ["models.toml", "ship-policy.yaml"])
    copyFileSync(join(import.meta.dir, "../../templates", name), join(workbench, name));
  const configFile = join(workbench, "workbench.yaml");
  const config = parse(readFileSync(configFile, "utf8"));
  config.extensions = {
    actions: { probe: { purpose: "verify", argv: ["bun", "probe.ts"] } },
    stages: { probe: { action: "probe" } },
    verification: { stages: ["probe"] },
  };
  writeFileSync(configFile, stringify(config));
  const spec = join(workbench, "specs/task");
  mkdirSync(spec, { recursive: true });
  writeFileSync(
    join(spec, "scope.md"),
    "Run the project probe at the pinned revision.\n\n## Assumptions & Missing Inputs\n- NONE\n",
  );
  f.ledger.freezeSpec({ task_id: "task" });

  const head = f.git("rev-parse", "HEAD");
  const input = join(f.repo, "module/header.txt");
  const deinitialize = () => {
    f.git("submodule", "deinit", "--force", "--", "module");
    expect(existsSync(input)).toBe(false);
    expect(f.git("status", "--porcelain", "--ignore-submodules=none")).toBe("");
    expect(f.git("rev-parse", "HEAD")).toBe(head);
  };
  const initialize = () => {
    f.git("-c", "protocol.file.allow=always", "submodule", "update", "--init", "--", "module");
    expect(f.git("-C", "module", "rev-parse", "HEAD")).toBe(revision);
    expect(readFileSync(input, "utf8")).toBe(header);
    expect(f.git("status", "--porcelain", "--ignore-submodules=none")).toBe("");
    expect(f.git("rev-parse", "HEAD")).toBe(head);
  };
  const run = (exitCode: number) => {
    const result = f.cli("verify", ["--task", "task", "--repo", "service"]);
    expect(result.exitCode, result.stderr.toString() + result.stdout.toString()).toBe(exitCode);
    const report = JSON.parse(result.stdout.toString());
    expect(report).toMatchObject({
      ok: exitCode === 0,
      head,
      results: [{ stage: "probe", exit_code: exitCode === 0 ? 0 : 19 }],
    });
    return report;
  };
  const expectRuns = (...contents: (string | null)[]) => {
    expect(
      readFileSync(trace, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line)),
    ).toEqual(contents.map((content) => ({ environment: "worktree", content })));
  };
  return { deinitialize, initialize, run, expectRuns };
}

test("Q3-1 worktree verification reruns after a required submodule disappears between calls", () => {
  const project = prepare(true);
  expect(project.run(0).reused).not.toBe(true);
  expect(project.run(0).reused).toBe(true);
  project.expectRuns(header);
  const initial = f.evidence().at(-1);

  project.deinitialize();
  expect(project.run(1).reused).not.toBe(true);
  project.expectRuns(header, null);
  const missing = f.evidence().at(-1);
  expect(missing).toMatchObject({
    kind: "verify",
    source: "tool",
    status: "fail",
    meta: { stages: [{ stage: "probe", exit_code: 19 }] },
  });
  expect(missing.meta.reuse_key).not.toBe(initial.meta.reuse_key);

  project.initialize();
  expect(project.run(0).reused).not.toBe(true);
  expect(project.run(0).reused).toBe(true);
  project.expectRuns(header, null, header);
  expect(f.evidence().map((receipt) => receipt.status)).toEqual(["pass", "fail", "pass"]);
}, 20_000);

test("Q3-1 a worktree pass without an optional submodule does not cover its initialized checkout", () => {
  const project = prepare(false);
  project.deinitialize();
  expect(project.run(0).reused).not.toBe(true);
  expect(project.run(0).reused).toBe(true);
  project.expectRuns(null);

  project.initialize();
  expect(project.run(0).reused).not.toBe(true);
  project.expectRuns(null, header);
  expect(f.evidence().map((receipt) => receipt.status)).toEqual(["pass", "pass"]);
}, 20_000);
