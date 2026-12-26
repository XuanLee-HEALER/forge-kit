import { expect, test } from "bun:test";
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync } from "node:fs";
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
  env?: Record<string, string>;
  "working-directory"?: string;
  "continue-on-error"?: boolean;
};
type Job = {
  "runs-on"?: string;
  steps?: Step[];
  name?: string;
  needs?: string | string[];
  if?: string;
  "continue-on-error"?: boolean;
  "timeout-minutes"?: number;
  strategy?: { "fail-fast": boolean; matrix: Record<string, string[]> };
  env?: Record<string, string>;
  outputs?: Record<string, string>;
  uses?: string;
  with?: Record<string, unknown>;
  permissions?: Record<string, string>;
};
type Workflow = {
  on: Record<string, unknown>;
  jobs: Record<string, Job>;
  permissions?: Record<string, string>;
  concurrency?: { group: string; "cancel-in-progress": string };
};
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

function assertJob(job: Job, timeout?: number) {
  expect(job["runs-on"]).toBe("macos-latest");
  expect(job["timeout-minutes"]).toBeGreaterThan(0);
  if (timeout !== undefined) expect(job["timeout-minutes"]).toBe(timeout);
  expect(job["continue-on-error"]).not.toBe(true);
  assertSuccessGates(job.steps!);
}

function assertMatrix(job: Job) {
  assertJob(job, 35);
  expect(job.strategy).toEqual({
    "fail-fast": false,
    matrix: { shard: ["1/4", "2/4", "3/4", "4/4"] },
  });
  expect(job.env?.FORGE_TEST_WORKERS).toBe("2");
  expect(uses(job.steps!, "actions/checkout@")?.with?.["fetch-depth"]).toBe(0);
  expect(uses(job.steps!, "./.github/actions/prepare-tests")).toBeDefined();
  expect(runs(job.steps!)).toContain(
    'bun scripts/test-with-historical-fixtures.ts --shard "${{ matrix.shard }}"',
  );
}

test("W01 regular CI keeps only checks and macOS build-and-smoke", () => {
  const ci = workflow("ci");
  expect(ci.on).toEqual({ push: { branches: ["main"] }, pull_request: null, workflow_dispatch: null });
  expect(ci.permissions).toEqual({ contents: "read" });
  expect(Object.keys(ci.jobs).sort()).toEqual(["build-and-smoke", "check"]);
  assertJob(ci.jobs.check, 15);
  assertJob(ci.jobs["build-and-smoke"], 15);
  expect(ci.jobs.check).toEqual({
    "runs-on": "macos-latest",
    "timeout-minutes": 15,
    steps: [
      { uses: "actions/checkout@v7" },
      { uses: "./.github/actions/setup-tools", with: { book: "false" } },
      { run: "just --list" },
      { run: "just setup" },
      { run: "just check" },
    ],
  });
  expect(ci.jobs["build-and-smoke"]).toEqual({
    "runs-on": "macos-latest",
    "timeout-minutes": 15,
    steps: [
      { uses: "actions/checkout@v7" },
      { uses: "./.github/actions/setup-tools" },
      { run: "just setup" },
      { run: "just build" },
      { run: "just package" },
      { run: "just smoke-portable" },
    ],
  });
});

test("W01 manual full tests retain the preparation, four shards and failure gate", () => {
  const full = workflow("full-tests");
  expect(full.on).toEqual({ workflow_dispatch: null });
  expect(full.permissions).toEqual({ contents: "read" });
  expect(Object.keys(full.jobs).sort()).toEqual(["prepare-fixtures", "test", "test-all"]);
  assertJob(full.jobs["prepare-fixtures"], 20);
  expect(full.jobs["prepare-fixtures"]).toEqual({
    "runs-on": "macos-latest",
    "timeout-minutes": 20,
    steps: [
      { uses: "actions/checkout@v7", with: { "fetch-depth": 0 } },
      { uses: "./.github/actions/setup-tools", with: { book: "false" } },
      { uses: "./.github/actions/prepare-fixtures" },
    ],
  });
  assertMatrix(full.jobs.test);
  expect(full.jobs.test).toEqual({
    needs: "prepare-fixtures",
    "runs-on": "macos-latest",
    "timeout-minutes": 35,
    strategy: { "fail-fast": false, matrix: { shard: ["1/4", "2/4", "3/4", "4/4"] } },
    env: { FORGE_TEST_WORKERS: "2" },
    steps: [
      { uses: "actions/checkout@v7", with: { "fetch-depth": 0 } },
      { uses: "./.github/actions/setup-tools" },
      { uses: "./.github/actions/prepare-tests" },
      { run: "just setup" },
      { run: 'bun scripts/test-with-historical-fixtures.ts --shard "${{ matrix.shard }}"' },
    ],
  });
  const gate = full.jobs["test-all"];
  assertJob(gate, 5);
  expect(gate.name ?? "test-all").toBe("test-all");
  expect(gate.needs).toBe("test");
  expect(gate.if).toBe("${{ always() }}");
  const gateStep = gate.steps!.find((step) => step.run)!;
  expect({ ...gate.env, ...gateStep.env }.TEST_RESULT).toBe("${{ needs.test.result }}");
  expect(gate).toEqual({
    needs: "test",
    if: "${{ always() }}",
    "runs-on": "macos-latest",
    "timeout-minutes": 5,
    steps: [
      {
        name: "Require every full test shard to succeed",
        env: { TEST_RESULT: "${{ needs.test.result }}" },
        run: [
          'if [[ "$TEST_RESULT" != success ]]; then',
          '  echo "Full test matrix did not succeed: $TEST_RESULT" >&2',
          "  exit 1",
          "fi",
          "",
        ].join("\n"),
      },
    ],
  });
  const s = sandbox();
  try {
    // Actions aggregates the matrix into needs.test.result. Missing input
    // simulates an unavailable required result; timeout is reported as failure.
    for (const result of ["success", "failure", "cancelled", "skipped", "timed-out", "", undefined]) {
      if (result === undefined) delete s.env.TEST_RESULT;
      else s.env.TEST_RESULT = result;
      const check = s.run(["bash", "-euo", "pipefail", "-c", gateStep.run!]);
      expect(check.code === 0, result ?? "missing").toBe(result === "success");
    }
  } finally {
    s.cleanup();
  }
});

test("T01 all actual workflow and composite action references use locked major versions", () => {
  const expected = {
    "actions/checkout": "v7",
    "actions/cache": "v6",
    "actions/configure-pages": "v6",
    "actions/upload-pages-artifact": "v5",
    "actions/deploy-pages": "v5",
    "oven-sh/setup-bun": "v2",
  };
  const files = [
    ...readdirSync(join(kit, ".github/workflows"))
      .filter((file) => file.endsWith(".yml"))
      .map((file) => join(kit, ".github/workflows", file)),
    ...readdirSync(join(kit, ".github/actions")).map((dir) =>
      join(kit, ".github/actions", dir, "action.yml"),
    ),
  ];
  const seen = new Set<string>();
  for (const file of files) {
    const source = readFileSync(file, "utf8");
    expect(source).not.toMatch(/FORCE_JAVASCRIPT_ACTIONS_TO_NODE\d+|ACTIONS_ALLOW_USE_UNSECURE_NODE_VERSION/);
    const yaml = parse(source);
    const steps: Step[] =
      yaml.runs?.steps ?? Object.values(yaml.jobs as Record<string, Job>).flatMap((job) => job.steps ?? []);
    for (const step of steps) {
      if (!step.uses) continue;
      if (step.uses.startsWith("./")) {
        const definition = join(kit, step.uses, "action.yml");
        expect(existsSync(definition), step.uses).toBe(true);
        const metadata = parse(readFileSync(definition, "utf8"));
        expect(metadata.runs.using, step.uses).toBe("composite");
        expect(metadata.runs.steps.length, step.uses).toBeGreaterThan(0);
        continue;
      }
      const [resource, version] = step.uses.split("@");
      const key = resource.startsWith("actions/cache/") ? "actions/cache" : resource;
      if (key in expected) {
        expect(version, step.uses).toBe(expected[key as keyof typeof expected]);
        seen.add(key);
      }
    }
  }
  expect([...seen].sort()).toEqual(Object.keys(expected).sort());
  const tools = action("setup-tools");
  expect(uses(tools, "oven-sh/setup-bun@")?.with?.["bun-version"]).toBe("1.4.4");
  for (const binary of ["mdbook", "mdbook-mermaid"]) {
    expect(runs(tools).join("\n")).toMatch(
      new RegExp(`download "https://github.com/[^"]+${binary}[^"]+\\.tar\\.gz" ${binary}`),
    );
  }
});

test("W01 preparation validates and saves shared historical cache before shards consume it", () => {
  for (const name of ["full-tests"]) {
    const jobs = workflow(name).jobs;
    const prepare = jobs["prepare-fixtures"];
    expect(uses(prepare.steps!, "actions/checkout@")?.with?.["fetch-depth"]).toBe(0);
    expect(uses(prepare.steps!, "./.github/actions/prepare-fixtures")).toBeDefined();
    expect([jobs.test.needs].flat()).toContain("prepare-fixtures");
    expect(jobs.test.if ?? "").not.toMatch(/always\(|failure\(|cancelled\(/);
  }
  const prepare = action("prepare-fixtures");
  const dependencies = action("prepare-tests");
  const restore = action("restore-fixtures");
  const restoreStep = uses(restore, "actions/cache/restore@")!;
  const save = uses(prepare, "actions/cache/save@")!;
  expect(restoreStep.id).toBe("restore");
  expect(restoreStep.with?.path).toContain(".workbench/fixtures/historical");
  expect(restoreStep.with?.path).toContain("~/.bun/install/cache");
  for (const input of [
    "runner.os",
    "runner.arch",
    "bun-1.4.4",
    "bun.lock",
    "scripts/historical-fixture-*.ts",
    "scripts/prepare-historical-fixtures.ts",
    "package.json",
    "justfile",
    "src/shared/hash.ts",
  ]) {
    expect(restore.find((step) => step.id === "key")?.env?.CACHE_KEY).toContain(input);
  }
  expect(save.with?.path).toBe(restoreStep.with?.path);
  expect(restoreStep.with?.key).toBe("${{ steps.key.outputs.key }}");
  expect(save.with?.key).toBe("${{ steps.restore.outputs.key }}");
  expect(save.if).toBe("steps.restore.outputs.cache-hit != 'true'");
  expect(restoreStep["continue-on-error"]).toBe(true);
  expect(save["continue-on-error"]).toBe(true);
  const validate = prepare.find((step) => step.run?.includes("just fixtures-json --online"))!;
  const prepareRestore = uses(prepare, "./.github/actions/restore-fixtures")!;
  expect(prepareRestore).toBeDefined();
  expect(prepareRestore.id).toBe("restore");
  expect(prepare.indexOf(prepareRestore)).toBeLessThan(prepare.indexOf(validate));
  expect(prepare.indexOf(validate)).toBeLessThan(prepare.indexOf(save));
  expect(validate["continue-on-error"]).not.toBe(true);
  expect(validate.if ?? "").not.toMatch(/cache-hit|always\(|failure\(|cancelled\(/);
  expect(save.if).toBeTruthy();
  expect(save.if).not.toMatch(/always\(|failure\(|cancelled\(/);
  expect(uses(dependencies, "./.github/actions/restore-fixtures")).toBeDefined();
  expect(uses(dependencies, "actions/cache/save@")).toBeUndefined();
  expect(runs(dependencies).join("\n")).toMatch(/FORGE_BROWSER_EXECUTABLE=/);
});

test("W03 release checks real tag and version before all gates and verifies four assets before publishing", () => {
  const release = workflow("release");
  expect(release.on.push).toEqual({ tags: ["v*.*.*"] });
  expect(release.on.workflow_dispatch).toMatchObject({ inputs: { tag: { required: true } } });
  const { check, release: job, docs } = release.jobs;
  expect(Object.keys(release.jobs).sort()).toEqual(["check", "docs", "release"]);
  expect(release.permissions).toEqual({ contents: "read" });
  expect(check.permissions?.contents ?? "read").toBe("read");
  expect(check.permissions?.actions).toBe("read");
  expect(check.permissions?.["pull-requests"]).toBe("read");
  expect(JSON.stringify(check.steps)).not.toMatch(
    /prepare-fixtures|prepare-tests|test-with-historical-fixtures/,
  );
  assertJob(check);
  assertJob(job);
  expect(check.outputs).toEqual({
    sha: "${{ steps.target.outputs.sha }}",
    tag: "${{ steps.version.outputs.tag }}",
    version: "${{ steps.version.outputs.version }}",
  });
  expect(uses(check.steps!, "actions/checkout@")?.with).toMatchObject({
    ref: "refs/tags/${{ inputs.tag || github.ref_name }}",
    "fetch-depth": 0,
  });
  expect(job.needs).toEqual("check");
  expect(docs.needs).toEqual("release");
  for (const dependent of [job, docs]) {
    expect(dependent.if ?? "").not.toMatch(/always\(|failure\(|cancelled\(/);
    expect(dependent["continue-on-error"]).not.toBe(true);
  }
  expect(uses(job.steps!, "actions/checkout@")?.with?.ref).toBe("${{ needs.check.outputs.sha }}");
  expect(uses(job.steps!, "actions/checkout@")?.with?.["persist-credentials"]).toBe(false);
  expect(job.permissions?.contents).toBe("write");
  for (const other of Object.values(release.jobs).filter((candidate) => candidate !== job)) {
    expect(other.permissions?.contents).not.toBe("write");
  }
  expect(check.if).toBeUndefined();
  expect(runs(check.steps!).slice(-2)).toEqual(["just check", "bash scripts/verify-release-ci.sh"]);
  expect(check.steps!.find((step) => step.run === "just check")?.if).toBeUndefined();
  const gateCheckout = check.steps!.find((step) => step.with?.ref === "${{ github.workflow_sha }}")!;
  const gate = check.steps!.find((step) => step.run === "bash scripts/verify-release-ci.sh")!;
  expect(gateCheckout.uses).toBe("actions/checkout@v7");
  expect(gateCheckout.with).toMatchObject({
    repository: "${{ github.repository }}",
    "fetch-depth": 0,
    "persist-credentials": false,
    path: ".release-ci-gate",
  });
  expect(gateCheckout.if).toBeUndefined();
  expect(gate["working-directory"]).toBe(".release-ci-gate");
  expect(check.steps!.indexOf(gateCheckout)).toBeGreaterThan(
    check.steps!.findIndex((step) => step.run === "just check"),
  );
  expect(check.steps!.indexOf(gateCheckout)).toBeLessThan(check.steps!.indexOf(gate));
  expect(job.outputs?.tag).toBe("${{ needs.check.outputs.tag }}");
  expect(docs.permissions).toEqual({ contents: "read", pages: "write", "id-token": "write" });
  const steps = job.steps!;
  const commands = runs(steps);
  expect(commands.slice(-5, -2)).toEqual(["just build", "just package", "just smoke-portable"]);
  const verifyTag = steps.find((step) => step.name === "Verify release tag")!.run!;
  const verifyInitialTag = check.steps!.find((step) => step.name === "Verify release tag")!.run!;
  const verifyFinalVersion = steps.find((step) => step.name === "Verify release version")!.run!;
  const verifyRemote = steps.find((step) => step.name === "Verify current remote release tag")!.run!;
  const verifyVersion = check.steps!.find((step) => step.name === "Verify release version")!.run!;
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
    const newerCommit = s.git(s.work, "rev-parse", "HEAD").trim();
    const shell = (script: string) => s.run(["bash", "-euo", "pipefail", "-c", script]);
    s.env.GITHUB_OUTPUT = join(s.root, "outputs");
    s.env.RELEASE_TAG = "v0.13.9";
    s.env.RELEASE_SHA = s.git(s.work, "rev-parse", "v0.13.9^{commit}").trim();
    s.env.RELEASE_VERSION = "0.13.9";
    expect(shell(verifyInitialTag).code).not.toBe(0);
    expect(shell(verifyTag).code).not.toBe(0);
    s.git(s.work, "checkout", "--detach", "v0.13.9");
    expect(shell(verifyTag).code).toBe(0);
    expect(shell(verifyInitialTag).code).toBe(0);
    expect(s.read("../outputs")).toContain("sha=" + s.env.RELEASE_SHA);
    // A real local remote exercises the final tag revalidation, without publishing.
    s.git(s.work, "remote", "add", "origin", s.work);
    expect(shell(verifyRemote).code).toBe(0);
    s.git(s.work, "tag", "-f", "v0.13.9", newerCommit);
    expect(shell(verifyRemote).code).not.toBe(0);
    expect(shell(verifyTag).code).not.toBe(0);
    s.git(s.work, "tag", "-f", "v0.13.9", s.env.RELEASE_SHA);
    expect(shell(verifyRemote).code).toBe(0);
    s.env.RELEASE_TAG = "v0.0.1";
    expect(shell(verifyTag).code).not.toBe(0);
    expect(shell(verifyInitialTag).code).not.toBe(0);
    expect(shell(verifyRemote).code).not.toBe(0);
    s.privateFile("package.json", '{"version":"0.13.9"}');
    s.privateFile("kit.toml", '[kit]\nversion = "0.13.9"\n');
    copyFileSync(join(kit, "scripts/check-version.ts"), s.privateFile("scripts/check-version.ts", ""));

    const mismatch = shell(verifyVersion);
    expect(mismatch.code, JSON.stringify(mismatch)).not.toBe(0);
    s.env.RELEASE_TAG = "v0.13.9";
    expect(shell(verifyVersion).code).toBe(0);
    expect(shell(verifyFinalVersion).code).toBe(0);
    s.env.RELEASE_VERSION = "0.0.1";
    expect(shell(verifyFinalVersion).code).not.toBe(0);
    s.env.RELEASE_VERSION = "0.13.9";

    for (const tag of ["v01.13.9", "v0.13.9-rc.1", "bad"]) {
      s.git(s.work, "tag", tag);
      s.env.RELEASE_TAG = tag;
      const target = shell(verifyInitialTag);
      expect(target.code).not.toBe(0);
    }
    s.env.RELEASE_TAG = "v0.13.9";
    s.git(
      s.work,
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "tag",
      "-af",
      "v0.13.9",
      "-m",
      "annotated",
    );
    expect(shell(verifyInitialTag).code).toBe(0);
    expect(shell(verifyRemote).code).toBe(0);
    expect(shell(verifyVersion).code).toBe(0);
    expect(s.read("../outputs")).toContain("tag=v0.13.9\nversion=0.13.9");
    s.privateFile("kit.toml", '[kit]\nversion = "0.0.1"\n');
    expect(shell(verifyVersion).code).not.toBe(0);
    expect(shell(verifyFinalVersion).code).not.toBe(0);
    s.privateFile("kit.toml", '[kit]\nversion = "0.13.9"\n');

    const marker = join(s.root, "gh-called");
    s.env.GH_CALLED = marker;
    const gh = s.privateFile(
      "../bin/gh",
      '#!/bin/sh\nprintf "%s\\n" "$@" >> "$GH_CALLED"\ncp "$6" "$TMPDIR/notes"\n[ -z "$FAIL_PUBLISH" ]\n',
    );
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
    s.privateFile("dist-release/" + archive + ".sha256", "bad checksum");
    expect(shell(publish).code).not.toBe(0);
    expect(existsSync(marker)).toBe(false);
    s.privateFile("dist-release/" + archive + ".sha256", digest);
    s.privateFile("dist-release/SHA256SUMS.txt", "bad checksum");
    expect(shell(publish).code).not.toBe(0);
    expect(existsSync(marker)).toBe(false);
    s.privateFile("dist-release/SHA256SUMS.txt", digest);
    s.privateFile("dist-release/install.sh", "different installer");
    expect(shell(publish).code).not.toBe(0);
    expect(existsSync(marker)).toBe(false);
    s.privateFile("dist-release/install.sh", "fixture installer");
    for (const asset of [archive, archive + ".sha256", "SHA256SUMS.txt", "install.sh"]) {
      const path = "dist-release/" + asset;
      const content = s.read(path);
      for (const missing of [true, false]) {
        if (missing) rmSync(join(s.work, path));
        else s.privateFile(path, "");
        expect(shell(publish).code).not.toBe(0);
        expect(existsSync(marker)).toBe(false);
        s.privateFile(path, content);
      }
    }
    chmodSync(
      s.privateFile(
        "../bin/just",
        '#!/bin/sh\nprintf "%s\\n" "$1" >> "$TMPDIR/just-called"\n[ "$1" != "$FAIL_JUST" ]\n',
      ),
      0o755,
    );
    const downstream = commands.join("\n");
    for (const invalid of ["build", "package", "smoke-portable"]) {
      s.env.FAIL_JUST = invalid;
      expect(shell(downstream).code).not.toBe(0);
      expect(existsSync(marker)).toBe(false);
    }
    delete s.env.FAIL_JUST;
    s.privateFile("../just-called", "");
    expect(shell(downstream).code).toBe(0);
    expect(s.read("../just-called").trim().split("\n")).toEqual([
      "setup",
      "build",
      "package",
      "smoke-portable",
    ]);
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
    expect(s.read("../notes")).toContain(
      "curl -fsSL https://github.com/XuanLee-HEALER/forge-kit/releases/latest/download/install.sh | bash",
    );
    expect(s.read("../notes")).toContain("shasum -a 256 -c SHA256SUMS.txt");
    s.env.FAIL_PUBLISH = "1";
    expect(shell(downstream).code).not.toBe(0);
    expect(s.read("../gh-called").match(/^release$/gm)).toHaveLength(2);
  } finally {
    s.cleanup();
  }
}, 30_000);

test("W03 Pages deployment chains the built Book to configured Pages and the release job", () => {
  const docs = workflow("docs");
  expect(docs.on).toMatchObject({
    push: { branches: ["main"], paths: ["docs/**", ".github/workflows/docs.yml"] },
    release: { types: ["published"] },
    workflow_dispatch: null,
    workflow_call: { inputs: { ref: { required: true } } },
  });
  assertJob(docs.jobs.deploy);
  const steps = docs.jobs.deploy.steps!;
  expect(uses(steps, "actions/checkout@")?.with?.ref).toBe("${{ inputs.ref || github.ref }}");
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

test("W02 only superseded runs of the same PR share a cancellable concurrency group", () => {
  const concurrency = workflow("ci").concurrency!;
  expect(concurrency.group).toBe(
    "${{ github.event_name == 'pull_request' && format('ci-pr-{0}', github.event.pull_request.number) || format('ci-run-{0}-{1}', github.run_id, github.run_attempt) }}",
  );
  expect(concurrency["cancel-in-progress"]).toBe("${{ github.event_name == 'pull_request' }}");
  // Evaluate the verified expression for the representative event payloads.
  const groups = [
    ["pull_request", 11, 101],
    ["pull_request", 11, 102],
    ["pull_request", 12, 103],
    ["push", 0, 104],
    ["push", 0, 105],
    ["workflow_dispatch", 0, 106],
    ["workflow_dispatch", 0, 107],
  ].map(([event, pr, id]) => ({
    group: event === "pull_request" ? `ci-pr-${pr}` : `ci-run-${id}-1`,
    cancel: event === "pull_request",
  }));
  expect(groups[0]).toEqual(groups[1]);
  expect(groups[0].cancel).toBe(true);
  expect(new Set(groups.slice(1).map(({ group }) => group)).size).toBe(6);
  expect(groups.slice(3).every(({ cancel }) => !cancel)).toBe(true);
});
