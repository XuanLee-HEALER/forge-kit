import { afterAll, beforeAll, expect, test } from "bun:test";
import { join } from "node:path";
import { parse } from "yaml";
import {
  commitPolicyFixture,
  guidance,
  rules,
  sharedWorktreeFuse,
  subjectPattern,
} from "../helpers/commit-policy-fixture";

type Entry = { kind: string; id: string; value: unknown };

const f = commitPolicyFixture();
const { s } = f;
const list = [s.forge, "instance", "list", "--json"];
const show = (kind = "commit_policy") => [s.forge, "instance", "show", kind, "default", "--json"];

beforeAll(() => f.init(), 60_000);
afterAll(s.cleanup);

function doctor(fixture = f, code = 0) {
  const result = fixture.s.run([fixture.s.forge, "doctor", ".", "--json"]);
  expect(result.code, result.out + result.err).toBe(code);
  expect(result.err).toBe("");
  return JSON.parse(result.out);
}

function expectDiscovered(fixture: typeof f, value: Record<string, unknown>) {
  const entries: Entry[] = JSON.parse(fixture.s.ok([fixture.s.forge, "instance", "list", "--json"]));
  const policies = entries.filter(({ kind }) => kind === "commit_policy");
  expect(policies).toEqual([expect.objectContaining({ kind: "commit_policy", id: "default" })]);
  const shown = JSON.parse(
    fixture.s.ok([fixture.s.forge, "instance", "show", "commit_policy", "default", "--json"]),
  );
  expect(shown).toEqual(policies[0]);
  expect(shown.value).toMatchObject(value);
  expect(doctor(fixture).ok).toBe(true);
}

test("C1 an omitted commit policy keeps discovery, doctor and Guard compatible", () => {
  for (const extensions of [undefined, { optional_skips: ["pr_template"] }]) {
    f.configure(extensions);
    const entries: Entry[] = JSON.parse(s.ok(list));
    expect(entries.some(({ kind }) => kind === "commit_policy")).toBe(false);

    const absent = s.run(show());
    const baseline = s.run(show("pr_template"));
    expect(baseline.code).not.toBe(0);
    expect(absent).toEqual({ ...baseline, err: baseline.err.replaceAll("pr_template", "commit_policy") });

    const report = doctor();
    expect(report.ok).toBe(true);
    expect(JSON.stringify(report)).not.toContain("commit_policy");
    expect(s.ok([s.forge, "doctor", "."])).not.toContain("commit_policy");

    f.allow("git commit -m bad");
    expect(f.hook("git commit --amend --no-edit")).toBe(sharedWorktreeFuse);
  }
}, 30_000);

test("C2 valid configurations preserve rule values and expose a single default entry", () => {
  for (const policy of [
    { subject_pattern: subjectPattern },
    { repos: [], max_subject_length: 1 },
    { ...rules, max_subject_length: 500 },
  ]) {
    f.configurePolicy(policy);
    expectDiscovered(f, policy);
  }
}, 30_000);

test("C3 malformed configuration fails decoding through list, show and doctor", () => {
  const missingRule = /requires?[^\n]*subject_pattern[^\n]*max_subject_length|at least one|至少/i;
  const cases: [unknown, RegExp][] = [
    ["bad", /(?:object|mapping|map|对象|映射)/i],
    [{ ...rules, unexpected: true }, /unexpected/],
    [{}, missingRule],
    [{ guidance }, missingRule],
    [{ ...rules, repos: "app" }, /repos/],
    [{ ...rules, repos: [3] }, /repos/],
    [{ ...rules, repos: ["unknown"] }, /repos[^\n]*(?:unknown|registered|注册)/i],
    [{ ...rules, subject_pattern: true }, /subject_pattern/],
    [{ ...rules, subject_pattern: " \t" }, /subject_pattern/],
    [{ ...rules, subject_pattern: "[" }, /subject_pattern/],
    [{ ...rules, guidance: false }, /guidance/],
    ...["32", 0, -1, 1.5, 501].map((length): [unknown, RegExp] => [
      { ...rules, max_subject_length: length },
      /max_subject_length/,
    ]),
  ];

  for (const [policy, detail] of cases) {
    f.configurePolicy(policy);
    const context = JSON.stringify(policy);
    for (const command of [list, show()]) {
      const result = s.run(command);
      expect(result.code, context + "\n" + result.out + result.err).toBe(1);
      expect(result.out, context).toBe("");
      expect(result.err, context).toContain("extensions.commit_policy");
      expect(result.err, context).toMatch(detail);
    }
    const report = doctor(f, 1);
    expect(report.ok, context).toBe(false);
    expect(report.issues, context).toContainEqual(
      expect.objectContaining({
        level: "error",
        check: "configuration",
        message: expect.stringMatching(/extensions\.commit_policy/),
      }),
    );
    const issue = report.issues.find(
      ({ level, check, message }: { level: string; check: string; message: string }) =>
        level === "error" && check === "configuration" && message.includes("extensions.commit_policy"),
    );
    expect(issue.message, context).toMatch(detail);
  }
}, 60_000);

test("C4 the standalone contract describes the behavior and publishes a usable example", () => {
  const args = [f.candidate(), "instance", "contract", "commit_policy"];
  const human = s.ok(args, s.root);
  for (const field of [
    "extensions:",
    "commit_policy:",
    ...Object.keys(rules),
    "PreToolUse",
    "git commit",
    "-C",
    "--git-dir",
    "--dry-run",
    "--short",
    "--porcelain",
    "--no-edit",
    "--no-verify",
    "--status",
    "Merge ",
    "Revert ",
    "fixup!",
    "squash!",
    "stdin",
    "256 KiB",
    "forge doctor .",
    "forge instance list --json",
    "forge instance show commit_policy default --json",
  ])
    expect(human).toContain(field);
  for (const behavior of [
    /all (?:registered )?repos|所有.*(?:仓|repo)/i,
    /nonempty.*registered|非空.*注册/i,
    /linked worktree/i,
    /out.of.scope|范围外/i,
    /--status alone|--status[^\n]*单独/i,
    /literal -m|字面[^\n]*-m/i,
    /first nonblank, non-comment line|首.*非空.*非注释/i,
    /(?:workbench or target checkout|工作台.*检出)/i,
    /(?:regular files|普通文件)/i,
    /(?:shell expansion|展开)/i,
    /(?:invalid settings fail|非法[^\n]*报错)/i,
    /(?:code points|码点)/i,
    /at least one|至少/i,
    /both (?:must|rules)|两条.*同时/i,
    /1 to 500|1[^\n]*500/,
    /(?:release|retry|重试)/i,
  ])
    expect(human).toMatch(behavior);

  const { yaml_example } = JSON.parse(s.ok([...args, "--json"], s.root));
  expect(human).toContain(yaml_example.trim());
  const example = parse(yaml_example);
  const published = example.extensions.commit_policy;
  expect(typeof published.subject_pattern).toBe("string");
  expect(typeof published.max_subject_length).toBe("number");
  expect(typeof published.guidance).toBe("string");

  const separate = commitPolicyFixture();
  try {
    separate.init(f.candidate());
    const repos: string[] = published.repos ?? ["app"];
    for (const repo of repos) {
      if (![".", "app", "tools"].includes(repo)) separate.addRepo(join(separate.s.work, repo));
    }
    separate.configure(example.extensions, repos);
    expectDiscovered(separate, published);
  } finally {
    separate.s.cleanup();
  }
}, 30_000);
