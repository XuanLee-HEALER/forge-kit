import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parse, stringify } from "yaml";
import { releaseCLI } from "../helpers/historical-kit";
import { kit, sandbox, type Sandbox } from "../helpers/sandbox";
import { refusal, success, withLifecycle } from "../helpers/lifecycle-fixture";

const release = sandbox();
const timeout = 45_000;
let candidate: string;
beforeAll(() => {
  candidate = releaseCLI(release);
}, timeout);
afterAll(() => release.cleanup());
const configPath = ".workbench/workbench.yaml";

function configure(s: Sandbox, repos: string[]) {
  const tracePath = join(s.root, "prepare-calls");
  const action = (id: string, purpose: string) => ({
    purpose,
    cwd: ".",
    argv: [
      "/bin/sh",
      "-c",
      'printf "%s:%s\\n" "$1" "$FORGE_VERIFY_ENVIRONMENT" >> "$2"',
      "trace",
      id,
      tracePath,
    ],
    inputs: [],
  });
  const config = parse(s.read(configPath));
  config.repos = repos;
  config.extensions = {
    actions: {
      first: action("first", "prepare"),
      second: action("second", "prepare"),
      third: action("third", "prepare"),
      rootCheck: action("rootCheck", "verify"),
      check: action("check", "verify"),
      test: action("test", "verify"),
      parser: { purpose: "parse", cwd: ".", argv: ["bun", "-e", "console.log('{}')"], inputs: [] },
      observer: action("observer", "observe"),
      deploy: action("deploy", "deliver"),
    },
    stages: { rootCheck: { action: "rootCheck" }, check: { action: "check" }, test: { action: "test" } },
    verification: { environment: "isolated", prepare: ["first", "second"], stages: ["check", "test"] },
  };
  const save = (next = config) => s.privateFile(configPath, stringify(next));
  save();
  const trace = () => (existsSync(tracePath) ? readFileSync(tracePath, "utf8").trimEnd().split("\n") : []);
  return { config, save, trace };
}

test(
  "P02 installed CLI exposes and explains explicit preparation",
  () => {
    withLifecycle(candidate, (f) => {
      const root = f.initRepo(".");
      const service = f.initRepo("service");
      f.s.privateFile(".workbench/repos/service.md", "# Service fixture\n");
      const task = f.open(root, "prepare-entries", "local", [service]);
      const { config, save, trace } = configure(f.s, [".", service.name]);
      delete config.extensions.actions.third;
      config.extensions.verification.repos = {
        ".": { prepare: [] },
        service: { prepare: ["second", "first"] },
      };
      save();
      const snapshot = task.status();
      const listing = f.json("instance", "list", "--json");
      const action = f.json("instance", "show", "action", "first", "--json");
      const verification = f.json("instance", "show", "verification", "default", "--json");
      expect(action.value).toEqual(config.extensions.actions.first);
      expect(verification.value).toMatchObject(config.extensions.verification);
      expect(listing).toContainEqual(action);
      expect(listing).toContainEqual(verification);
      expect(f.json("doctor", f.s.work, "--json").ok).toBe(true);

      const help = f.call("verify", "--help");
      expect(help.code, help.err).toBe(0);
      const contract = f.s.ok([f.s.forge, "instance", "contract", "verification"]);
      const template = readFileSync(join(kit, "templates/workbench.yaml"), "utf8");
      for (const body of [contract, template]) {
        for (const term of ["prepare", "worktree", "isolated", "[]"]) expect(body).toContain(term);
        expect(body).toMatch(/继承|inherit/i);
        expect(body).toMatch(/覆盖|替换|replace|override/i);
      }
      for (const body of [help.out, contract]) {
        expect(body).toContain("FORGE_VERIFY_OFFLINE");
        expect(body).toMatch(/prepare|准备/i);
        expect(body).not.toMatch(
          /按 Bun 锁安装|Bun lockfiles? triggers? installation|bun install --frozen-lockfile/i,
        );
      }
      expect(trace()).toEqual([]);
      expect(task.status()).toEqual(snapshot);
    });
  },
  timeout,
);

test(
  "P03 invalid preparation references and paths are rejected before any stage runs",
  () => {
    withLifecycle(candidate, (f) => {
      const service = f.initRepo("service");
      const sibling = f.initRepo("sibling");
      const task = f.open(service, "prepare-invalid", "local", [sibling]);
      const { config, save, trace } = configure(f.s, [service.name, sibling.name]);
      const passes = () =>
        task.evidence().filter(({ receipt }) => receipt.kind === "verify" && receipt.status === "pass");
      const before = passes();
      for (const [label, mutate, diagnostic] of [
        [
          "global scalar despite repo override",
          (e: typeof config.extensions) => {
            e.verification.prepare = "first";
            e.verification.repos = { service: { prepare: ["second"] } };
          },
          /extensions\.verification\.prepare/,
        ],
        [
          "non-string override",
          (e: typeof config.extensions) => {
            e.verification.repos = { service: { prepare: [false] } };
          },
          /extensions\.verification\.repos\.service\.prepare/,
        ],
        [
          "unknown action",
          (e: typeof config.extensions) => {
            e.verification.prepare = ["undefined-action"];
          },
          /undefined-action/,
        ],
        ...(["check", "parser", "observer", "deploy"] as const).map(
          (id) =>
            [
              "wrong action " + id,
              (e: typeof config.extensions) => {
                e.verification.prepare = [id];
              },
              new RegExp(`prepare.*${id}.*purpose|prepare.*${id}.*expected`, "i"),
            ] as const,
        ),
        [
          "prepare as stage",
          (e: typeof config.extensions) => {
            e.stages.check.action = "first";
          },
          /check|first|purpose prepare/i,
        ],
        [
          "escaping cwd",
          (e: typeof config.extensions) => {
            e.actions.first.cwd = "../outside";
          },
          /cwd|\.\.\/outside/i,
        ],
        [
          "escaping input",
          (e: typeof config.extensions) => {
            e.actions.first.inputs = ["../outside"];
          },
          /inputs|\.\.\/outside/i,
        ],
      ] as const) {
        const invalid = structuredClone(config);
        mutate(invalid.extensions);
        save(invalid);
        const doctor = f.call("doctor", f.s.work, "--json");
        expect(doctor.code, label + doctor.out + doctor.err).not.toBe(0);
        expect(doctor.out + doctor.err, label).toMatch(diagnostic);
        refusal(task.verify(), diagnostic);
        expect(trace(), label).toEqual([]);
        expect(passes(), label).toEqual(before);
      }
      const crossRepo = structuredClone(config);
      crossRepo.extensions.actions.first.cwd = sibling.name;
      save(crossRepo);
      // This cwd exists, but the shared prepare list would run it for service.
      const ownerDiagnostic = /cwd.*sibling|sibling.*cwd/i;
      refusal(f.call("doctor", f.s.work, "--json"), ownerDiagnostic);
      refusal(task.verify(), ownerDiagnostic);
      expect(trace()).toEqual([]);
      expect(passes()).toEqual(before);
      save();
      expect(success(task.verify())).toMatchObject({ ok: true, head: service.head() });
      expect(trace()).toEqual(["first:isolated", "second:isolated", "check:isolated", "test:isolated"]);
    });
  },
  timeout,
);

test(
  "P04 preparation inherits, replaces and clears independently of the other verification fields",
  () => {
    withLifecycle(candidate, (f) => {
      const [root, service, sibling] = [".", "service", "sibling"].map(f.initRepo);
      // Keep the root's locked test exclusive to the root clone.
      for (const repo of [service, sibling]) {
        repo.git("mv", "contract.txt", "branch-contract.txt");
        repo.git("commit", "-m", "Give this repository its own contract file");
      }
      const task = f.open(root, "prepare-inheritance", "local", [service, sibling]);
      const { config, save, trace } = configure(f.s, [root.name, service.name, sibling.name]);
      const verification = config.extensions.verification;
      verification.required_evidence = ["smoke"];
      verification.repos = {
        ".": { stages: ["rootCheck"] },
        service: { prepare: ["third"], required_evidence: ["integration"] },
        sibling: { prepare: [] },
      };
      save();
      for (const [repo, calls, stages, kind] of [
        [root, ["first", "second", "rootCheck"], ["rootCheck"], "smoke"],
        [service, ["third", "check", "test"], ["check", "test"], "integration"],
        [sibling, ["check", "test"], ["check", "test"], "smoke"],
      ] as const) {
        const before = trace().length;
        const result = success(task.verify(repo));
        expect(result).toMatchObject({ ok: true, head: repo.head() });
        expect(result.results.map(({ stage }: { stage: string }) => stage)).toEqual([...stages]);
        expect(trace().slice(before)).toEqual(calls.map((id) => id + ":isolated"));
        const [receipt] = task.evidence().filter((e) => e.repo === repo.name && e.receipt.kind === "verify");
        expect(receipt.receipt.meta.stages.map(({ stage }: { stage: string }) => stage)).toEqual([...stages]);
        const readiness = f.call("ledger", "readiness", task.id, "--repo", repo.name, "--json");
        expect(readiness.code).toBe(1);
        const report = JSON.parse(readiness.out);
        expect(report.required_evidence).toEqual([
          expect.objectContaining({ repo: repo.name, kind, status: "missing" }),
        ]);
        expect(report.verification_hints).toEqual([]);
      }
      delete verification.prepare;
      delete verification.repos.service.prepare;
      save();
      const before = trace().length;
      expect(success(task.verify(service))).toMatchObject({ ok: true, head: service.head() });
      expect(trace().slice(before)).toEqual(["check:isolated", "test:isolated"]);
    });
  },
  timeout,
);

test(
  "P05/R05 installed skills guide evidence-based preparation and leave execution decisions with Root",
  () => {
    withLifecycle(candidate, (f) => {
      const fixtures = {
        service: {
          "package.json": '{"packageManager":"bun@1.4.4","scripts":{"check":"bun run scripts/build.ts"}}',
          "bun.lock": "{}\n",
          ".github/workflows/ci.yml":
            "name: bun-ci\njobs: {check: {steps: [{run: bun install --frozen-lockfile}]}}\n",
          "scripts/build.ts": "console.log('checked');\n",
        },
        sibling: {
          "go.mod": "module fixture.invalid/sibling\n\ngo 1.25\n",
          "go.sum": "",
          Makefile: "test:\n\tgo test ./...\n",
          "scripts/build.sh": "#!/bin/sh\ngo build ./...\n",
        },
        scripts: {
          Makefile: "test:\n\tsh scripts/check.sh\n",
          "scripts/check.sh": "#!/bin/sh\nexit 0\n",
          "AGENTS.md": "Run make test from this project's root. There are no package dependencies.\n",
        },
      };
      for (const [name, files] of Object.entries(fixtures)) {
        const repo = f.initRepo(name);
        for (const [path, body] of Object.entries(files)) f.s.privateFile(join(name, path), body);
        repo.git("add", "--", ...Object.keys(files));
        repo.git("commit", "-m", "Document project preparation");
      }
      const { trace } = configure(f.s, Object.keys(fixtures));
      const previous = f.s.read(configPath);
      for (const [repo, sources] of [
        ["service", ["package.json", "bun.lock", ".github/workflows/ci.yml", "scripts/build.ts"]],
        ["sibling", ["go.mod", "Makefile", "scripts/build.sh"]],
        ["scripts", ["AGENTS.md", "Makefile", "scripts/check.sh"]],
      ] as const) {
        const result = f.json("apply", "--repo", repo, "--json");
        expect(result.repos.map((item: { repo: string }) => item.repo)).toEqual([repo]);
        const signals = JSON.stringify(result.repos[0]);
        for (const source of sources) expect(signals, repo).toContain(source);
        expect(f.s.read(configPath)).toBe(previous);
        expect(trace()).toEqual([]);
      }
      for (const skill of ["apply", "verify", "feature"]) {
        const {
          value: { body },
        } = f.json("instance", "show", "skill", skill, "--json");
        const core = readFileSync(join(kit, "core/.agents/skills", skill, "SKILL.md"), "utf8");
        expect(body.trim()).toBe(core.split(/^---$/m).at(-1)?.trim());
        expect(body).not.toMatch(/按 Bun 锁安装|离线安装使用.*forge verify/);
        if (skill === "apply") {
          for (const term of [
            "项目清单",
            "锁文件",
            "CI",
            "构建脚本",
            "仓库约定",
            "argv",
            "cwd",
            "inputs",
            "顺序",
          ])
            expect(body).toContain(term);
          expect(body).toMatch(/纯脚本.*留空/);
          expect(body).toMatch(/确认后写入/);
          expect(body).toContain("FORGE_VERIFY_OFFLINE=1");
        } else {
          expect(body).toMatch(
            /主会话.*forge ledger readiness <task-id> --json.*verification_hints.*验证档位.*具体命令/,
          );
          expect(body).toMatch(/executor.*指定步骤/);
          expect(body).toMatch(/失败.*退出状态.*脱敏日志.*主会话/);
          expect(body).toMatch(/安装依赖.*切换环境.*变更.*档位.*改配置.*放宽检查.*主会话裁决/);
        }
      }
    });
  },
  timeout,
);
