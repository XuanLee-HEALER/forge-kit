import { test, expect } from "bun:test";
import { join } from "node:path";
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { executorFixture } from "../helpers/executor";
import { stringify } from "yaml";
import { nativeReview } from "../helpers/native-review";
const f = executorFixture();
const verify = (kind: string, ...cmd: string[]) => f.cli("verify", ["--kind", kind, "--", ...cmd]);
function configure(stages: Record<string, string[]>) {
  for (const name of ["models.toml", "ship-policy.yaml"])
    copyFileSync(join(import.meta.dir, "../../templates", name), join(f.root, ".workbench", name));
  writeFileSync(
    join(f.root, ".workbench/workbench.yaml"),
    stringify({
      repos: ["service"],
      extensions: {
        actions: Object.fromEntries(
          Object.entries(stages).map(([name, argv]) => [name, { purpose: "verify", argv }]),
        ),
        stages: Object.fromEntries(Object.keys(stages).map((name) => [name, { action: name }])),
        verification: { stages: Object.keys(stages) },
      },
    }),
  );
}
test("complete verification counts for readiness and a failing command supersedes a pass", () => {
  writeFileSync(join(f.repo, "app.ts"), "export const answer = 42;");
  writeFileSync(
    join(f.repo, "app.test.ts"),
    'import {test, expect} from "bun:test";test("answer",()=>expect(process.env.TEST_FAILURE).toBeUndefined());',
  );
  f.git("add", ".");
  f.git("commit", "-m", "verification suite");
  const docs = join(f.root, ".workbench/specs/task");
  mkdirSync(docs, { recursive: true });
  for (const file of ["ssot", "tech-spec", "test-spec"])
    writeFileSync(
      join(docs, file + ".md"),
      file === "ssot" ? file + "\n\n## Assumptions & Missing Inputs\n- NONE\n" : file,
    );
  const freeze = f.ledger.freezeSpec({ task_id: "task" });
  const head = f.git("rev-parse", "HEAD");
  const ready = () => f.ledger.checkPushReadiness({ task_id: "task", repo: "service", head_sha: head }).ready;
  expect(verify("test", "bun", "test").exitCode).toBe(0);
  expect(verify("build", "bun", "build", "app.ts").exitCode).toBe(0);
  expect(f.evidence()[0]).toMatchObject({
    source: "tool",
    kind: "test",
    meta: { review_task_id: "task", review_floor_seq: freeze.spec.evidence_floor_seq.review, exit_code: 0 },
  });
  nativeReview(f.ledger, "task", { repo: "service", branch: "feature", base: f.head, head });
  configure({ suite: ["bun", "test"] });
  expect(ready()).toBe(false);
  expect(f.cli("verify", []).exitCode).toBe(0);
  expect(ready()).toBe(true);
  expect(f.cli("verify", ["--kind", "test", "--", "bun", "test"], { TEST_FAILURE: "yes" }).exitCode).toBe(1);
  expect(f.evidence().at(-1)).toMatchObject({ status: "fail", meta: { exit_code: 1 } });
  expect(ready()).toBe(false);
});
test("rejects dirty trees, changed HEAD, post-check edits and skipped phases", () => {
  expect(f.cli("verify", ["--mode", "all"]).exitCode).toBe(1);
  const tracked = join(f.repo, "code.txt");
  const original = readFileSync(tracked);
  const scenario = "edit.test.ts";
  writeFileSync(
    join(f.repo, scenario),
    'import {test} from "bun:test"; test("edit",async()=>{await Bun.write("code.txt","changed")});',
  );
  f.git("add", "--", scenario);
  f.git("commit", "-m", "mutation fixture");
  const head = f.git("rev-parse", "HEAD");
  expect(verify("test", "bun", "test").exitCode).toBe(1);
  expect(f.git("rev-parse", "HEAD")).toBe(head);
  expect(readFileSync(tracked, "utf8")).toBe("changed");
  expect(verify("test", "bun", "test").exitCode).toBe(1);
  expect(f.evidence()).toEqual([]);
  writeFileSync(tracked, original);
  writeFileSync(
    join(f.repo, scenario),
    'import {test} from "bun:test"; test("commit",()=>{Bun.spawnSync(["git","commit","--allow-empty","-m","changed"])});',
  );
  f.git("commit", "-am", "HEAD movement fixture");
  const pinned = f.git("rev-parse", "HEAD");
  expect(verify("test", "bun", "test").exitCode).toBe(1);
  expect(f.git("rev-parse", "HEAD")).not.toBe(pinned);
  expect(f.evidence()).toEqual([]);
});
test("verification rejects committed frozen-test drift", () => {
  const docs = join(f.root, ".workbench/specs/task");
  mkdirSync(docs, { recursive: true });
  for (const file of ["ssot", "tech-spec", "test-spec"])
    writeFileSync(
      join(docs, file + ".md"),
      file === "ssot" ? file + "\n\n## Assumptions & Missing Inputs\n- NONE\n" : file,
    );
  f.ledger.freezeSpec({ task_id: "task", locked_test_globs: ["code.txt"] });
  writeFileSync(join(f.repo, "code.txt"), "changed");
  f.git("commit", "-am", "changed contract");
  expect(verify("test", "bun", "test").exitCode).toBe(1);
  expect(f.evidence()).toEqual([]);
});

test("configured stages preserve raw output bytes at the attached worktree", () => {
  const linked = join(f.root, "feature-linked");
  f.git("switch", "-c", "other");
  f.git("worktree", "add", linked, "feature");
  writeFileSync(
    join(linked, "package.json"),
    JSON.stringify({ scripts: { check: "tsc", test: "bun test" } }),
  );
  writeFileSync(join(linked, "tsconfig.json"), JSON.stringify({ files: ["app.ts"] }));
  writeFileSync(join(linked, "app.ts"), "export const value = 1;");
  writeFileSync(join(linked, "bunfig.toml"), "");
  writeFileSync(
    join(linked, "app.test.ts"),
    'import {test,expect} from "bun:test"; test("value", () => expect(1).toBe(1));',
  );
  const tsc = join(linked, "node_modules/.bin/tsc");
  mkdirSync(join(linked, "node_modules/.bin"), { recursive: true });
  writeFileSync(tsc, "#!/usr/bin/env bun\nprocess.stdout.write(Uint8Array.of(255));\n", { mode: 0o755 });
  writeFileSync(join(linked, ".gitignore"), "node_modules/\n");
  f.git("-C", linked, "add", ".");
  f.git("-C", linked, "commit", "-m", "checks");
  configure({ compile: ["bun", "run", "--silent", "check"], suite: ["bun", "test"] });
  const docs = join(f.root, ".workbench/specs/task");
  mkdirSync(docs, { recursive: true });
  for (const name of ["ssot", "tech-spec", "test-spec"])
    writeFileSync(
      join(docs, name + ".md"),
      name === "ssot"
        ? "Verify the linked checkout." + "\n\n## Assumptions & Missing Inputs\n- NONE\n"
        : "Verify the linked checkout.",
    );
  f.ledger.freezeSpec({ task_id: "task" });
  const r = f.cli("verify", ["--task", "task", "--repo", "service", "--mode", "all"]);
  expect(r.exitCode, r.stderr.toString() + r.stdout.toString()).toBe(0);
  const receipt = f.evidence().at(-1);
  expect(receipt).toMatchObject({ kind: "verify", status: "pass", meta: { environment: "worktree" } });
  expect(receipt.meta.stages.map((stage: { stage: string }) => stage.stage)).toEqual(["compile", "suite"]);
  expect(receipt.meta.stages[0].output_sha256).toBe(
    new Bun.CryptoHasher("sha256").update(Uint8Array.of(255)).digest("hex"),
  );
});

test("explicit command digests use the original stdout and stderr bytes", () => {
  writeFileSync(join(f.repo, "Makefile"), "check:\n\t@printf '\\377'; printf '\\376' >&2\n");
  f.git("add", ".");
  f.git("commit", "-m", "check output");
  expect(verify("build", "make", "-C", ".", "check").exitCode).toBe(0);
  expect(f.evidence()[0]).toMatchObject({ kind: "build", status: "pass" });
  const result = verify("build", "make", "check");
  expect(result.exitCode).toBe(0);
  expect(f.evidence().at(-1).meta.output_sha256).toBe(
    new Bun.CryptoHasher("sha256").update(Uint8Array.of(255, 254)).digest("hex"),
  );
});

test("named package scripts execute and a passing suite may mention 0 tests", () => {
  writeFileSync(
    join(f.repo, "suite.test.ts"),
    'import {test} from "bun:test"; test("0 tests failed out of 12",()=>{});',
  );
  writeFileSync(join(f.repo, "app.ts"), "export const docs = 1;");
  writeFileSync(
    join(f.repo, "package.json"),
    JSON.stringify({
      scripts: { test: "bun test", testIntegration: "bun test", buildDocs: "bun build app.ts" },
    }),
  );
  f.git("add", ".");
  f.git("commit", "-m", "named scripts");
  expect(verify("test", "bun", "run", "testIntegration").exitCode).toBe(0);
  expect(verify("build", "bun", "run", "buildDocs").exitCode).toBe(0);
  expect(verify("test", "bun", "run", "test").exitCode).toBe(0);
  expect(f.evidence().map((e) => e.kind)).toEqual(["test", "build", "test"]);
});

test("verbose mypy lint executes the runner", () => {
  const mypy = join(f.root, "mypy");
  writeFileSync(mypy, '#!/bin/sh\n[ "$1" = "-v" ] && [ -f "$2" ]\n', { mode: 0o755 });
  expect(verify("lint", mypy, "-v", "code.txt").exitCode).toBe(0);
  expect(f.evidence()[0].kind).toBe("lint");
});

test("complete and targeted verification run the declared test script", () => {
  writeFileSync(join(f.repo, "package.json"), JSON.stringify({ scripts: { test: "exit 1" } }));
  f.git("add", "--", "package.json");
  f.git("commit", "-m", "declared tests");
  configure({ suite: ["bun", "run", "test"] });
  const docs = join(f.root, ".workbench/specs/task");
  mkdirSync(docs, { recursive: true });
  for (const name of ["ssot", "tech-spec", "test-spec"])
    writeFileSync(
      join(docs, name + ".md"),
      name === "ssot"
        ? "Check the declared test script." + "\n\n## Assumptions & Missing Inputs\n- NONE\n"
        : "Check the declared test script.",
    );
  f.ledger.freezeSpec({ task_id: "task" });
  for (const args of [[], ["--kind", "test", "--", "bun", "run", "test"]]) {
    expect(f.cli("verify", args).exitCode).toBe(1);
  }
  expect(f.evidence().map((e) => e.status)).toEqual(["fail", "fail"]);
});
