import { currentVersion } from "../helpers/current-version";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, realpathSync, renameSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { parse, stringify } from "yaml";
import { digest, releaseCLI } from "../helpers/historical-kit";
import { refusal, withLifecycle } from "../helpers/lifecycle-fixture";
import { kit as sourceKit, sandbox, type Sandbox } from "../helpers/sandbox";

const release = sandbox();
const timeout = 60_000;
const configPath = ".workbench/workbench.yaml";
const kinds = [
  "verification",
  "failure_parser",
  "review",
  "runtime",
  "delivery",
  "skill_addenda",
  "pr_template",
  "commit_policy",
  "tech_stack",
  "runs_cleanup",
  "engineering",
  "security",
  "harnesses",
] as const;
const primitives = ["status", "logs", "metrics", "query"] as const;
let candidate: string;
beforeAll(() => {
  candidate = releaseCLI(release);
}, timeout);
afterAll(() => release.cleanup());

test(
  "D01/D02 the public CLI describes every extension contract in text and JSON",
  () => {
    const call = (...args: string[]) => release.run([candidate, ...args]);
    const all = release.ok([candidate, "instance", "contract"]);
    const json = JSON.parse(release.ok([candidate, "instance", "contract", "--json"]));
    expect(Object.keys(json).sort()).toEqual([...kinds].sort());
    const declarations = {
      verification: /verification:.*stages:/s,
      failure_parser: /stages:.*failure_parser:/s,
      review: /required_roles:.*role_triggers:/s,
      runtime: /runtime:.*read_only_guarantee:/s,
      delivery: /stages:.*observe:.*delivery:.*endpoint:/s,
      skill_addenda: /skills:.*(?:append|prepend|override):/s,
      pr_template: /pr_template:.*required_headings:/s,
      commit_policy: /commit_policy:.*repos:.*subject_pattern:.*max_subject_length:.*guidance:/s,
      tech_stack: /tech_stack:.*repos:/s,
      runs_cleanup: /runs_cleanup:.*warn_total_mb:.*min_dir_mb:.*extra_globs:.*protect_globs:.*repos:/s,
      engineering: /engineering:.*invariants:.*preferences:.*repos:/s,
      security: /security:.*mode:.*repos:/s,
      harnesses: /harnesses:.*repos:.*description:.*entrypoint:.*lifecycle:/s,
    };
    const io = {
      verification: [/FORGE_VERIFY_CHECKOUT/, /FORGE_ACTIVE_STAGE/, /exit 0/i, /timeout/i],
      failure_parser: [
        /stdin/i,
        /stdout/i,
        /UTF-8/i,
        /FORGE_VERIFY_CHECKOUT/,
        /"version"\s*:\s*1/,
        /"failures"/,
        /5000 ms/,
        /4 MiB/,
      ],
      review: [/depth/i, /readiness/, /exit/i],
      runtime: [/FORGE_RT_PRIMITIVE/, /stdout/i, /JSON/i, /maxima/i],
      delivery: [/FORGE_ACTION_ID/, /FORGE_APPROVED_HEADS/, /completed/, /versions/, /timeout/i],
      skill_addenda: [/Markdown/i, /forge sync/, /forge instance show skill/],
      pr_template: [/PreToolUse/, /gh pr create/, /--body-file/],
      commit_policy: [/PreToolUse/, /git commit/, /--git-dir/, /linked worktrees/i, /shell expansion/i],
      tech_stack: [
        /forge instance list --json/,
        /forge instance show tech_stack\b/,
        /## Tech Stack Check/,
        /\bUSE\b/,
        /N\/A/,
        /\bDEVIATE\b/,
        /forge ledger decide\b/,
        /stack:<repo>:<id>/,
      ],
      runs_cleanup: [/yaml/i, /--apply/, /POSIX/],
      engineering: [/forge instance show engineering/, /source/, /enabled/],
      security: [/forge instance show security/],
      harnesses: [
        /setup/,
        /stage/,
        /teardown/,
        /forge-git-drift/,
        /ancestor-and-diff/,
        /exact/,
        /lease-manifest/,
        /idempotent/,
        /manual/,
      ],
    };
    const invariants = {
      verification: [/inputs/, /executable/, /relative to cwd/],
      failure_parser: [
        /inputs/,
        /read-only/,
        /offline/,
        /truncation/,
        /redaction/,
        /SHA256/,
        /no fingerprint/,
      ],
      review: [/role/i, /base\/head/, /freeze/i],
      runtime: [/observe/, /read-only/, /input locks/],
      delivery: [/inputs/, /relative/, /read-only/, /versions/],
      skill_addenda: [/manifest/, /resources/, /permissions/],
      pr_template: [/title_pattern/, /required_headings/, /disallow_draft/, /ordered/],
      commit_policy: [
        /registered repositories/,
        /JavaScript regular expression/,
        /1 to 500/,
        /Unicode code points/,
        /both must pass/,
      ],
      tech_stack: [/\bid\b/i, /\bfile\b/i, /(?:\bfreeze\b|冻结)/i],
      runs_cleanup: [/CLOSED/, /memory\.md/, /report_path/],
      engineering: [/invariants/i, /disabled/i, /preferences/i],
      security: [/none/, /pre_delivery/, /repo/i],
      harnesses: [/required_evidence/, /unregistered repos/, /unsafe paths/],
    };
    for (const kind of kinds) {
      const entry = json[kind];
      expect(Object.keys(entry).sort()).toEqual([
        "invariants",
        "io_protocol",
        "verify_steps",
        "yaml_example",
      ]);
      expect(JSON.parse(release.ok([candidate, "instance", "contract", kind, "--json"]))).toEqual(entry);
      const one = release.ok([candidate, "instance", "contract", kind]);
      expect(all).toContain(one.trim());
      expect(one).toContain(kind);
      expect(one).toContain(entry.yaml_example.trim());
      const example = parse(entry.yaml_example).extensions;
      expect(example).toBeObject();
      expect(entry.yaml_example).toMatch(declarations[kind]);
      for (const required of io[kind]) expect(entry.io_protocol, kind).toMatch(required);
      for (const required of invariants[kind]) expect(entry.invariants, kind).toMatch(required);
      expect(entry.verify_steps.length).toBeGreaterThan(1);
      expect(entry.verify_steps).toContainEqual(expect.stringContaining("forge doctor"));
      for (const step of entry.verify_steps) {
        expect(step.trim()).not.toBe("");
        expect(one).toContain(step);
      }
    }
    const verification = json.verification;
    const verifyExample = parse(verification.yaml_example).extensions;
    expect(verifyExample.stages.check.depends_on).toEqual([]);
    expect(verifyExample.verification).toMatchObject({
      fail_fast: false,
      repos: { ".": { stages: ["check"], fail_fast: false } },
    });
    for (const definition of [
      /depends_on.*array of distinct verification stage IDs.*default empty/,
      /Each direct dependency must appear earlier in every effective verification list/,
      /Unknown or non-verification references, self-dependencies and cycles are rejected/,
      /Unselected, successful and effectively waived dependencies are satisfied/,
      /meta.blocked_stages.*dependency_failed.*blocked_by/,
      /Independent stages continue by default/,
      /fail_fast.*only a boolean.*defaults to false.*repos.<repo>.fail_fast.*explicit false/,
      /first unwaived failure stops execution.*unvisited stages have no result or blocked record/,
      /Any unwaived failure or dependency block prevents a successful verification/,
    ])
      expect(verification.invariants).toMatch(definition);
    expect(parse(json.tech_stack.yaml_example).extensions.tech_stack.repos).toBeObject();
    expect(json.tech_stack.verify_steps.join("\n")).toMatch(
      /forge ledger freeze|forge instance show tech_stack/,
    );
    expect(call("instance", "contract", "--help").out).toContain("tech_stack");
    const actionPurposes = {
      verification: ["prepare", "verify"],
      failure_parser: ["parse", "verify"],
      runtime: ["observe"],
      delivery: ["deliver", "observe"],
    };
    for (const [kind, purposes] of Object.entries(actionPurposes)) {
      const actions = parse(json[kind].yaml_example).extensions.actions as Record<
        string,
        { purpose: string; argv: string[]; cwd: string; inputs?: string[] }
      >;
      expect(
        Object.values(actions)
          .map((action) => action.purpose)
          .sort(),
      ).toEqual(purposes);
      for (const action of Object.values(actions)) {
        expect(action.cwd).toBe(".");
        expect(action.argv.length).toBeGreaterThan(0);
      }
      if (kind !== "runtime")
        expect(Object.values(actions).some((action) => Array.isArray(action.inputs))).toBe(true);
    }
    expect(call("--help").out).toContain("forge instance contract");
    const s = sandbox();
    try {
      s.ok([candidate, "init", s.work]);
      refusal(s.run([s.forge, "instance", "unknown"]), /forge instance [^\n]*\bcontract\b/);
    } finally {
      s.cleanup();
    }
    refusal(
      call("instance", "contract", "unknown-fixture", "--json"),
      /unknown[^\n]*contract[^\n]*unknown-fixture/i,
    );
  },
  timeout,
);

interface Hint {
  extension: string;
  scope: string;
  why: string;
  contract_cmd: string;
}

function stateFiles(s: Sandbox, directory: string) {
  return Object.fromEntries(
    readdirSync(join(s.work, directory), { recursive: true, encoding: "utf8" })
      .filter((name) => !name.endsWith("-shm") && statSync(join(s.work, directory, name)).isFile())
      .sort()
      .map((name) => [name, digest(join(s.work, directory, name))]),
  );
}

test(
  "D03–D05 doctor scopes hints to configured repositories without changing health or state",
  () => {
    withLifecycle(candidate, (f) => {
      const { s } = f;
      const root = realpathSync(s.work);
      const repos = ["service", "sibling", "unconfigured"].map(f.initRepo);
      for (const repo of repos) s.privateFile(`.workbench/repos/${repo.name}.md`, `# ${repo.name}\n`);
      const task = f.open(repos[0], "doctor-fixture");
      const config = parse(s.read(configPath));
      config.repos = repos.map((repo) => repo.name);
      const ext = config.extensions;
      ext.actions.extract = { purpose: "parse", argv: ["bun", ".workbench/fixture-parser.ts"], inputs: [] };
      s.privateFile(
        ".workbench/fixture-parser.ts",
        'console.log(JSON.stringify({version: 1, failures: ["fixture"]}));\n',
      );
      ext.actions.observe = { purpose: "observe", argv: ["bun", "-e", "console.log('{}')"] };
      ext.stages.compile.failure_parser = "extract";
      ext.verification = { repos: { service: { stages: ["compile"] }, sibling: { stages: ["baseline"] } } };
      const save = () => s.privateFile(configPath, stringify(config));
      const readDoctor = () => {
        const report = f.json("doctor", ".", "--json") as {
          ok: boolean;
          root: string;
          issues: unknown[];
          extension_hints: Hint[];
        };
        expect(report.ok).toBe(true);
        expect(report.root).toBe(root);
        expect(report.issues).toEqual([
          expect.objectContaining({
            level: "warn",
            check: "verification",
            message: expect.stringContaining(
              'No verification stages configured for repository "unconfigured"',
            ),
          }),
        ]);
        for (const hint of report.extension_hints) {
          expect(hint.extension).toMatch(/^[a-z_]+$/);
          expect(hint.scope).toMatch(/\S/);
          expect(hint.contract_cmd).toBe("forge instance contract " + hint.extension);
          expect(hint.why.trim()).not.toBe("");
        }
        return report;
      };
      const hintsFor = (report: ReturnType<typeof readDoctor>, extension: string) =>
        report.extension_hints.filter((hint) => hint.extension === extension);
      save();
      const initial = readDoctor();
      expect(hintsFor(initial, "verification").map((hint) => hint.scope)).toEqual(["unconfigured"]);
      const parsing = hintsFor(initial, "failure_parser");
      expect(parsing.map((hint) => hint.scope)).toEqual(["sibling:baseline"]);
      expect(parsing[0].why).toMatch(/主干.*绿灯.*跳过/);
      expect(parsing[0].why).toMatch(/存量失败.*bw-/);
      for (const kind of ["review", "skill_addenda", "runtime", "tech_stack"]) {
        expect(
          hintsFor(initial, kind)
            .map((hint) => hint.scope)
            .sort(),
        ).toEqual(config.repos.slice().sort());
      }
      for (const hint of hintsFor(initial, "runtime")) {
        for (const name of primitives) expect(hint.why).toContain(name);
      }
      const text = s.ok([s.forge, "doctor", "."]);
      expect(text).toContain(`forge doctor (${root}): OK`);
      expect(text).toContain("[WARN] (verification) No verification stages configured");
      expect(text).toMatch(/\[HINT\].*sibling:baseline.*forge instance contract failure_parser/);

      const observe = { action: "observe", read_only_guarantee: "ro-endpoint" };
      ext.runtime = { status: observe, logs: observe };
      save();
      for (const hint of hintsFor(readDoctor(), "runtime")) {
        expect(hint.why).toContain("metrics");
        expect(hint.why).toContain("query");
        expect(hint.why).not.toMatch(/\bstatus\b|\blogs\b/);
      }
      ext.runtime.metrics = observe;
      ext.runtime.query = observe;
      ext.review = { role_triggers: [{ role: "quality", globs: ["src/**"], repos: ["service"] }] };
      ext.skills = { ship: { append: ".workbench/fixture-guide.md" } };
      s.privateFile(".workbench/fixture-guide.md", "Fixture delivery guidance.\n");
      save();
      f.json("sync", ".");
      const ready = readDoctor();
      for (const kind of ["review", "skill_addenda", "runtime"]) expect(hintsFor(ready, kind)).toEqual([]);
      expect(hintsFor(ready, "failure_parser")).toEqual(parsing);

      const snapshot = () => ({
        config: s.read(configPath),
        repos: repos.map((repo) => [
          repo.head(),
          repo.git("status", "--porcelain"),
          s.read(`.workbench/repos/${repo.name}.md`),
        ]),
        events: task.events(),
        ledger: stateFiles(s, ".workbench/ledger"),
      });
      const before = snapshot();
      const agents = join(root, "AGENTS.md");
      renameSync(agents, agents + ".fixture");
      try {
        const broken = f.call("doctor", ".", "--json");
        expect(broken.code).toBe(1);
        const report = JSON.parse(broken.out);
        expect(report).toMatchObject({
          ok: false,
          root,
          issues: expect.arrayContaining([
            expect.objectContaining({
              level: "error",
              check: "agents-md",
              message: expect.stringContaining("Missing " + agents),
            }),
          ]),
        });
      } finally {
        renameSync(agents + ".fixture", agents);
      }
      expect(readDoctor()).toEqual(ready);
      expect(readDoctor()).toEqual(ready);
      expect(snapshot()).toEqual(before);

      const readySkill = f.json("instance", "show", "skill", "ready", "--json").value.body as string;
      expect(readySkill).toMatch(
        /forge doctor \. --json[\s\S]+extension_hints.*目标仓.*仓库卡.*就绪摘要.*本次流程.*forge instance contract <kind>/,
      );
      const applySkill = f.json("instance", "show", "skill", "apply", "--json").value.body as string;
      const draft = applySkill.match(/^6\. .+[\s\S]+?(?=^7\. )/m)?.[0] ?? "";
      for (const field of [
        "实例配置草案",
        "verification",
        "forbidden_paths",
        "failure_parser",
        "review",
        "runtime",
        "skill_addenda",
        "forge instance contract <kind>",
      ])
        expect(draft).toContain(field);
      expect(draft).toMatch(/可选[^\n]*tech_stack/);
      expect(draft).toContain("forge instance contract tech_stack");
    });
  },
  timeout,
);

test(
  `R01 the candidate declares v${currentVersion} and the installed ship Skill gates forced close`,
  () => {
    const s = sandbox();
    try {
      s.ok([candidate, "init", s.work]);
      const kit = dirname(dirname(candidate));
      expect(JSON.parse(readFileSync(join(kit, "package.json"), "utf8")).version).toBe(currentVersion);
      expect(Bun.TOML.parse(readFileSync(join(kit, "kit.toml"), "utf8"))).toMatchObject({
        kit: { version: currentVersion },
      });
      expect(JSON.parse(s.read(".workbench/kit-lock.json")).kit_version).toBe(currentVersion);
      expect(s.ok([candidate, "--version"]).trim()).toBe(currentVersion);

      const body = JSON.parse(s.ok([s.forge, "instance", "show", "skill", "ship", "--json"])).value
        .body as string;
      const section = body.split("### 生产交付")[1]?.split("## 功能线程")[0] ?? "";
      expect(section).toContain("forge ledger close <task-id>`");
      expect(body).toContain("批准 <id1> <id2>");
      expect(body).toContain("approve <id1>, <id2>");
      expect(body).toMatch(/发版单与豁免单均支持空格、中英文逗号/);
      const forced = 'forge ledger close <task-id> --force-incomplete --reason "<原因>"';
      const gates = [
        /操作者明确授权改走人工发布/,
        /实际核验上线结果/,
        /登记 `prod\/pass` 回执/,
        /操作者对强制关账的明确同意/,
      ];
      const instruction = section.split("\n").filter((line) => line.includes(forced));
      expect(instruction).toHaveLength(1);
      for (const gate of gates) expect(instruction[0]).toMatch(gate);
      expect(instruction[0]).toMatch(/明确同意.*才可执行/);

      const wave = body.split("\n").find((line) => line.includes("跨仓分波"));
      for (const term of ["重复传 `--repo <repo>`", "PR、SQL、after-merge Tag 和预期重启", "每波单独批准"]) {
        expect(wave).toContain(term);
      }
      const checkWaiting = (instructions: string) => {
        expect(instructions).toMatch(/gh run watch --exit-status/);
        expect(instructions).toMatch(/kubectl rollout status --timeout/);
        expect(instructions).toMatch(/禁止[^。\n]*高频[^。\n]*sleep[^。\n]*write_stdin[^。\n]*短轮询/);
      };
      checkWaiting(body);
      for (const role of ["executor", "scanner"]) {
        const agent = Bun.TOML.parse(s.read(`.codex/agents/${role}.toml`));
        checkWaiting(String(Reflect.get(agent, "developer_instructions")));
      }
      const checkCleanup = (instructions: string) => {
        const cleanup = instructions.split("\n").find((line) => line.includes("forge git sweep --task"));
        for (const term of ["forge ledger prune --heavy-runs --task", "预览", "确认后", "--apply"]) {
          expect(cleanup).toContain(term);
        }
      };
      const rules = s.read("AGENTS.md");
      for (const term of [
        "forge rt",
        "绝不打印 Secret 明文",
        "禁止裸写生产数据库",
        "Kubernetes 原始 API",
        "break-glass prepare",
        "进入应急模式",
        "break-glass status",
        "break-glass exit",
      ]) {
        expect(rules).toContain(term);
      }
      checkCleanup(body);
      checkCleanup(rules);

      const design = (page: string) => readFileSync(join(sourceKit, "docs/src", page + ".md"), "utf8");
      const runbook = design("02-engine/delivery-and-ship");
      expect(runbook).toContain("--repo <repo> --repo <repo>");
      checkWaiting(runbook);
      const guard = design("02-engine/guard-and-hooks");
      for (const term of [
        "auth can-i",
        "port-forward",
        "break-glass prepare",
        "break-glass exit",
        "全局锁",
      ]) {
        expect(guard).toContain(term);
      }
      const memory = design("02-engine/parent-child-and-memory");
      for (const term of ["SessionStart", "PostCompact", "additionalContext", "systemMessage", "checkout"]) {
        expect(memory).toContain(term);
      }
      expect(design("04-operations/cli-and-troubleshooting")).toContain("forge git sweep --task");
    } finally {
      s.cleanup();
      expect(existsSync(s.root)).toBe(false);
    }
  },
  timeout,
);

test(
  "S04 and S05 installed terminal acceptance and executor instructions",
  () => {
    const s = sandbox();
    try {
      s.ok([candidate, "init", s.work]);
      for (const skill of ["ship", "verify"]) {
        const { body } = JSON.parse(s.ok([s.forge, "instance", "show", "skill", skill, "--json"])).value;
        const instruction = (body as string).split("\n").find((line) => line.includes("--kind manual"));
        expect(instruction, skill).toContain("独立于 `forge verify`");
        expect(instruction, skill).toMatch(/全量端到端.*压测.*人工走查/);
        expect(instruction, skill).toMatch(
          /forge ledger record --kind manual --status pass\|fail.*按实际结果/,
        );
        expect(instruction, skill).toMatch(/禁用 `note` 替代/);
      }

      const executor = Bun.TOML.parse(s.read(".codex/agents/executor.toml")) as {
        developer_instructions: string;
      };
      const instructions = executor.developer_instructions;
      expect(instructions).toMatch(/超过两分钟.*压测.*全量端到端.*隔离验收.*在后台执行/);
      expect(instructions).toMatch(/stdout.*stderr.*重定向.*日志/);
      expect(instructions).toMatch(/等待命令结束.*核对实际退出码/);
      expect(instructions).not.toMatch(/每(?:隔)?\s*60[–-]120 秒.*(?:存活|日志尾)/);
      expect(instructions).toMatch(/Silent-Until-Terminal\/Blocked[^\n]*向 \/root[^\n]*证据位置/);
      expect(instructions).toMatch(/禁止例行心跳[^\n]*仍在运行[^\n]*第 N 步完成/);
      expect(instructions).toMatch(/禁止.*write_stdin.*10[–-]20 秒/);
    } finally {
      s.cleanup();
    }
  },
  timeout,
);
