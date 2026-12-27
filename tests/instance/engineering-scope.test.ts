import { expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { parse, stringify } from "yaml";
import { bootstrap, sandbox } from "../helpers/sandbox";

const configPath = ".workbench/workbench.yaml";

type Config = Record<string, unknown> & { extensions?: Record<string, unknown> };

function fixture(run: (s: ReturnType<typeof sandbox>, config: Config) => void) {
  const s = sandbox();
  try {
    for (const dir of [s.work, join(s.work, "default")]) {
      mkdirSync(dir, { recursive: true });
      s.git(dir, "init", "-b", "main");
      s.git(
        dir,
        "-c",
        "user.name=Fixture",
        "-c",
        "user.email=fixture@example.invalid",
        "commit",
        "--allow-empty",
        "-m",
        "Initial fixture",
      );
    }
    s.ok([bootstrap, "init", s.work, "--no-ui-register"]);
    for (const repo of [".", "default"]) {
      expect(JSON.parse(s.ok([s.forge, "add-repo", repo, "--workbench", "."])).registered).toBe(true);
    }
    run(s, parse(s.read(configPath)));
  } finally {
    s.cleanup();
  }
}

test(
  "engineering distinguishes the global selector from a registered default repository",
  () =>
    fixture((s, config) => {
      const rule = { id: "Repo-invariant", rule: "Preserve the repository fixture marker." };
      s.privateFile(
        configPath,
        stringify({
          ...config,
          extensions: {
            ...config.extensions,
            engineering: { repos: { default: { invariants: [rule] } } },
          },
        }),
      );
      const show = (...selector: string[]) =>
        JSON.parse(s.ok([s.forge, "instance", "show", "engineering", ...selector, "--json"]));
      const global = show("default");
      const repo = show("./default");
      expect(show()).toEqual(global);
      expect(repo.value.invariants).toEqual([...global.value.invariants, { ...rule, source: "workbench" }]);
      expect(repo.value.preferences).toEqual(global.value.preferences);
      expect(global.id).toBe("default");
      expect(repo.id).toBe("default");
      expect(repo.source).toBe(global.source);
      const list = JSON.parse(s.ok([s.forge, "instance", "list", "--json"]));
      expect(list.filter((item: { kind: string }) => item.kind === "engineering")).toEqual([global, repo]);

      const contract = JSON.parse(s.ok([s.forge, "instance", "contract", "engineering", "--json"]));
      expect(contract.io_protocol).toMatch(/two engineering items with the same id/);
      expect(contract.io_protocol).toMatch(/first is global and the later one is the repo/);
      expect(contract.io_protocol).toMatch(/global entry with default and the repo entry with \.\/default/);
      expect(s.ok([s.forge, "instance", "contract", "engineering"])).toContain(contract.io_protocol);
      const listHelp = s.ok([s.forge, "instance", "list", "--help"]);
      expect(listHelp).toContain("global default entry first");
      expect(listHelp).toContain("forge instance show engineering default --json");
      expect(listHelp).toContain("forge instance show engineering ./default --json");
      expect(s.ok([s.forge, "instance", "show", "--help"])).toContain("./default");
    }),
  60_000,
);

test(
  "engineering rejects tagged YAML values that are not ordinary mappings",
  () =>
    fixture((s, config) => {
      const template = stringify({
        ...config,
        extensions: { ...config.extensions, engineering: "ENGINEERING_FIXTURE_PLACEHOLDER" },
      });
      // Insert raw YAML tags instead of serializing the corresponding Map or Date as an ordinary object.
      const invalidLayers = [
        ["!!omap [{invariants: [{id: Extra, rule: Required}]}]", "extensions.engineering"],
        ["!!timestamp 2020-01-02", "extensions.engineering"],
        [
          "{repos: !!omap [{default: {invariants: [{id: Extra, rule: Required}]}}]}",
          "extensions.engineering.repos",
        ],
        ["{repos: !!timestamp 2020-01-02}", "extensions.engineering.repos"],
        [
          "{repos: {default: !!omap [{invariants: [{id: Extra, rule: Required}]}]}}",
          "extensions.engineering.repos[default]",
        ],
        ["{repos: {default: !!timestamp 2020-01-02}}", "extensions.engineering.repos[default]"],
      ] as const;
      for (const [yaml, field] of invalidLayers) {
        s.privateFile(configPath, template.replace("ENGINEERING_FIXTURE_PLACEHOLDER", yaml));
        const diagnostic = field + " must be a mapping";
        const doctor = s.run([s.forge, "doctor", ".", "--json"]);
        expect(doctor.code, yaml + "\n" + doctor.out + doctor.err).not.toBe(0);
        const report = JSON.parse(doctor.out);
        expect(report.ok).toBe(false);
        expect(report.issues).toContainEqual(
          expect.objectContaining({
            level: "error",
            check: "configuration",
            message: expect.stringContaining(diagnostic),
          }),
        );
        for (const args of [
          ["show", "engineering", "default", "--json"],
          ["list", "--json"],
        ]) {
          const result = s.run([s.forge, "instance", ...args]);
          expect(result.code, yaml + "\n" + result.out + result.err).not.toBe(0);
          expect(result.out).toBe("");
          expect(result.err).toContain(diagnostic);
        }
      }
    }),
  60_000,
);
