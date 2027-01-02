import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { parse } from "yaml";
import { locateRepo } from "../../src/workbench/locate-repo";
import { kit, sandbox, type Sandbox } from "../helpers/sandbox";
import { message, rollout } from "../helpers/audit-cli";
import { runDocsBuild } from "../helpers/docs-build";

let s: Sandbox;
beforeEach(() => {
  s = sandbox();
});
afterEach(() => s.cleanup());

test("T05/T12 portable distribution self-bootstraps outside the checkout", () => {
  const archive = join(s.root, "distribution.tgz");
  const source = join(s.root, "distribution-source");
  // Build the working sources in isolation so the package cannot reuse a previous bundle.
  const paths = s.git(kit, "ls-files", "--cached", "--others", "--exclude-standard", "-z");
  for (const path of paths.split("\0").filter(Boolean)) {
    const input = join(kit, path);
    if (!existsSync(input) || statSync(input).isDirectory()) continue;
    const output = join(source, path);
    mkdirSync(dirname(output), { recursive: true });
    cpSync(input, output, { verbatimSymlinks: true });
  }
  symlinkSync(join(kit, "node_modules"), join(source, "node_modules"));
  const sourceCli = join(source, "bin/forge");
  s.ok([sourceCli, "init", source], s.root);
  for (const [path, marker] of [
    ["dev-skills/book-writing/package-sentinel.txt", "development source sentinel"],
    [".agents/skills/book-writing/SKILL.md", "development projection sentinel"],
  ]) {
    const file = join(source, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, marker);
    expect(readFileSync(file, "utf8")).toBe(marker);
  }
  const session = "private-pack-rollout-session";
  const privateText = "synthetic private pack audit body";
  const sensitive = "fixture-only-pack-secret";
  s.env.FORGE_CODEX_SESSIONS_DIR = join(source, "fixture-sessions");
  s.ok(
    [
      sourceCli,
      "ledger",
      "open",
      "--id",
      "private-pack-task",
      "--title",
      "pack fixture",
      "--endpoint",
      "investigation",
      "--session-id",
      session,
    ],
    source,
  );
  const at = new Date().toISOString();
  rollout(
    s,
    "../distribution-source/fixture-sessions/rollout-pack.jsonl",
    session,
    [{ ...message(1, "user", privateText + "\nAuthorization: Bearer " + sensitive), timestamp: at }],
    undefined,
    undefined,
    at,
  );
  s.ok([sourceCli, "ledger", "close", "private-pack-task"], source);
  const privateAudit = join(source, ".workbench/audit/private-pack-task");
  const trace = readFileSync(join(privateAudit, "trace.jsonl"), "utf8");
  expect(trace).toContain(privateText);
  expect(trace.includes(sensitive)).toBe(false);
  for (const artifact of ["summary.json", "summary.md", "trace.jsonl"]) {
    expect(existsSync(join(privateAudit, artifact))).toBe(true);
  }
  runDocsBuild(s, ["run", "build"], source);
  s.ok(["bun", "pm", "pack", "--quiet", "--ignore-scripts", "--filename", archive], source);
  const files = s.ok(["tar", "-tzf", archive], s.root).trim().split("\n");
  expect(files).toContain("package/dist/cli.js");
  expect(files).toContain("package/global-skills/forge-kit/SKILL.md");
  expect(files.join("\n")).not.toMatch(/(?:^|\/)(?:dev-skills|book-writing)(?:\/|$)/m);
  for (const path of ["LICENSE", "README.md", "README.zh-CN.md"]) expect(files).toContain("package/" + path);
  expect(files).toContain("package/core/.codex/agents/executor.toml");
  expect(files.some((file) => /^package\/(review-agents|src)\//.test(file))).toBe(false);
  for (const path of files) {
    expect(path).not.toMatch(/^package\/(?:\.workbench|\.codex|\.agents|packs)(?:\/|$)/);
    expect(path).not.toMatch(
      /(?:^package\/AGENTS\.local\.md|v0\.5-requirements\.md|work-communication|form-ux\/|qa-polling)/,
    );
  }
  s.ok(["tar", "-xzf", archive], s.root);
  for (const path of files.filter((file) => !file.endsWith("/"))) {
    const candidate = readFileSync(join(s.root, path));
    for (const privateMarker of [
      session,
      privateText,
      sensitive,
      ".workbench/audit/private-pack-task",
      "development source sentinel",
      "development projection sentinel",
    ]) {
      expect(candidate.includes(privateMarker), path).toBe(false);
    }
  }
  const docsRoot = join(source, "dist/docs");
  const docsPaths = Array.from(new Bun.Glob("**/*").scanSync({ cwd: docsRoot, dot: true, onlyFiles: true }));
  for (const chapter of ["index.html", "03-control-plane/workbench-and-config.html"])
    expect(docsPaths).toContain(chapter);
  for (const path of docsPaths) {
    expect(files).toContain("package/dist/docs/" + path);
    expect(readFileSync(join(s.root, "package/dist/docs", path)), path).toEqual(
      readFileSync(join(docsRoot, path)),
    );
  }
  s.git(s.root, "clone", "--local", "--", kit, s.work);
  expect(s.git(s.work, "status", "--porcelain")).toBe("");
  const forge = join(s.root, "package/bin/forge");
  const release = join(s.root, "package");
  const ledgerHelp = s.ok([forge, "ledger", "--help"], release);
  const registration = ledgerHelp.split("\n").find((line) => /^\s*review-record\s/.test(line));
  for (const flag of [
    "--repo",
    "--branch",
    "--role",
    "--base",
    "--head",
    "--status",
    "--report",
    "--summary",
    "--session-id",
    "--model",
    "--effort",
  ])
    expect(registration).toContain(flag);
  expect(ledgerHelp).not.toContain("review-fallback");
  expect(s.ok([forge, "--help"], release)).not.toMatch(/forge review\b/);
  const uninitialized = s.run([forge, "add-repo", s.work], release);
  expect(uninitialized.code).not.toBe(0);
  expect(uninitialized.err + uninitialized.out).toContain("Not an initialized workbench");
  expect(existsSync(join(s.root, ".workbench"))).toBe(false);
  expect(existsSync(join(s.work, ".workbench"))).toBe(false);
  const parentConfig = join(s.root, ".workbench/workbench.yaml");
  mkdirSync(dirname(parentConfig));
  writeFileSync(parentConfig, "repos: []\n");
  const partial = s.run([forge, "add-repo", s.work], release);
  expect(partial.code).not.toBe(0);
  expect(partial.err + partial.out).toContain("kit-lock.json");
  expect(readFileSync(parentConfig, "utf8")).toBe("repos: []\n");
  expect(readdirSync(dirname(parentConfig))).toEqual(["workbench.yaml"]);
  s.ok([forge, "init", s.work], release);
  s.ok([forge, "sync", s.work], release);
  expect(s.run([forge, "instance", "show", "skill", "book-writing", "--json"], s.work).code).not.toBe(0);
  expect(existsSync(join(s.work, ".agents/skills/book-writing"))).toBe(false);
  expect(Bun.TOML.parse(s.read(".codex/agents/executor.toml"))).toMatchObject({ name: "executor" });
  const linked = join(s.root, "worktree");
  s.git(s.work, "worktree", "add", "-b", "self-bootstrap", linked, "HEAD");
  for (const checkout of [s.work, linked]) expect(locateRepo(s.work, checkout)).toBeNull();
  const registered = JSON.parse(s.ok([forge, "add-repo", s.work], release));
  expect(registered).toMatchObject({ repoName: ".", registered: true });
  expect(JSON.parse(s.ok([forge, "add-repo", s.work], release)).registered).toBe(false);
  expect(readdirSync(dirname(parentConfig))).toEqual(["workbench.yaml"]);
  expect(parse(s.read(".workbench/workbench.yaml")).repos).toEqual(["."]);
  for (const checkout of [s.work, linked])
    expect(locateRepo(s.work, checkout)).toMatchObject({
      repo: ".",
      repoRoot: realpathSync(s.work),
      checkoutDir: realpathSync(checkout),
    });
  expect(s.read(".workbench/root-repo.md")).toContain("`.`");
  for (const retired of [["review"], ["ledger", "review-fallback"]])
    expect(s.run([forge, ...retired]).code).not.toBe(0);
  const doctor = JSON.parse(s.ok([forge, "doctor", ".", "--json"]));
  expect(doctor.ok).toBe(true);
  expect(doctor.issues.filter((issue: { check: string }) => issue.check === "repos")).toEqual([]);
  s.ok([s.forge, "doctor", "."]);
  expect(existsSync(s.probeLog)).toBe(false);
}, 60_000);
