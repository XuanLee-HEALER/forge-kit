import { expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { isAbsolute, join, relative } from "node:path";
import { parse, stringify } from "yaml";
import { Ledger } from "../../src/ledger/ledger";
import { appendEventInTx } from "../../src/ledger/base/transactions";
import { resolveInstance, resolveVerificationForRepo } from "../../src/workbench/instance";
import { digest, releaseCLI } from "../helpers/historical-kit";
import { sandbox } from "../helpers/sandbox";

function verificationFixture() {
  const s = sandbox();
  try {
    s.ok([releaseCLI(s), "init", s.work]);
    const configFile = join(s.work, ".workbench/workbench.yaml");
    const config = parse(readFileSync(configFile, "utf8"));
    config.repos = [".", "service"];
    const trace = join(s.root, "stage-trace.jsonl");
    const packageTrace = join(s.root, "package-script-runs");
    const behavior = join(s.root, "probe-behavior.js");
    const scope = (task: string) => join(s.work, ".workbench/specs", task, "scope.md");
    const fixture = join(s.root, "input.txt");
    writeFileSync(fixture, "fixture bytes");
    writeFileSync(join(s.bin, "forge-probe"), '#!/bin/sh\nprintf "operator tool"\n', { mode: 0o755 });
    const probe = `
      import {appendFileSync, existsSync, readFileSync, statSync} from "node:fs";
      const env = process.env;
      const copy = env.FORGE_FIXTURE_INPUT;
      const git = (...args) => Bun.spawnSync(["git", ...args]);
      const tool = Bun.spawnSync(["forge-probe"]).stdout.toString();
      appendFileSync(${JSON.stringify(trace)}, JSON.stringify({
        marker: await Bun.file(env.FORGE_VERIFY_CHECKOUT + "/marker.txt").text(),
        cwd: process.cwd(), home: env.HOME, stage: env.FORGE_ACTIVE_STAGE, checkout: env.FORGE_VERIFY_CHECKOUT,
        environment: env.FORGE_VERIFY_ENVIRONMENT, activeSha: env.FORGE_VERIFY_ACTIVE_SHA,
        sha: env.FORGE_VERIFY_SHA, head: env.FORGE_VERIFY_HEAD,
        actual: git("-C", env.FORGE_VERIFY_CHECKOUT, "rev-parse", "HEAD").stdout.toString().trim(),
        prompt: env.GIT_TERMINAL_PROMPT, scopes: JSON.parse(env.FORGE_VERIFICATION_SCOPES),
        dependency: existsSync("node_modules/local.txt") ? readFileSync("node_modules/local.txt", "utf8") : null,
        tool, copy, bytes: copy && readFileSync(copy, "utf8"), mode: copy && statSync(copy).mode & 0o222,
        undeclared: env.UNRELATED_TEST_FILE,
      }) + "\\n");
      if (existsSync(${JSON.stringify(behavior)})) await import(${JSON.stringify(behavior)});
    `;
    const actions: Record<string, { purpose: string; argv: string[]; cwd?: string }> = Object.fromEntries(
      ["first", "second", "third"].map((stage) => [stage, { purpose: "verify", argv: ["bun", "-e", probe] }]),
    );
    const stages = Object.fromEntries(Object.keys(actions).map((stage) => [stage, { action: stage }]));
    const configure = (extensions: object = {}, repos = config.repos) =>
      writeFileSync(configFile, stringify({ ...config, repos, extensions }));
    configure({ actions, stages, verification: { stages: ["first", "second"] } });
    const call = (...args: string[]) => s.run([s.forge, ...args]);
    const ledger = (...args: string[]) => JSON.parse(s.ok([s.forge, "ledger", ...args]));
    const git = (dir: string, ...args: string[]) => s.git(dir, ...args).trim();
    const repo = (name: "." | "service" | "sibling") => {
      const source = join(s.work, name);
      mkdirSync(source, { recursive: true });
      git(source, "init", "-b", "main");
      git(source, "config", "user.name", "Verification fixture");
      git(source, "config", "user.email", "verify@example.invalid");
      writeFileSync(join(source, ".gitignore"), "node_modules/\n");
      writeFileSync(join(source, "marker.txt"), name);
      writeFileSync(join(source, "locked.txt"), "frozen test input");
      writeFileSync(
        join(source, "suite.test.ts"),
        `import {test,expect} from "bun:test";
        import {appendFileSync} from "node:fs";
        test("one", () => { appendFileSync(${JSON.stringify(packageTrace)}, "test\\n"); expect(2+2).toBe(4); });`,
      );
      writeFileSync(
        join(source, "lint.ts"),
        `import {appendFileSync} from "node:fs";
        appendFileSync(${JSON.stringify(packageTrace)}, "lint\\n");
        if (!(await Bun.file("marker.txt").exists())) process.exit(1);`,
      );
      writeFileSync(
        join(source, "package.json"),
        JSON.stringify({ scripts: { test: "bun test", lint: "bun lint.ts" } }),
      );
      git(
        source,
        "add",
        "--",
        ".gitignore",
        "marker.txt",
        "locked.txt",
        "suite.test.ts",
        "lint.ts",
        "package.json",
      );
      git(source, "commit", "-m", "base");
      return source;
    };
    const open = (
      name: "." | "service",
      id: string,
      { review = false, lock = false, revision = "", initializeSubmodules = false } = {},
    ) => {
      const source = join(s.work, name);
      const dir = join(s.root, "checkout-" + id);
      const branch = "feature-" + id;
      const base = git(source, "rev-parse", "HEAD");
      git(source, "worktree", "add", "-b", branch, dir, ...(revision ? [revision] : []));
      if (initializeSubmodules) git(dir, "submodule", "update", "--init");
      if (!revision) {
        writeFileSync(join(dir, "revision.txt"), id);
        git(dir, "add", "--", "revision.txt");
        git(dir, "commit", "-m", "change " + id);
      }
      const head = git(dir, "rev-parse", "HEAD");
      ledger(
        "open",
        "--id",
        id,
        "--title",
        id,
        "--repo",
        name,
        "--branch",
        branch,
        "--worktree",
        dir,
        "--base",
        base,
        "--head",
        head,
        "--depth",
        "targeted",
        "--endpoint",
        "local",
      );
      s.privateFile(
        ".workbench/specs/" + id + "/scope.md",
        "Verify the project at its target revision.\n\n## Assumptions & Missing Inputs\n- NONE\n",
      );
      const freeze = ledger("freeze", id, ...(lock ? ["--lock-tests", "locked.txt"] : [])).spec.freeze_seq;
      if (review) {
        const report = s.privateFile(
          ".workbench/runs/" + id + "/report.md",
          "Quality review of the fixed fixture change.\n",
        );
        ledger(
          "review-record",
          id,
          "--repo",
          name,
          "--branch",
          branch,
          "--base",
          base,
          "--head",
          head,
          "--role",
          "quality",
          "--status",
          "pass",
          "--report",
          report,
          "--summary",
          "Reviewed fixture.",
        );
      }
      return { name, id, dir: realpathSync(dir), base, head, branch, freeze };
    };
    const evidence = (id: string) =>
      ledger("status", "--task", id, "--json")
        .events.filter((e: { event_type: string }) => e.event_type === "EVIDENCE_CAPTURED")
        .map(
          (e: {
            payload_json: string;
            seq: number;
            sha: string;
            repo: string;
            branch: string;
            task_id: string;
          }) => ({
            ...JSON.parse(e.payload_json),
            seq: e.seq,
            sha: e.sha,
            repo: e.repo,
            branch: e.branch,
            task_id: e.task_id,
          }),
        );
    const verify = (task: ReturnType<typeof open>, ...args: string[]) =>
      call("verify", "--task", task.id, "--repo", task.name, ...args);
    const events = () =>
      existsSync(trace)
        ? readFileSync(trace, "utf8")
            .trim()
            .split("\n")
            .map((line) => JSON.parse(line))
        : [];
    const close = (id: string) => call("ledger", "close", id, "--no-archive");
    const expectUnready = (id: string, name = "service") => {
      const result = close(id);
      expect(result.code).not.toBe(0);
      expect(result.err + result.out).toContain("forge verify --task " + id + " --repo " + name);
      expect(ledger("status", "--task", id, "--json").task.status).toBe("OPEN");
    };
    return {
      s,
      configFile,
      config,
      configure,
      actions,
      stages,
      scope,
      fixture,
      behavior,
      packageTrace,
      call,
      ledger,
      git,
      repo,
      open,
      evidence,
      verify,
      events,
      close,
      expectUnready,
    };
  } catch (error) {
    s.cleanup();
    throw error;
  }
}

function passed(result: { code: number; out: string; err: string }) {
  expect(result.code, result.out + result.err).toBe(0);
  return JSON.parse(result.out);
}

function failed(result: { code: number; out: string; err: string }, diagnostic: string | RegExp) {
  expect(result.code).not.toBe(0);
  if (typeof diagnostic === "string") expect(result.out + result.err).toContain(diagnostic);
  else expect(result.out + result.err).toMatch(diagnostic);
}

test("T01/T06 chooses stages and environment independently by canonical repository", () => {
  const f = verificationFixture();
  try {
    f.repo(".");
    f.repo("service");
    f.configure();
    const defaults = resolveInstance(f.s.work);
    for (const repo of [".", "service"])
      expect(resolveVerificationForRepo(defaults, repo)).toEqual({
        environment: "worktree",
        stages: [],
        prepare: [],
        prepare_timeout_ms: 300_000,
        max_parser_input_mb: 4,
        fail_fast: false,
        required_evidence: [],
        timeout_ms: 120_000,
        profiles: {},
        required_profiles: [],
        forbidden_paths: [],
      });
    const root = f.open(".", "root");
    const service = f.open("service", "service");
    f.configure({
      actions: f.actions,
      stages: f.stages,
      verification: { stages: ["first", "second"], repos: { "./service/": { environment: "isolated" } } },
    });
    const implicit = passed(f.verify(root));
    expect(implicit.results.map((r: { stage: string }) => r.stage)).toEqual(["first", "second"]);
    const explicit = passed(f.call("verify", "--task", root.id, "--repo", "./", "--mode", "all"));
    expect(explicit).toMatchObject({ ok: true, head: root.head, reused: true });
    passed(f.verify(service));
    const [rootFirst, rootSecond, serviceFirst, serviceSecond] = f.events();
    expect([rootFirst, rootSecond]).toMatchObject([
      { marker: ".", stage: "first", cwd: root.dir, environment: "worktree" },
      { marker: ".", stage: "second", cwd: root.dir, environment: "worktree" },
    ]);
    expect([serviceFirst, serviceSecond]).toMatchObject([
      { marker: "service", stage: "first", environment: "isolated", actual: service.head },
      { marker: "service", stage: "second", environment: "isolated", actual: service.head },
    ]);
    expect(serviceFirst.cwd).not.toBe(service.dir);
    expect(existsSync(serviceFirst.cwd)).toBe(false);

    const adapter = realpathSync(join(f.s.work, ".workbench"));
    f.actions.third!.cwd = ".workbench";
    f.actions.second!.cwd = "service";
    f.configure({
      actions: f.actions,
      stages: f.stages,
      verification: {
        environment: "worktree",
        stages: ["first"],
        repos: { service: { stages: ["second", "third"] } },
      },
    });
    passed(f.verify(service));
    expect(f.events().slice(4)).toMatchObject([
      { marker: "service", stage: "second", cwd: service.dir, environment: "worktree" },
      {
        marker: "service",
        stage: "third",
        cwd: adapter,
        checkout: service.dir,
        environment: "worktree",
        head: service.head,
        actual: service.head,
        activeSha: service.head,
        sha: service.head,
        prompt: "0",
        scopes: expect.arrayContaining([
          expect.objectContaining({ task: service.id, head: service.head, stage: "third" }),
        ]),
      },
    ]);
  } finally {
    f.s.cleanup();
  }
}, 20_000);

test("T01 rejects invalid repository overrides and retired implicit stages before executing", () => {
  const f = verificationFixture();
  try {
    for (const name of [".", "service", "sibling"] as const) f.repo(name);
    const service = f.open("service", "service");
    const cases = [
      { repos: { absent: { environment: "worktree" } }, diagnostic: /repos\.absent/ },
      { repos: { service: { unexpected: true } }, diagnostic: /repos\.service.*unexpected/ },
      { repos: { service: {} }, diagnostic: /repos\.service(?=.*environment)(?=.*stages)(?=.*prepare)/ },
      { repos: { service: { stages: [] } }, diagnostic: /repos\.service\.stages/ },
      { repos: { service: { stages: "first" } }, diagnostic: /repos\.service\.stages/ },
      { repos: { service: { environment: "host" } }, diagnostic: /repos\.service\.environment/ },
      { repos: { service: { stages: ["unknown"] } }, diagnostic: /repos\.service\.stages.*unknown/ },
      {
        repos: { service: { stages: ["missingAction"] } },
        extraStages: { missingAction: { action: "absent" } },
        diagnostic: /stages\.missingAction.*absent/,
      },
      {
        repos: { service: { stages: ["first"] } },
        action: { purpose: "diagnose" },
        diagnostic: /repos\.service\.stages.*purpose/,
      },
      {
        repos: { service: { stages: ["first"] } },
        action: { cwd: "sibling" },
        diagnostic: /service.*actions\.first\.cwd.*sibling/,
      },
    ];
    for (const { repos, extraStages, action, diagnostic } of cases) {
      f.configure(
        {
          verification: { repos },
          stages: { ...f.stages, ...extraStages },
          actions: { ...f.actions, first: { ...f.actions.first, ...action } },
        },
        [".", "service", "sibling"],
      );
      expect(() => resolveInstance(f.s.work)).toThrow(diagnostic);
      failed(f.verify(service), diagnostic);
      expect(f.events()).toEqual([]);
      expect(existsSync(f.packageTrace)).toBe(false);
      expect(f.evidence(service.id).filter((e: { status: string }) => e.status === "pass")).toEqual([]);
    }
    f.configure({ verification: { stages: ["verify"] } });
    failed(f.verify(service), /verification\.stages.*verify/);
    expect(f.events()).toEqual([]);
    expect(existsSync(f.packageTrace)).toBe(false);
    expect(f.evidence(service.id).filter((e: { status: string }) => e.status === "pass")).toEqual([]);
  } finally {
    f.s.cleanup();
  }
}, 20_000);

test("T02 doctor reports each missing stage configuration and the same task recovers after configuration", () => {
  const f = verificationFixture();
  try {
    f.repo(".");
    f.repo("service");
    const root = f.open(".", "root");
    const options = {
      actions: { ...f.actions, status: { purpose: "observe", argv: ["bun", "-v"] } },
      stages: f.stages,
      runtime: { status: { action: "status", read_only_guarantee: "unverified" } },
    };
    f.configure({ ...options, verification: { stages: [], repos: { service: { stages: ["first"] } } } });
    const doctor = () => passed(f.call("doctor", f.s.work, "--json"));
    const warnings = () =>
      doctor().issues.filter((row: { message: string }) =>
        row.message.startsWith("No verification stages configured"),
      );
    const diagnostic = (repo: string) =>
      `No verification stages configured for repository "${repo}". Run $apply or configure extensions.verification.repos.${repo}.stages (or extensions.verification.stages) in .workbench/workbench.yaml.`;
    expect(warnings()).toMatchObject([{ message: diagnostic(".") }]);
    expect(doctor().issues).toContainEqual(expect.objectContaining({ check: "runtime", level: "warn" }));
    const lock = join(f.s.work, ".workbench/kit-lock.json");
    const originalLock = readFileSync(lock);
    const projected = join(f.s.work, ".agents/skills/verify/SKILL.md");
    const originalProjection = readFileSync(projected);
    writeFileSync(projected, "fixture manifest drift");
    const manifestDoctor = f.call("doctor", f.s.work, "--json");
    expect(manifestDoctor.code).not.toBe(0);
    expect(JSON.parse(manifestDoctor.out).issues).toContainEqual(
      expect.objectContaining({ check: "projection", message: expect.stringContaining("manifest") }),
    );
    writeFileSync(projected, originalProjection);
    rmSync(lock);
    const lockDoctor = f.call("doctor", f.s.work, "--json");
    expect(lockDoctor.code).not.toBe(0);
    expect(JSON.parse(lockDoctor.out).issues).toContainEqual(expect.objectContaining({ check: "lock" }));
    writeFileSync(lock, originalLock);

    f.configure({ ...options, verification: { stages: [] } });
    expect(warnings().map((row: { message: string }) => row.message)).toEqual([
      diagnostic("."),
      diagnostic("service"),
    ]);
    failed(f.verify(root), diagnostic("."));
    expect(f.events()).toEqual([]);
    expect(existsSync(f.packageTrace)).toBe(false);
    expect(f.evidence(root.id).filter((row: { status: string }) => row.status === "pass")).toEqual([]);

    f.configure({ ...options, verification: { repos: { ".": { stages: ["first"] } } } });
    expect(warnings()).toMatchObject([{ message: diagnostic("service") }]);
    passed(f.verify(root));
    expect(f.events()).toHaveLength(1);
    expect(f.evidence(root.id).at(-1)).toMatchObject({
      kind: "verify",
      status: "pass",
      source: "tool",
      sha: root.head,
      meta: { mode: "all", freeze_seq: root.freeze },
    });
    const db = new Ledger(f.s.work);
    try {
      db.db.query("UPDATE tasks SET tip_hash = ? WHERE task_id = ?").run("incorrect-tip", root.id);
    } finally {
      db.closeDb();
    }
    const ledgerDoctor = f.call("doctor", f.s.work, "--json");
    expect(ledgerDoctor.code).not.toBe(0);
    expect(JSON.parse(ledgerDoctor.out).issues).toContainEqual(expect.objectContaining({ check: "ledger" }));
  } finally {
    f.s.cleanup();
  }
}, 20_000);

test("T03/T05 observes real worktree dependencies and removes only verifier-owned fixture copies", () => {
  const f = verificationFixture();
  try {
    f.repo("service");
    const task = f.open("service", "environment");
    const dep = join(task.dir, "node_modules/local.txt");
    mkdirSync(join(task.dir, "node_modules"));
    writeFileSync(dep, "installed locally");
    const marker = join(f.s.root, "operator-file");
    writeFileSync(marker, "operator bytes");
    f.s.env.UNRELATED_TEST_FILE = marker;
    const args = ["--fixture-env", "FORGE_FIXTURE_INPUT=" + f.fixture];
    const initial = f.git(task.dir, "status", "--porcelain");
    expect(initial).toBe("");
    passed(f.verify(task, ...args));
    const worktree = f.events()[0];
    expect(worktree).toMatchObject({
      stage: "first",
      checkout: task.dir,
      cwd: task.dir,
      environment: "worktree",
      actual: task.head,
      head: task.head,
      sha: task.head,
      activeSha: task.head,
      home: f.s.home,
      prompt: "0",
      dependency: "installed locally",
      tool: "operator tool",
      scopes: expect.arrayContaining([expect.objectContaining({ task: task.id, head: task.head })]),
      bytes: "fixture bytes",
      mode: 0,
    });
    expect(isAbsolute(worktree.copy)).toBe(true);
    expect(relative(task.dir, worktree.copy)).toMatch(/^\.\./);
    expect(worktree.copy).not.toBe(f.fixture);
    expect(worktree.undeclared === undefined || worktree.undeclared === marker).toBe(true);
    expect(existsSync(worktree.copy)).toBe(false);
    expect(f.evidence(task.id).at(-1).meta.fixture_sha256).toEqual({
      FORGE_FIXTURE_INPUT: digest(f.fixture),
    });

    const firstReceipt = f.evidence(task.id).at(-1);
    const updated = "changed fixture bytes";
    writeFileSync(f.fixture, updated);
    passed(f.verify(task, ...args));
    expect(f.events()[2].bytes).toBe(updated);
    const changedReceipt = f.evidence(task.id).at(-1);
    expect(changedReceipt.meta.reuse_key).not.toBe(firstReceipt.meta.reuse_key);
    passed(f.verify(task, "--offline", ...args));
    expect(f.events()).toHaveLength(6);
    expect(f.evidence(task.id).at(-1).meta.reuse_key).not.toBe(changedReceipt.meta.reuse_key);

    f.configure({ actions: f.actions, stages: f.stages, verification: { stages: ["first"] } });
    writeFileSync(f.behavior, "process.exit(19);");
    const failure = f.verify(task, ...args);
    expect(failure.code, failure.err + failure.out).toBe(1);
    const aborted = f.events()[6];
    expect(aborted).toMatchObject({ environment: "worktree", bytes: updated, mode: 0 });
    expect(existsSync(aborted.copy)).toBe(false);
    expect(f.evidence(task.id).at(-1)).toMatchObject({
      kind: "verify",
      status: "fail",
      meta: { stages: [{ stage: "first", exit_code: 19 }] },
    });
    rmSync(f.behavior);

    f.configure({
      actions: f.actions,
      stages: f.stages,
      verification: {
        environment: "worktree",
        stages: ["first"],
        repos: { service: { environment: "worktree" } },
      },
    });
    passed(f.verify(task, "--isolated", ...args));
    const isolated = f.events().at(-1);
    expect(isolated).toMatchObject({ environment: "isolated", actual: task.head, bytes: updated, mode: 0 });
    expect(isolated.cwd).not.toBe(task.dir);
    expect(isolated.home).not.toBe(f.s.home);
    for (const path of [isolated.cwd, isolated.home, isolated.copy]) expect(existsSync(path)).toBe(false);
    const symlink = join(f.s.root, "symlink-input");
    symlinkSync(f.fixture, symlink);
    for (const input of [symlink, f.s.root, join(f.s.root, "absent-input")]) {
      const count = f.events().length;
      failed(f.verify(task, "--fixture-env", "FORGE_FIXTURE_INPUT=" + input), /Cannot copy fixture/);
      expect(f.events()).toHaveLength(count);
    }
    expect(readFileSync(f.fixture, "utf8")).toBe(updated);
    expect(readFileSync(marker, "utf8")).toBe("operator bytes");
    expect(readFileSync(dep, "utf8")).toBe("installed locally");
    expect(f.git(task.dir, "rev-parse", "HEAD")).toBe(task.head);
    expect(f.git(task.dir, "status", "--porcelain")).toBe(initial);
  } finally {
    f.s.cleanup();
  }
}, 20_000);

for (const lock of ["package-lock.json", "pnpm-lock.yaml", "yarn.lock"]) {
  test("T05 isolated verification runs configured stages without choosing a package manager from " +
    lock, () => {
    const f = verificationFixture();
    try {
      const repo = f.repo("service");
      writeFileSync(join(repo, lock), "{}");
      f.git(repo, "add", "--", lock);
      f.git(repo, "commit", "-m", "pin non-Bun lockfile");
      const task = f.open("service", "dependency");
      // Both environments must actually exercise the configured commands and local dependencies.
      f.configure({
        actions: f.actions,
        stages: {
          ...f.stages,
          first: { action: "first", always: true },
          second: { action: "second", always: true },
        },
        verification: { stages: ["first", "second"] },
      });
      for (const bin of ["npm", "pnpm", "yarn"]) {
        writeFileSync(join(f.s.bin, bin), '#!/bin/sh\n: > "$PROBE_LOG"\nexit 97\n', { mode: 0o755 });
      }
      passed(f.verify(task, "--isolated"));
      expect(f.events().map((row) => [row.environment, row.stage, row.dependency])).toEqual([
        ["isolated", "first", null],
        ["isolated", "second", null],
      ]);
      expect(existsSync(f.s.probeLog)).toBe(false);
      expect(f.evidence(task.id).at(-1)).toMatchObject({
        kind: "verify",
        status: "pass",
        sha: task.head,
        meta: { environment: "isolated" },
      });
      mkdirSync(join(task.dir, "node_modules"));
      writeFileSync(join(task.dir, "node_modules/local.txt"), "prepared by operator");
      passed(f.verify(task));
      expect(f.events()[2]).toMatchObject({
        environment: "worktree",
        cwd: task.dir,
        dependency: "prepared by operator",
      });
    } finally {
      f.s.cleanup();
    }
  }, 20_000);
}

test("T06 rejects retired commands and modes and retains failed stage order until recovery", () => {
  const f = verificationFixture();
  try {
    f.repo("service");
    const task = f.open("service", "stages");
    f.configure({
      actions: f.actions,
      stages: f.stages,
      verification: { stages: ["first", "second", "third"], fail_fast: true },
    });
    for (const mode of ["static", "dynamic", "wrong"]) {
      failed(f.verify(task, "--mode", mode), /--mode all[\s\S]*--kind.*-- </);
    }
    failed(f.call("lang-check"), /lang-check/);
    expect(f.call("--help").out).not.toContain("lang-check");
    expect(f.events()).toEqual([]);
    expect(f.evidence(task.id)).toEqual([]);
    writeFileSync(f.behavior, 'if (process.env.FORGE_ACTIVE_STAGE === "second") process.exit(7);');
    expect(f.verify(task).code).toBe(1);
    const stages = () => f.events().map((row) => row.stage);
    expect(stages()).toEqual(["first", "second"]);
    expect(f.evidence(task.id).at(-1)).toMatchObject({
      kind: "verify",
      status: "fail",
      meta: {
        stages: [
          { stage: "first", exit_code: 0 },
          { stage: "second", exit_code: 7 },
        ],
      },
    });
    const source = f.evidence(task.id).at(-1);
    rmSync(f.behavior);
    passed(f.verify(task));
    expect(stages()).toEqual(["first", "second", "second", "third"]);
    expect(f.evidence(task.id).at(-1)).toMatchObject({
      status: "pass",
      meta: {
        stages: [
          {
            stage: "first",
            exit_code: 0,
            reused: true,
            reused_from_seq: source.seq,
            reused_from_sha: source.sha,
          },
          { stage: "second", exit_code: 0 },
          { stage: "third", exit_code: 0 },
        ],
      },
    });
  } finally {
    f.s.cleanup();
  }
}, 20_000);

test("T07 full verification has a separate cache for forced isolation and closes either environment", () => {
  const f = verificationFixture();
  try {
    f.repo("service");
    const task = f.open("service", "environment-cache", { review: true });
    const defaultTask = f.open("service", "worktree-close", { review: true });
    const read = () => f.evidence(task.id).filter((e: { kind: string }) => e.kind === "verify");
    passed(f.verify(task));
    const worktree = read().at(-1).meta;
    expect(worktree).toMatchObject({
      environment: "worktree",
      policy_sha256: expect.any(String),
      reuse_key: expect.any(String),
    });
    expect(passed(f.verify(task))).toMatchObject({ reused: true });
    expect(f.events()).toHaveLength(2);
    expect(passed(f.verify(task, "--isolated")).reused).not.toBe(true);
    const isolated = read().at(-1).meta;
    expect(isolated).toMatchObject({
      environment: "isolated",
      policy_sha256: expect.any(String),
      reuse_key: expect.any(String),
    });
    expect(isolated.policy_sha256).not.toBe(worktree.policy_sha256);
    expect(isolated.reuse_key).not.toBe(worktree.reuse_key);
    expect(passed(f.verify(task, "--isolated"))).toMatchObject({ reused: true });
    expect(f.events()).toHaveLength(4);
    for (const { environment, sha, head, branch } of read().map(
      (e: { meta: { environment: string }; sha: string; branch: string }) => ({
        environment: e.meta.environment,
        sha: e.sha,
        head: task.head,
        branch: e.branch,
      }),
    )) {
      expect(["isolated", "worktree"]).toContain(environment);
      expect(sha).toBe(head);
      expect(branch).toBe(task.branch);
    }
    passed(f.close(task.id));
    passed(f.verify(defaultTask));
    passed(f.close(defaultTask.id));
    for (const id of [task.id, defaultTask.id])
      expect(f.ledger("status", "--task", id, "--json").task.status).toBe("CLOSED");
  } finally {
    f.s.cleanup();
  }
}, 20_000);

test("T07 worktree verification reruns after forced isolation fails and restores close eligibility", () => {
  const f = verificationFixture();
  try {
    const repo = f.repo("service");
    writeFileSync(join(repo, "package-lock.json"), "{}");
    f.git(repo, "add", "--", "package-lock.json");
    f.git(repo, "commit", "-m", "pin non-Bun dependencies");
    const task = f.open("service", "recover-worktree", { review: true });
    f.configure({
      actions: {
        ...f.actions,
        inspectLocalDependency: {
          purpose: "prepare",
          argv: [
            "bun",
            "-e",
            'if (!(await Bun.file("node_modules/local.txt").exists())) { console.error("local dependency is missing"); process.exit(19); }',
          ],
        },
      },
      stages: f.stages,
      verification: { stages: ["first", "second"], prepare: ["inspectLocalDependency"] },
    });
    mkdirSync(join(task.dir, "node_modules"));
    writeFileSync(join(task.dir, "node_modules/local.txt"), "prepared by operator");
    passed(f.verify(task));
    const before = f.evidence(task.id).at(-1);
    expect(before).toMatchObject({
      kind: "verify",
      source: "tool",
      status: "pass",
      sha: task.head,
      meta: { environment: "worktree", freeze_seq: task.freeze },
    });

    failed(f.verify(task, "--isolated"), /local dependency is missing/i);
    const failure = f.evidence(task.id).at(-1);
    expect(failure).toMatchObject({
      kind: "verify",
      source: "tool",
      status: "fail",
      sha: task.head,
      meta: {
        environment: "isolated",
        freeze_seq: task.freeze,
        startup_failure: true,
        failed_phase: "prepare inspectLocalDependency",
      },
    });
    expect(f.events().map((row) => [row.environment, row.stage])).toEqual([
      ["worktree", "first"],
      ["worktree", "second"],
    ]);
    const blocked = f.close(task.id);
    failed(blocked, /latest verify failed/);
    expect(f.ledger("status", "--task", task.id, "--json").task.status).toBe("OPEN");

    expect(passed(f.verify(task)).reused).not.toBe(true);
    expect(
      f
        .events()
        .slice(2)
        .map((row) => [row.environment, row.stage, row.dependency]),
    ).toEqual([
      ["worktree", "first", "prepared by operator"],
      ["worktree", "second", "prepared by operator"],
    ]);
    const records = f.evidence(task.id);
    expect(records).toEqual(expect.arrayContaining([before, failure]));
    expect(records.at(-1)).toMatchObject({
      kind: "verify",
      source: "tool",
      status: "pass",
      sha: task.head,
      meta: {
        environment: "worktree",
        freeze_seq: task.freeze,
        policy_sha256: before.meta.policy_sha256,
        reuse_key: before.meta.reuse_key,
      },
    });
    expect(records.at(-1).seq).toBeGreaterThan(failure.seq);
    passed(f.close(task.id));
    expect(f.ledger("status", "--task", task.id, "--json").task.status).toBe("CLOSED");
  } finally {
    f.s.cleanup();
  }
}, 20_000);

test("T07 a passing isolated run cannot revive a worktree receipt for a key that later failed", () => {
  const f = verificationFixture();
  try {
    f.repo("service");
    const task = f.open("service", "failed-key");
    f.configure({ actions: f.actions, stages: f.stages, verification: { stages: ["first"] } });
    const dependency = join(task.dir, "node_modules/local.txt");
    mkdirSync(join(task.dir, "node_modules"));
    writeFileSync(dependency, "local dependency");
    writeFileSync(
      f.behavior,
      `
      if (process.env.FORGE_VERIFY_ENVIRONMENT === "worktree" && !(await Bun.file("node_modules/local.txt").exists()))
        process.exit(9);
    `,
    );
    passed(f.verify(task));
    const original = f.evidence(task.id).at(-1);
    expect(original).toMatchObject({ kind: "verify", status: "pass", meta: { environment: "worktree" } });
    expect(original.meta.reuse_key).toBeString();

    const verifyFailure = (...args: string[]) => {
      const run = f.verify(task, ...args);
      expect(run.code, run.out + run.err).toBe(1);
      const failure = f.evidence(task.id).at(-1);
      expect(failure).toMatchObject({
        kind: "verify",
        status: "fail",
        sha: task.head,
        meta: {
          environment: "worktree",
          freeze_seq: task.freeze,
          stages: [{ stage: "first", exit_code: 9 }],
        },
      });
      return failure;
    };
    rmSync(dependency);
    const offline = verifyFailure("--offline");
    expect(offline.meta.reuse_key).not.toBe(original.meta.reuse_key);
    const sameKey = verifyFailure();
    expect(sameKey.meta.reuse_key).toBe(original.meta.reuse_key);
    expect(sameKey.seq).toBeGreaterThan(original.seq);
    // The isolated pass is for a distinct execution intent. A matching isolated
    // execution could now legitimately supersede the failed worktree proof.
    passed(f.verify(task, "--isolated", "--offline"));
    const isolated = f.evidence(task.id).at(-1);
    expect(isolated).toMatchObject({
      kind: "verify",
      status: "pass",
      meta: { environment: "isolated", offline: true },
    });
    expect(isolated.meta.reuse_key).not.toBe(original.meta.reuse_key);
    expect(isolated.seq).toBeGreaterThan(sameKey.seq);

    const retried = verifyFailure();
    expect(retried.meta.reuse_key).toBe(original.meta.reuse_key);
    expect(retried.seq).toBeGreaterThan(isolated.seq);
    expect(f.events().map((row) => [row.environment, row.dependency])).toEqual([
      ["worktree", "local dependency"],
      ["worktree", null],
      ["worktree", null],
      ["isolated", null],
      ["worktree", null],
    ]);
  } finally {
    f.s.cleanup();
  }
}, 20_000);

for (const [change, selection] of [
  ["environment", { environment: "isolated", stages: ["first", "second"] }],
  ["sequence", { stages: ["second", "first"] }],
  ["timeout", { stages: ["first", "second"], timeout_ms: 90_000 }],
] as const) {
  test("T07 rejects stale completion evidence after changing " + change, () => {
    const f = verificationFixture();
    try {
      f.repo("service");
      const task = f.open("service", "drift", { review: true });
      passed(f.verify(task));
      const before = f.evidence(task.id).at(-1);
      f.configure({ actions: f.actions, stages: f.stages, verification: selection });
      f.expectUnready(task.id);
      passed(f.verify(task));
      const after = f.evidence(task.id).at(-1);
      expect(after.meta.policy_sha256).not.toBe(before.meta.policy_sha256);
      expect(after.meta.reuse_key).not.toBe(before.meta.reuse_key);
      expect(after).toMatchObject({ sha: task.head, meta: { freeze_seq: task.freeze } });
      expect(
        f
          .events()
          .slice(2)
          .map((row) => row.stage),
      ).toEqual([...selection.stages]);
      expect(f.evidence(task.id)).toContainEqual(before);
      passed(f.close(task.id));
    } finally {
      f.s.cleanup();
    }
  }, 20_000);
}

test("T07 successful directional commands need complete verification before public close", () => {
  const f = verificationFixture();
  try {
    f.repo("service");
    const task = f.open("service", "directional", { review: true });
    passed(f.verify(task, "--kind", "lint", "--", "bun", "run", "lint"));
    passed(f.verify(task, "--kind", "test", "--", "bun", "test"));
    const directs = f
      .evidence(task.id)
      .filter((row: { kind: string }) => ["lint", "test", "verify"].includes(row.kind));
    expect(directs).toHaveLength(2);
    for (const [i, kind] of ["lint", "test"].entries()) {
      expect(directs[i]).toMatchObject({
        kind,
        status: "pass",
        source: "tool",
        repo: "service",
        task_id: task.id,
        sha: task.head,
        meta: { review_task_id: task.id },
      });
      expect(directs[i].seq).toBeGreaterThan(task.freeze);
    }
    expect(f.ledger("status", "--task", task.id, "--json").spec.freeze_seq).toBe(task.freeze);
    f.expectUnready(task.id);
    passed(f.verify(task));
    passed(f.close(task.id));
    expect(f.ledger("status", "--task", task.id, "--json").task.status).toBe("CLOSED");
    expect(f.evidence(task.id)).toEqual(expect.arrayContaining(directs));
  } finally {
    f.s.cleanup();
  }
}, 20_000);

for (const invalid of ["failed", "policy", "freeze", "manual", "task", "repo", "sha"] as const) {
  test("T07 rejects a complete receipt with incompatible " + invalid + " evidence", () => {
    const f = verificationFixture();
    try {
      f.repo("service");
      const donor = f.open("service", "donor");
      const task = f.open("service", "recipient", { review: true, revision: donor.head });
      if (invalid === "failed") {
        writeFileSync(f.behavior, "process.exit(3);");
        expect(f.verify(task).code).toBe(1);
        expect(f.evidence(task.id).at(-1)).toMatchObject({ kind: "verify", source: "tool", status: "fail" });
        rmSync(f.behavior);
      } else {
        passed(f.verify(donor));
        const witness = f.evidence(donor.id).at(-1);
        const meta = { ...witness.meta, review_task_id: task.id, freeze_seq: task.freeze };
        if (invalid === "policy") meta.policy_sha256 = "0".repeat(64);
        if (invalid === "freeze") meta.freeze_seq = task.freeze - 1;
        if (invalid === "task") meta.review_task_id = donor.id;
        const db = new Ledger(f.s.work);
        try {
          db.db.transaction(() =>
            appendEventInTx(db.db, {
              task_id: task.id,
              event_type: "EVIDENCE_CAPTURED",
              actor: invalid === "manual" ? "manual" : "tool",
              repo: invalid === "repo" ? "." : "service",
              branch: task.branch,
              sha: invalid === "sha" ? task.base : task.head,
              payload: {
                kind: "verify",
                status: "pass",
                source: invalid === "manual" ? "manual" : "tool",
                summary: witness.summary,
                meta,
              },
            }),
          )();
        } finally {
          db.closeDb();
        }
      }
      f.expectUnready(task.id);
      const prior = f.evidence(task.id);
      passed(f.verify(task));
      passed(f.close(task.id));
      expect(f.evidence(task.id)).toEqual(expect.arrayContaining(prior));
    } finally {
      f.s.cleanup();
    }
  }, 20_000);
}

test("T04 rejects preflight tree, revision, branch and freeze drift before dispatch", () => {
  const f = verificationFixture();
  try {
    f.repo("service");
    const task = f.open("service", "preflight", { lock: true });
    const marker = join(task.dir, "marker.txt");
    const assertRejected = (diagnostic: RegExp, ...opts: string[]) => {
      failed(f.verify(task, ...opts), diagnostic);
      expect(f.events()).toEqual([]);
      expect(f.evidence(task.id).filter((r: { status: string }) => r.status === "pass")).toEqual([]);
    };
    writeFileSync(marker, "dirty edit");
    assertRejected(/uncommitted changes/);
    expect(readFileSync(marker, "utf8")).toBe("dirty edit");
    writeFileSync(marker, "service");
    const wrong = join(f.s.root, "wrong-revision");
    f.git(task.dir, "worktree", "add", "--detach", wrong, task.base);
    assertRejected(/matching OPEN task|attachment|target/i, "--cwd", wrong);
    expect(f.git(wrong, "rev-parse", "HEAD")).toBe(task.base);
    f.git(wrong, "switch", "-c", "wrong-branch", task.head);
    assertRejected(/matching OPEN task|attachment|branch/i, "--cwd", wrong);
    expect(f.git(wrong, "rev-parse", "--abbrev-ref", "HEAD")).toBe("wrong-branch");
    const original = readFileSync(f.scope(task.id));
    writeFileSync(f.scope(task.id), "unapproved edit");
    assertRejected(/frozen specification|spec drift/i);
    expect(readFileSync(f.scope(task.id), "utf8")).toBe("unapproved edit");
    writeFileSync(f.scope(task.id), original);
    const contract = join(task.dir, "locked.txt");
    writeFileSync(contract, "unapproved contract");
    f.git(task.dir, "commit", "-am", "edit frozen test");
    assertRejected(/frozen specification|locked test/i);
    expect(readFileSync(contract, "utf8")).toBe("unapproved contract");
  } finally {
    f.s.cleanup();
  }
}, 20_000);

for (const mutation of [
  "tracked",
  "untracked",
  "HEAD",
  "specification",
  "policy",
  "gitlink",
  "deinitialized gitlink",
  "removed isolated gitlink",
] as const) {
  test("T04 rejects changes during execution to " + mutation, () => {
    const f = verificationFixture();
    try {
      const repo = f.repo("service");
      let moduleHead: string | undefined;
      let moduleNext: string | undefined;
      const deinitializes = mutation === "deinitialized gitlink";
      const removesIsolated = mutation === "removed isolated gitlink";
      const losesSubmodule = deinitializes || removesIsolated;
      const needsSubmodule = mutation === "gitlink" || losesSubmodule;
      if (needsSubmodule) {
        const source = join(f.s.root, "module-src");
        mkdirSync(source);
        f.git(source, "init", "-b", "main");
        f.git(
          source,
          "-c",
          "user.name=Fixture",
          "-c",
          "user.email=fixture@example.invalid",
          "commit",
          "--allow-empty",
          "-m",
          "base",
        );
        moduleHead = f.git(source, "rev-parse", "HEAD");
        f.git(repo, "submodule", "add", source, "module");
        f.git(repo, "commit", "-m", "record gitlink");
        f.git(
          source,
          "-c",
          "user.name=Fixture",
          "-c",
          "user.email=fixture@example.invalid",
          "commit",
          "--allow-empty",
          "-m",
          "next",
        );
        moduleNext = f.git(source, "rev-parse", "HEAD");
      }
      const task = f.open("service", "integrity", {
        lock: !losesSubmodule,
        initializeSubmodules: needsSubmodule,
        review: losesSubmodule,
      });
      if (needsSubmodule) {
        f.git(join(task.dir, "module"), "fetch", "origin", "main");
        expect(f.git(join(task.dir, "module"), "rev-parse", "HEAD")).toBe(moduleHead!);
      }
      const tracked = join(task.dir, "marker.txt");
      const untracked = join(task.dir, "untracked.txt");
      const script = {
        tracked: 'await Bun.write("marker.txt", "modified");',
        untracked: 'await Bun.write("untracked.txt", "modified");',
        HEAD: 'run(["git", "commit", "--allow-empty", "-m", "mutation"]);',
        specification: `await Bun.write(${JSON.stringify(f.scope(task.id))}, "modified");`,
        policy: `await Bun.write(${JSON.stringify(f.configFile)}, ${JSON.stringify(
          stringify({
            ...f.config,
            extensions: {
              actions: f.actions,
              stages: f.stages,
              verification: { stages: ["second", "first"] },
            },
          }),
        )});`,
        gitlink: `run(["git", "-C", "module", "switch", "--detach", ${JSON.stringify(moduleNext)}]);`,
        "deinitialized gitlink": `if (process.env.FORGE_ACTIVE_STAGE === "first")
          run(["git", "submodule", "deinit", "--force", "--", "module"]);`,
        "removed isolated gitlink": `if (process.env.FORGE_ACTIVE_STAGE === "first") {
          const {existsSync, mkdirSync, rmSync} = await import("node:fs");
          if (process.env.FORGE_VERIFY_ENVIRONMENT !== "isolated" || !existsSync("module/.git") ||
              run(["git", "-C", "module", "rev-parse", "HEAD"]).trim() !== ${JSON.stringify(moduleHead)})
            throw new Error("Expected the materialized isolated gitlink");
          rmSync("module", {recursive: true});
          mkdirSync("module");
          if (run(["git", "status", "--porcelain", "--untracked-files=no", "--ignore-submodules=untracked"]) !== "")
            throw new Error("Expected clean status after removing the isolated gitlink");
        }`,
      }[mutation];
      const seen = join(f.s.root, "mutation-completed");
      writeFileSync(
        f.behavior,
        `
        const run = argv => {
          const command = Bun.spawnSync(argv);
          if (command.exitCode !== 0) throw new Error(command.stderr.toString());
          return command.stdout.toString();
        };
        ${script}
        await Bun.write(${JSON.stringify(seen)}, "performed");
      `,
      );
      const verification = f.verify(
        task,
        ...(removesIsolated ? ["--isolated"] : []),
        "--fixture-env",
        "FORGE_FIXTURE_INPUT=" + f.fixture,
      );
      expect(readFileSync(seen, "utf8")).toBe("performed");
      expect(f.events().length).toBeGreaterThan(0);
      for (const row of f.events()) expect(existsSync(row.copy)).toBe(false);
      if (deinitializes) {
        expect(f.git(task.dir, "status", "--porcelain")).toBe("");
        expect(existsSync(join(task.dir, "module/.git"))).toBe(false);
      }
      failed(
        verification,
        losesSubmodule ? /gitlink|submodule/i : /changed|uncommitted|drift|invalid|frozen/i,
      );
      expect(
        f
          .evidence(task.id)
          .filter((r: { kind: string; status: string }) => r.kind === "verify" && r.status === "pass"),
      ).toEqual([]);
      switch (mutation) {
        case "tracked":
          expect(readFileSync(tracked, "utf8")).toBe("modified");
          writeFileSync(tracked, "service");
          break;
        case "untracked":
          expect(readFileSync(untracked, "utf8")).toBe("modified");
          rmSync(untracked);
          break;
        case "HEAD":
          expect(f.git(task.dir, "rev-parse", "HEAD")).not.toBe(task.head);
          expect(f.git(task.dir, "log", "-1", "--format=%s")).toBe("mutation");
          break;
        case "specification":
          expect(readFileSync(f.scope(task.id), "utf8")).toBe("modified");
          break;
        case "policy":
          expect(parse(readFileSync(f.configFile, "utf8")).extensions.verification.stages).toEqual([
            "second",
            "first",
          ]);
          break;
        case "gitlink":
          expect(f.git(join(task.dir, "module"), "rev-parse", "HEAD")).toBe(moduleNext!);
          break;
        case "deinitialized gitlink":
          f.expectUnready(task.id);
          break;
        case "removed isolated gitlink": {
          const probe = f.events()[0];
          expect(probe).toMatchObject({ environment: "isolated", actual: task.head });
          expect(probe.checkout).not.toBe(task.dir);
          expect(existsSync(probe.checkout)).toBe(false);
          expect(existsSync(join(task.dir, "module/.git"))).toBe(true);
          expect(f.git(join(task.dir, "module"), "rev-parse", "HEAD")).toBe(moduleHead!);
          expect(f.git(task.dir, "status", "--porcelain")).toBe("");
          f.expectUnready(task.id);
          break;
        }
      }
      if (mutation === "tracked" || mutation === "untracked") {
        rmSync(f.behavior);
        passed(f.verify(task));
        expect(f.evidence(task.id).at(-1)).toMatchObject({
          kind: "verify",
          status: "pass",
          sha: task.head,
          meta: { freeze_seq: task.freeze },
        });
        expect(f.git(task.dir, "status", "--porcelain")).toBe("");
      }
      expect(readFileSync(f.fixture, "utf8")).toBe("fixture bytes");
    } finally {
      f.s.cleanup();
    }
  }, 20_000);
}
