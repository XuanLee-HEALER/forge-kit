import { expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "yaml";
import { kit, sandbox } from "../helpers/sandbox";

type Step = {
  name?: string;
  id?: string;
  uses?: string;
  run?: string;
  with?: Record<string, unknown>;
  if?: string;
  "continue-on-error"?: boolean;
};
type Job = {
  "runs-on"?: string;
  steps?: Step[];
  needs?: string;
  uses?: string;
  with?: Record<string, unknown>;
  permissions?: Record<string, string>;
};
type Workflow = { on: Record<string, unknown>; jobs: Record<string, Job> };
const workflow = (name: string): Workflow =>
  parse(readFileSync(join(kit, ".github/workflows", name + ".yml"), "utf8"));
const action = (name: string): Step[] =>
  parse(readFileSync(join(kit, ".github/actions", name, "action.yml"), "utf8")).runs.steps;
const runs = (steps: Step[]) => steps.flatMap((step) => (step.run ? [step.run.trim()] : []));
const uses = (steps: Step[], prefix: string) => steps.find((step) => step.uses?.startsWith(prefix));
function assertSuccessGates(steps: Step[]) {
  for (const step of steps) {
    expect(step["continue-on-error"]).not.toBe(true);
    expect(step.if ?? "").not.toMatch(/always\(|failure\(|cancelled\(/);
  }
}

test("W01 CI checks, full tests with public historical preparation, and complete macOS build", () => {
  const ci = workflow("ci");
  expect(ci.on).toEqual({ push: { branches: ["main"] }, pull_request: null, workflow_dispatch: null });
  expect(Object.keys(ci.jobs).sort()).toEqual(["build-and-smoke", "check", "test"]);
  for (const job of Object.values(ci.jobs)) {
    expect(job["runs-on"]).toBe("macos-latest");
    assertSuccessGates(job.steps!);
  }
  expect(runs(ci.jobs.check.steps!)).toEqual(["just --list", "just setup", "just check"]);
  const testSteps = ci.jobs.test.steps!;
  expect(uses(testSteps, "actions/checkout@")?.with?.["fetch-depth"]).toBe(0);
  expect(uses(testSteps, "./.github/actions/prepare-tests")).toBeDefined();
  expect(runs(testSteps)).toEqual(["just setup", "bun scripts/test-with-historical-fixtures.ts"]);
  const dependencies = action("prepare-tests");
  expect(runs(dependencies).join("\n")).toMatch(/FORGE_BROWSER_EXECUTABLE=/);
  expect(uses(dependencies, "actions/cache@")?.with?.path).toContain(".workbench/fixtures/historical");
  expect(uses(dependencies, "actions/cache@")?.with?.key).toContain("bun.lock");
  const tools = action("setup-tools");
  expect(uses(tools, "oven-sh/setup-bun@")?.with?.["bun-version"]).toBe("1.4.4");
  for (const binary of ["mdbook", "mdbook-mermaid"]) {
    expect(runs(tools).join("\n")).toMatch(
      new RegExp(`download "https://github.com/[^"]+${binary}[^"]+\\.tar\\.gz" ${binary}`),
    );
  }
  expect(runs(ci.jobs["build-and-smoke"].steps!)).toEqual([
    "just setup",
    "just build",
    "just package",
    "just smoke-portable",
  ]);
});

test("W02 release checks real tag and version before all gates and verifies four assets before publishing", () => {
  const release = workflow("release");
  expect(release.on.push).toEqual({ tags: ["v*.*.*"] });
  expect(release.on.workflow_dispatch).toMatchObject({ inputs: { tag: { required: true } } });
  const job = release.jobs.release;
  expect(job["runs-on"]).toBe("macos-latest");
  const steps = job.steps!;
  assertSuccessGates(steps);
  expect(uses(steps, "actions/checkout@")?.with).toMatchObject({
    ref: "refs/tags/${{ inputs.tag || github.ref_name }}",
    "fetch-depth": 0,
  });
  expect(uses(steps, "./.github/actions/prepare-tests")).toBeDefined();
  const commands = runs(steps);
  expect(commands.slice(3, -1)).toEqual([
    "just check",
    "bun scripts/test-with-historical-fixtures.ts",
    "just build",
    "just package",
    "just smoke-portable",
  ]);
  const verifyTag = steps.find((step) => step.name === "Verify release tag")!.run!;
  const verifyVersion = steps.find((step) => step.name === "Verify release version")!.run!;
  const publish = commands.at(-1)!;
  const s = sandbox();
  try {
    s.git(s.work, "init", "-q");
    s.git(
      s.work,
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "commit",
      "--allow-empty",
      "-m",
      "first",
    );
    s.git(s.work, "tag", "v0.13.9");
    s.git(
      s.work,
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "commit",
      "--allow-empty",
      "-m",
      "second",
    );
    const shell = (script: string) => s.run(["bash", "-euo", "pipefail", "-c", script]);
    s.env.GITHUB_OUTPUT = join(s.root, "outputs");
    s.env.RELEASE_TAG = "v0.13.9";
    expect(shell(verifyTag).code).not.toBe(0);
    s.git(s.work, "checkout", "--detach", "v0.13.9");
    expect(shell(verifyTag).code).toBe(0);
    s.env.RELEASE_TAG = "v0.0.1";
    expect(shell(verifyTag).code).not.toBe(0);
    s.privateFile("scripts/check-version.ts", 'console.log("0.13.9");');
    const mismatch = shell(verifyVersion);
    expect(mismatch.code, JSON.stringify(mismatch)).not.toBe(0);
    s.env.RELEASE_TAG = "v0.13.9";
    expect(shell(verifyVersion).code).toBe(0);

    const marker = join(s.root, "gh-called");
    s.env.GH_CALLED = marker;
    const gh = s.privateFile("../bin/gh", '#!/bin/sh\nprintf "%s\\n" "$@" > "$GH_CALLED"\n');
    chmodSync(gh, 0o755);
    mkdirSync(join(s.work, "dist-release"));
    const archive = "forge-kit-v0.13.9-darwin.tar.gz";
    s.privateFile("dist-release/" + archive, "fixture archive");
    const digest = s.ok(["shasum", "-a", "256", archive], join(s.work, "dist-release"));
    s.privateFile("dist-release/" + archive + ".sha256", digest);
    s.privateFile("dist-release/SHA256SUMS.txt", digest);
    s.privateFile("scripts/install.sh", "fixture installer");
    expect(shell(publish).code).not.toBe(0);
    expect(existsSync(marker)).toBe(false);
    s.privateFile("dist-release/install.sh", "fixture installer");
    expect(shell(publish).code).toBe(0);
    expect(readFileSync(marker, "utf8").trim().split("\n")).toEqual([
      "release",
      "create",
      "v0.13.9",
      "--verify-tag",
      "--notes-file",
      expect.any(String),
      archive,
      archive + ".sha256",
      "SHA256SUMS.txt",
      "install.sh",
    ]);
    expect(publish).toContain(
      "curl -fsSL https://github.com/XuanLee-HEALER/forge-kit/releases/latest/download/install.sh | bash",
    );
    expect(publish).toContain("shasum -a 256 -c SHA256SUMS.txt");
  } finally {
    s.cleanup();
  }
});

test("W03 Pages deployment chains the built Book to configured Pages and the release job", () => {
  const docs = workflow("docs");
  expect(docs.on).toMatchObject({
    push: { branches: ["main"], paths: ["docs/**", ".github/workflows/docs.yml"] },
    release: { types: ["published"] },
    workflow_dispatch: null,
    workflow_call: { inputs: { ref: { required: true } } },
  });
  const steps = docs.jobs.deploy.steps!;
  assertSuccessGates(steps);
  expect(steps.flatMap((step) => step.uses ?? step.run ?? [])).toEqual([
    expect.stringMatching(/^actions\/checkout@/),
    "./.github/actions/setup-tools",
    expect.stringMatching(/^actions\/configure-pages@/),
    "just docs-build",
    expect.stringMatching(/^actions\/upload-pages-artifact@/),
    expect.stringMatching(/^actions\/deploy-pages@/),
  ]);
  expect(uses(steps, "actions/upload-pages-artifact@")?.with?.path).toBe("docs/book");
  expect(workflow("release").jobs.docs).toMatchObject({
    needs: "release",
    uses: "./.github/workflows/docs.yml",
    with: { ref: "refs/tags/${{ needs.release.outputs.tag }}" },
    permissions: { pages: "write", "id-token": "write" },
  });
});
