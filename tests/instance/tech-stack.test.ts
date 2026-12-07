import { afterAll, beforeAll, expect, test } from "bun:test";
import { chmodSync, mkdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parse, stringify } from "yaml";
import { releaseCLI } from "../helpers/historical-kit";
import { sandbox } from "../helpers/sandbox";

const timeout = 60_000;
const configPath = ".workbench/workbench.yaml";
const rulesPath = ".workbench/conventions/library.yaml";
const pickerRule = {
  id: "Date-picker",
  when: "A form needs a date or date range",
  prefer: "The shared DatePicker component",
  avoid: ["Native date inputs", "Custom calendar dialogs"],
  ref: "docs/components.md",
};
const tableRule = {
  id: "table_v2",
  when: "A page displays structured records",
  prefer: "The shared DataTable component",
};

const release = sandbox();
let candidate: string;
beforeAll(() => {
  candidate = releaseCLI(release);
}, timeout);
afterAll(() => release.cleanup());

function withInstance(run: (fixture: ReturnType<typeof initialize>) => void) {
  const s = sandbox();
  try {
    run(initialize(s));
  } finally {
    s.cleanup();
  }
}

function initialize(s: ReturnType<typeof sandbox>) {
  s.ok([candidate, "init", s.work]);
  const config = parse(s.read(configPath));
  config.repos = ["library", "application"];
  for (const repo of config.repos) {
    s.privateFile(`${repo}/marker.txt`, "Fixture repository\n");
    s.privateFile(`.workbench/repos/${repo}.md`, `# ${repo}\n`);
  }
  const save = (techStack: unknown) =>
    s.privateFile(
      configPath,
      stringify({ ...config, extensions: { ...config.extensions, tech_stack: techStack } }),
    );
  const list = () =>
    JSON.parse(s.ok([s.forge, "instance", "list", "--json"])).filter(
      (item: { kind: string }) => item.kind === "tech_stack",
    );
  const show = (repo: string) => [s.forge, "instance", "show", "tech_stack", repo, "--json"];
  return { s, save, list, show };
}

function expectDoctorError(s: ReturnType<typeof sandbox>, detail: RegExp) {
  const result = s.run([s.forge, "doctor", ".", "--json"]);
  expect(result.code, result.out + result.err).toBe(1);
  const report = JSON.parse(result.out) as {
    ok: boolean;
    issues: { level: string; check: string; message: string }[];
  };
  expect(report.ok).toBe(false);
  const messages = report.issues
    .filter((issue) => issue.level === "error" && issue.check === "configuration")
    .map((issue) => issue.message);
  expect(messages.join("\n")).toMatch(detail);
  return result.out + result.err;
}

test(
  "C1 tech stack rules resolve via list and show from each supported configuration form",
  () =>
    withInstance(({ s, save, list, show }) => {
      const source = join(realpathSync(s.work), configPath);
      const item = (repo: string, rules: unknown[]) => ({
        kind: "tech_stack",
        id: repo,
        value: { repo, rules },
        source,
      });
      const checkLibrary = (rules: unknown[]) => {
        expect(list()).toEqual([item("library", rules)]);
        expect(JSON.parse(s.ok(show("library")))).toEqual(item("library", rules));
      };

      save({ repos: { "./library": [pickerRule, tableRule], "packages/shared": [tableRule] } });
      expect(list()).toHaveLength(2);
      expect(list()).toContainEqual(item("library", [pickerRule, tableRule]));
      expect(list()).toContainEqual(item("packages/shared", [tableRule]));
      expect(JSON.parse(s.ok(show("packages/shared")))).toEqual(item("packages/shared", [tableRule]));
      const missing = s.run(show("application"));
      expect(missing.code).toBe(1);
      expect(missing.out).toBe("");
      expect(missing.err).toMatch(/application/);
      expect(missing.err).toMatch(/tech[_ ]stack/i);
      expect(missing.err).toMatch(/(?:not configured|no |missing|unconfigured)/i);

      save({ repos: { library: { rules: [pickerRule, tableRule] } } });
      checkLibrary([pickerRule, tableRule]);
      for (const contents of [[pickerRule], { rules: [pickerRule] }]) {
        s.privateFile(rulesPath, stringify(contents));
        save({ repos: { library: { file: rulesPath } } });
        checkLibrary([pickerRule]);
      }
      save({ repos: { library: { file: rulesPath, rules: [tableRule] } } });
      const merged = JSON.parse(s.ok(show("library")));
      expect(merged.value.rules).toHaveLength(2);
      expect(merged.value.rules).toContainEqual(pickerRule);
      expect(merged.value.rules).toContainEqual(tableRule);
      expect(merged).toEqual(item("library", merged.value.rules));
      expect(list()).toEqual([merged]);
    }),
  timeout,
);

test(
  "C2 doctor rejects malformed tech stack fields and duplicate rule IDs within each repository",
  () =>
    withInstance(({ s, save, list }) => {
      const inLibrary = (entry: unknown) => ({ repos: { library: entry } });
      s.privateFile(rulesPath, stringify([pickerRule]));
      const invalid: [unknown, RegExp][] = [
        [[], /tech_stack/],
        [{ repos: [] }, /repos/],
        [{ repos: {}, unknown_field: true }, /unknown_field/],
        [{ repos: { "../outside": [pickerRule] } }, /outside/],
        [inLibrary({ rules: [pickerRule], unknown_field: true }), /unknown_field/],
        [inLibrary([{ ...pickerRule, unknown_field: true }]), /unknown_field/],
        [inLibrary([{ ...pickerRule, id: "-not-an-id" }]), /\bid\b/],
        [inLibrary([{ ...pickerRule, id: undefined }]), /\bid\b/],
        [inLibrary([{ ...pickerRule, when: undefined }]), /\bwhen\b/],
        [inLibrary([{ ...pickerRule, when: "  " }]), /\bwhen\b/],
        [inLibrary([{ ...pickerRule, when: 12 }]), /\bwhen\b/],
        [inLibrary([{ ...pickerRule, prefer: undefined }]), /\bprefer\b/],
        [inLibrary([{ ...pickerRule, prefer: "  " }]), /\bprefer\b/],
        [inLibrary([{ ...pickerRule, prefer: 12 }]), /\bprefer\b/],
        [inLibrary([{ ...pickerRule, avoid: "alternative" }]), /\bavoid\b/],
        [inLibrary([{ ...pickerRule, avoid: [] }]), /\bavoid\b/],
        [inLibrary([{ ...pickerRule, avoid: ["valid", "  "] }]), /\bavoid\b/],
        [inLibrary([{ ...pickerRule, avoid: ["valid", 12] }]), /\bavoid\b/],
        [inLibrary([{ ...pickerRule, ref: "  " }]), /\bref\b/],
        [inLibrary([{ ...pickerRule, ref: 12 }]), /\bref\b/],
        [inLibrary([pickerRule, pickerRule]), /\bDate-picker\b/],
        [inLibrary({ file: rulesPath, rules: [pickerRule] }), /\bDate-picker\b/],
      ];
      for (const [techStack, detail] of invalid) {
        save(techStack);
        expectDoctorError(s, detail);
      }

      save({ repos: { library: [pickerRule], application: [pickerRule] } });
      const report = JSON.parse(s.ok([s.forge, "doctor", ".", "--json"]));
      expect(report.ok).toBe(true);
      expect(list()).toHaveLength(2);
    }),
  timeout,
);

test(
  "C3 external tech stack rules require a readable local YAML file without symlinks",
  () =>
    withInstance(({ s, save, show }) => {
      const outsideDirectory = join(s.root, "outside");
      mkdirSync(outsideDirectory);
      const outsideFile = join(outsideDirectory, "outside.yaml");
      const outsideContent = "Synthetic outside rule marker";
      writeFileSync(outsideFile, stringify([{ ...pickerRule, prefer: outsideContent }]));

      const unreadable = ".workbench/unreadable.yaml";
      chmodSync(s.privateFile(unreadable, stringify([pickerRule])), 0);
      const brokenYaml = ".workbench/broken.yaml";
      s.privateFile(brokenYaml, "rules: [");
      const linkedFile = ".workbench/linked.yaml";
      symlinkSync(outsideFile, join(s.work, linkedFile));
      const linkedDirectory = ".workbench/linked-directory";
      symlinkSync(outsideDirectory, join(s.work, linkedDirectory));

      const invalid: [string, RegExp][] = [
        [".workbench/missing.yaml", /file|missing\.yaml/i],
        [unreadable, /file|unreadable\.yaml/i],
        [brokenYaml, /file|broken\.yaml/i],
        [outsideFile, /file|outside\.yaml/i],
        ["../outside/outside.yaml", /file|outside\.yaml/i],
        [linkedFile, /file|linked\.yaml/i],
        [`${linkedDirectory}/outside.yaml`, /file|linked-directory/i],
      ];
      for (const [file, detail] of invalid) {
        save({ repos: { library: { file } } });
        expect(expectDoctorError(s, detail)).not.toContain(outsideContent);
        const result = s.run(show("library"));
        expect(result.code, file).toBe(1);
        expect(result.out).toBe("");
        expect(result.err).not.toContain(outsideContent);
      }
    }),
  timeout,
);
