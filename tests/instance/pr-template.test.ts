import { afterAll, beforeAll, expect, test } from "bun:test";
import { join } from "node:path";
import { parse, stringify } from "yaml";
import { releaseCLI } from "../helpers/historical-kit";
import { sandbox } from "../helpers/sandbox";

type Entry = { kind: string; id: string; value: unknown };
type DoctorReport = {
  ok: boolean;
  issues: { level: string; check: string; message: string }[];
  extension_hints: { extension: string }[];
};

const s = sandbox();
const configPath = ".workbench/workbench.yaml";
const valid = {
  repos: ["app"],
  title_pattern: "^feat: .+",
  required_headings: ["## Summary", "## Changes", "## Impact"],
  ordered: false,
  disallow_draft: true,
  guidance: "Use the fixture outline.",
};
let config: Record<string, unknown>;
let candidate: string;
let baseExtensions: Record<string, unknown>;

beforeAll(() => {
  candidate = releaseCLI(s);
  s.ok([candidate, "init", s.work]);
  config = parse(s.read(configPath));
  baseExtensions = (config.extensions ?? {}) as Record<string, unknown>;
  s.privateFile(".workbench/repos/app.md", "# Application\n");
  s.privateFile("app/fixture.txt", "Fixture\n");
  s.git(join(s.work, "app"), "init");
  s.git(s.work, "init");
});
afterAll(s.cleanup);

/** Writes an isolated instance, preserving the default extensions when exercising an overlay. */
function save(extensions?: Record<string, unknown>, repos = ["app"]) {
  const base = { ...config };
  delete base.extensions;
  s.privateFile(configPath, stringify({ ...base, repos, ...(extensions ? { extensions } : {}) }));
}

const entries = () => JSON.parse(s.ok([s.forge, "instance", "list", "--json"])) as Entry[];
const templates = () => entries().filter(({ kind }) => kind === "pr_template");
function doctor(code = 0): DoctorReport {
  const report = s.run([s.forge, "doctor", ".", "--json"]);
  expect(report.code, report.out + report.err).toBe(code);
  expect(report.err).toBe("");
  return JSON.parse(report.out);
}

test("C01 an omitted PR template preserves optional instance discovery and doctor output", () => {
  for (const extensions of [undefined, baseExtensions]) {
    save(extensions);
    const before = entries();
    const baseline = doctor();
    const baselineText = s.ok([s.forge, "doctor", "."]);
    expect(baseline.ok).toBe(true);
    expect(JSON.stringify(baseline)).not.toContain("pr_template");
    expect(baselineText).not.toContain("pr_template");
    expect(before.some(({ kind }) => kind === "pr_template")).toBe(false);

    save({ ...extensions, optional_skips: ["pr_template"] });
    expect(entries()).toEqual(before);
    expect(doctor()).toEqual(baseline);
    expect(s.ok([s.forge, "doctor", "."])).toBe(baselineText);
  }
});

test("C02 PR template configuration is discoverable and the published example loads", () => {
  for (const pr_template of [
    valid,
    { title_pattern: valid.title_pattern },
    { required_headings: valid.required_headings },
    { disallow_draft: true },
  ]) {
    save({ ...baseExtensions, pr_template });
    const listed = templates();
    expect(listed).toEqual([expect.objectContaining({ kind: "pr_template", id: "default" })]);
    const shown = JSON.parse(s.ok([s.forge, "instance", "show", "pr_template", "default", "--json"]));
    expect(shown).toEqual(listed[0]);
    expect(shown.value).toMatchObject(pr_template);
    expect(doctor()).toMatchObject({ ok: true });
  }

  const contract = (args: string[]) =>
    s.ok([candidate, "instance", "contract", "pr_template", ...args], s.root);
  const human = contract([]);
  for (const field of Object.keys(valid)) expect(human).toContain(field);
  expect(human).toMatch(/optional|omit|unconfigured|可选|省略/i);
  expect(human).toMatch(/at least one|至少/i);
  expect(human).toMatch(
    /ordered[^\n]*default[^\n]*true|ordered[^\n]*默认[^\n]*true|default[^\n]*ordered[^\n]*true|ordered\s*[=:]\s*true/i,
  );
  expect(human).toMatch(
    /disallow_draft[^\n]*default[^\n]*false|ordered defaults to true and disallow_draft to false|disallow_draft[^\n]*默认[^\n]*false|default[^\n]*disallow_draft[^\n]*false|disallow_draft\s*[=:]\s*false/i,
  );
  expect(human).toContain("PreToolUse");
  expect(human).toMatch(/local|本地/i);

  const example = parse(JSON.parse(contract(["--json"])).yaml_example);
  save({ ...baseExtensions, ...example.extensions }, [".", "app"]);
  expect(templates()).toHaveLength(1);
  expect(doctor().ok).toBe(true);
});

test("C03 list and doctor reject each malformed PR template field before Guard runs", () => {
  const missingRule = /title_pattern.*required_headings.*disallow_draft|at least one|至少/i;
  const entries: [unknown, RegExp][] = [
    ["bad", /(?:map|object|映射)/i],
    [{ ...valid, unexpected: true }, /unexpected/],
    [{ ...valid, repos: "app" }, /repos/],
    [{ ...valid, repos: [3] }, /repos/],
    [{ ...valid, repos: ["unknown"] }, /repos.*(?:unknown|registered)|unknown.*repos/i],
    [{ ...valid, title_pattern: true }, /title_pattern/],
    [{ ...valid, title_pattern: "" }, /title_pattern/],
    [{ ...valid, required_headings: "## Summary" }, /required_headings/],
    [{ ...valid, required_headings: [] }, /required_headings/],
    [{ ...valid, required_headings: [4] }, /required_headings/],
    [{ ...valid, required_headings: [" \t"] }, /required_headings/],
    [{ ...valid, required_headings: ["## Summary", "## Summary"] }, /required_headings/],
    [{ ...valid, ordered: "false" }, /ordered/],
    [{ ...valid, disallow_draft: 1 }, /disallow_draft/],
    [{ ...valid, guidance: false }, /guidance/],
    [{}, missingRule],
    [{ repos: ["app"] }, missingRule],
    [{ ordered: true }, missingRule],
    [{ guidance: "Use the fixture outline." }, missingRule],
    [{ disallow_draft: false }, missingRule],
    [{ ...valid, title_pattern: "[" }, /title_pattern.*(?:regexp|regular expression|regex|正则)/i],
  ];

  for (const [pr_template, detail] of entries) {
    save({ ...baseExtensions, pr_template });
    const listed = s.run([s.forge, "instance", "list", "--json"]);
    const label = JSON.stringify(pr_template);
    expect(listed.code, label + listed.out + listed.err).toBe(1);
    expect(listed.out, label).toBe("");
    expect(listed.err, label).toContain("extensions.pr_template");
    expect(listed.err, label).toMatch(detail);
    const report = doctor(1);
    expect(report.ok, label).toBe(false);
    const diagnostic = report.issues.find(
      ({ level, check, message }) =>
        level === "error" && check === "configuration" && message.includes("extensions.pr_template"),
    );
    expect(diagnostic?.message ?? "", label).toMatch(detail);
  }

  save({ ...baseExtensions, pr_template: valid });
  expect(templates()).toHaveLength(1);
  expect(doctor().ok).toBe(true);
}, 30_000);
