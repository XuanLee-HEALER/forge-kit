import { expect, test } from "bun:test";
import { renameSync } from "node:fs";
import { join } from "node:path";
import { parse, stringify } from "yaml";
import { bootstrap, sandbox } from "../helpers/sandbox";

type Report = {
  ok: boolean;
  root: string;
  issues: { level: string; check: string; message: string }[];
  extension_hints: { extension: string; scope: string; why: string; contract_cmd: string }[];
};

test("doctor suppresses only expressly skipped optional hints across all repository and stage scopes", () => {
  const s = sandbox();
  try {
    s.ok([bootstrap, "init", s.work]);
    const configPath = ".workbench/workbench.yaml";
    const config = parse(s.read(configPath));
    config.repos = ["library", "application", "unconfigured"];
    for (const repo of config.repos) {
      s.privateFile(`${repo}/marker.txt`, "Fixture repository\n");
      s.privateFile(`.workbench/repos/${repo}.md`, `# ${repo}\n`);
    }
    const extensions = {
      actions: {
        check: { purpose: "verify", argv: ["bun", "-e", "console.log('checked')"] },
        observe: { purpose: "observe", argv: ["bun", "-e", 'console.log(\'{"status":"ok"}\')'] },
      },
      stages: { check: { action: "check" }, build: { action: "check" } },
      verification: {
        repos: { library: { stages: ["check", "build"] }, application: { stages: ["check"] } },
      },
      runtime: { status: { action: "observe", read_only_guarantee: "unverified" } },
    };
    function save(optionalSkips?: unknown) {
      s.privateFile(
        configPath,
        stringify({
          ...config,
          extensions: {
            ...extensions,
            ...(optionalSkips === undefined ? {} : { optional_skips: optionalSkips }),
          },
        }),
      );
    }
    function doctor(code = 0): Report {
      const result = s.run([s.forge, "doctor", ".", "--json"]);
      expect(result.code, result.out + result.err).toBe(code);
      expect(result.err).toBe("");
      const report = JSON.parse(result.out) as Report;
      expect(report.ok).toBe(code === 0);
      return report;
    }
    const human = () => s.ok([s.forge, "doctor", "."]).trimEnd().split("\n");
    const optional = ["runtime", "skill_addenda", "failure_parser", "review"];
    save();
    const baseline = doctor();
    const baselineText = human();
    expect(baseline.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ check: "verification", message: expect.stringContaining("unconfigured") }),
        expect.objectContaining({ check: "runtime", message: expect.stringContaining("unverified") }),
      ]),
    );
    expect(
      baseline.extension_hints
        .filter((hint) => hint.extension === "failure_parser")
        .map((hint) => hint.scope),
    ).toEqual(["library:check", "library:build", "application:check"]);
    for (const extension of optional) {
      expect(baseline.extension_hints.some((hint) => hint.extension === extension)).toBe(true);
      expect(baselineText.some((line) => line.includes(`forge instance contract ${extension}`))).toBe(true);
      save([extension]);
      expect(doctor()).toEqual({
        ...baseline,
        extension_hints: baseline.extension_hints.filter((hint) => hint.extension !== extension),
      });
      expect(human()).toEqual(
        baselineText.filter((line) => !line.includes(`forge instance contract ${extension}`)),
      );
    }
    save(optional);
    expect(doctor()).toEqual({
      ...baseline,
      extension_hints: baseline.extension_hints.filter((hint) => hint.extension === "verification"),
    });
    const runtime = JSON.parse(s.ok([s.forge, "rt", "status", "--env", "fixture", "--json"]));
    expect(runtime).toMatchObject({ ok: true, data: { status: "ok" } });

    const agents = join(s.work, "AGENTS.md");
    renameSync(agents, agents + ".fixture");
    expect(doctor(1).issues).toContainEqual(expect.objectContaining({ level: "error", check: "agents-md" }));
    renameSync(agents + ".fixture", agents);

    extensions.runtime.status.action = "unregistered-action";
    save(optional);
    expect(doctor(1).issues).toContainEqual(
      expect.objectContaining({
        level: "error",
        check: "configuration",
        message: expect.stringContaining("extensions.runtime.status.action"),
      }),
    );
    extensions.runtime.status.action = "observe";

    for (const [value, detail] of [
      ["runtime", /array/i],
      [[23], /23/],
      [["runtime", "runtime"], /runtime/],
      [["unknown-extension"], /unknown-extension/],
      [["verification"], /verification/],
    ] as const) {
      save(value);
      const diagnostic = doctor(1).issues.find(
        (issue) =>
          issue.level === "error" &&
          issue.check === "configuration" &&
          issue.message.includes("extensions.optional_skips"),
      );
      expect(diagnostic?.message ?? "").toMatch(detail);
    }

    save([]);
    expect(doctor()).toEqual(baseline);
    save();
    expect(doctor()).toEqual(baseline);
    expect(human()).toEqual(baselineText);
  } finally {
    s.cleanup();
  }
}, 60_000);
