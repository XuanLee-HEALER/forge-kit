import { expect, test } from "bun:test";
import {
  appendFileSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { parse, stringify } from "yaml";
import { executorFixture } from "../helpers/executor";

const f = executorFixture("0.5");

function configureInstance() {
  const configDir = join(f.root, ".workbench");
  for (const file of ["models.toml", "ship-policy.yaml"]) {
    copyFileSync(join(import.meta.dir, "../../templates", file), join(configDir, file));
  }
  return configDir;
}

test("configured stages execute in declaration order against one isolated revision", () => {
  const configDir = configureInstance();
  const trace = join(f.root, "trace");
  const step = (id: string) =>
    "import {appendFileSync} from 'node:fs'; appendFileSync(" +
    JSON.stringify(trace) +
    ", JSON.stringify([" +
    JSON.stringify(id) +
    ",process.cwd(),process.env.FIXTURE_CREDENTIAL ?? null, process.env.HOME, process.env.TMPDIR])+'\\n');console.log(" +
    JSON.stringify(id) +
    ")";
  const builtin = (id: string) => {
    const filename = id + ".ts";
    writeFileSync(join(f.repo, filename), step(id));
    return "bun " + filename;
  };
  writeFileSync(
    join(f.repo, "package.json"),
    JSON.stringify({ scripts: { check: builtin("static"), test: builtin("dynamic") } }),
  );
  f.git("add", "--", "package.json", "static.ts", "dynamic.ts");
  f.git("commit", "-m", "checks");
  const file = join(configDir, "workbench.yaml");
  const config = parse(readFileSync(file, "utf8"));
  config.extensions = {
    actions: {
      first: { argv: ["bun", "-e", step("first")], purpose: "verify" },
      check: { argv: ["bun", "run", "check"], purpose: "verify" },
      suite: { argv: ["bun", "run", "test"], purpose: "verify" },
      last: { argv: ["bun", "-e", step("last")], purpose: "verify" },
    },
    stages: {
      before: { action: "first" },
      compile: { action: "check" },
      suite: { action: "suite" },
      after: { action: "last" },
    },
    verification: { environment: "isolated", stages: ["before", "compile", "suite", "after"] },
  };
  writeFileSync(file, stringify(config));
  const docs = join(configDir, "specs/task");
  mkdirSync(docs, { recursive: true });
  writeFileSync(
    join(docs, "scope.md"),
    "Check the configured stages in order.\n\n## Assumptions & Missing Inputs\n- NONE\n",
  );
  f.ledger.freezeSpec({ task_id: "task" });
  const operatorHome = join(f.root, "operator-home");
  const operatorTmp = join(f.root, "operator-tmp");
  const hooks = join(operatorHome, "hooks");
  mkdirSync(hooks, { recursive: true });
  mkdirSync(operatorTmp);
  // An ordinary site hook rejects checkouts in this environment. The verifier
  // selects its own revision without consulting host hooks or Git configuration.
  writeFileSync(join(hooks, "post-checkout"), "#!/bin/sh\nexit 21\n", { mode: 0o755 });
  const globalConfig = join(operatorHome, ".gitconfig");
  writeFileSync(globalConfig, "[core]\n    hooksPath = " + JSON.stringify(hooks) + "\n");
  const result = f.cli("verify", [], {
    HOME: operatorHome,
    TMPDIR: operatorTmp,
    FIXTURE_CREDENTIAL: "synthetic",
    GIT_CONFIG_GLOBAL: globalConfig,
  });
  expect(result.exitCode, result.stderr.toString() + result.stdout.toString()).toBe(0);
  const events = readFileSync(trace, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  expect(events.map((row) => row[0])).toEqual(["first", "static", "dynamic", "last"]);
  expect(events.every((row) => row[1] === events[0][1] && row[2] === null)).toBe(true);
  const isolated = dirname(events[0][1]);
  expect(events.every((row) => row[3] === join(isolated, "home") && row[4] === isolated)).toBe(true);
  expect(isolated).not.toBe(operatorTmp);
  expect(events[0][1]).not.toBe(f.repo);
  expect(existsSync(events[0][1])).toBe(false);
  const receipt = f.evidence().at(-1);
  expect(receipt).toMatchObject({ kind: "verify", source: "tool", status: "pass", meta: { mode: "all" } });
  expect(
    receipt.meta.stages.map((s: { stage: string; exit_code: number }) => [s.stage, s.exit_code]),
  ).toEqual([
    ["before", 0],
    ["compile", 0],
    ["suite", 0],
    ["after", 0],
  ]);
  expect(receipt.meta.stages[0].output_sha256).toBe(
    new Bun.CryptoHasher("sha256").update("first\n").digest("hex"),
  );

  const adapters = join(configDir, "actions");
  mkdirSync(adapters);
  const output = join(f.root, "adapter-result.json");
  writeFileSync(
    join(adapters, "check.ts"),
    "#!/usr/bin/env bun\nawait Bun.write(process.argv[2], JSON.stringify({cwd:process.cwd(), checkout:process.env.FORGE_VERIFY_CHECKOUT, environment:process.env.FORGE_VERIFY_ENVIRONMENT}));",
    { mode: 0o755 },
  );
  writeFileSync(join(adapters, "rules.txt"), "fixture input\n");
  config.extensions.actions.first.cwd = "service";
  config.extensions.actions.last = {
    cwd: ".workbench/actions",
    argv: ["./check.ts", output],
    inputs: ["rules.txt"],
    purpose: "verify",
  };
  config.extensions.verification.environment = "worktree";
  writeFileSync(file, stringify(config));
  const custom = f.cli("verify", []);
  expect(custom.exitCode, custom.stderr.toString() + custom.stdout.toString()).toBe(0);
  const adapter = JSON.parse(readFileSync(output, "utf8"));
  expect(adapter.cwd).toBe(adapters);
  expect(adapter.environment).toBe("worktree");
  expect(f.evidence().at(-1)?.meta.environment).toBe(adapter.environment);
  const lastFirst = readFileSync(trace, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line))
    .filter((row) => row[0] === "first")
    .at(-1);
  expect(lastFirst[1]).toBe(adapter.checkout);
  expect(adapter.checkout).toBe(f.repo);
  expect(existsSync(adapter.checkout)).toBe(true);

  const readiness = () =>
    f.ledger.checkPushReadiness({
      task_id: "task",
      repo: "service",
      branch: "feature",
      head_sha: f.git("rev-parse", "HEAD"),
    }).missing;
  for (const file of ["check.ts", "rules.txt"]) {
    const old = f.evidence().at(-1).meta.policy_sha256;
    appendFileSync(join(adapters, file), "\n// local change\n");
    expect(readiness().join(" ")).toContain("Missing completed verification");
    expect(f.cli("verify", []).exitCode).toBe(0);
    expect(f.evidence().at(-1).meta.policy_sha256).not.toBe(old);
    expect(readiness().join(" ")).not.toContain("Missing completed verification");
  }
  const before = f.evidence().at(-1);
  const executable = join(adapters, "check.ts");
  renameSync(executable, executable + ".saved");
  const unavailable = f.cli("verify", []);
  expect(unavailable.exitCode).not.toBe(0);
  expect(f.evidence().at(-1)).toMatchObject({
    kind: "verify",
    status: "fail",
    source: "tool",
    meta: {
      startup_failure: true,
      failed_phase: "instance configuration",
      freeze_seq: before.meta.freeze_seq,
    },
  });
  renameSync(executable + ".saved", executable);
  expect(readiness().join(" ")).toContain("latest verify failed");
  expect(f.cli("verify", []).exitCode).toBe(0);
  expect(readiness().join(" ")).not.toContain("latest verify failed");

  config.extensions.actions.last.argv = ["bun", "run", "./check.ts", output];
  writeFileSync(file, stringify(config));
  expect(f.cli("verify", []).exitCode).toBe(0);
  const pinnedScript = f.evidence().at(-1).meta.policy_sha256;
  appendFileSync(executable, "\n// update the verifier entry point");
  expect(readiness().join(" ")).toMatch(/verification|verify failed/);
  expect(f.cli("verify", []).exitCode).toBe(0);
  expect(f.evidence().at(-1).meta.policy_sha256).not.toBe(pinnedScript);

  config.extensions.actions.first.argv = ["bun", "-e", "process.exit(9)"];
  writeFileSync(file, stringify(config));
  expect(f.cli("verify", []).exitCode).toBe(1);
  expect(f.evidence().at(-1)).toMatchObject({
    kind: "verify",
    status: "fail",
    meta: {
      stages: [
        { stage: "before", exit_code: 9 },
        { stage: "compile", exit_code: 0 },
        { stage: "suite", exit_code: 0 },
        { stage: "after", exit_code: 0 },
      ],
    },
  });
}, 30_000);

test("a declared Bun prepare action fills a cold cache online and supports targeted and full offline runs", async () => {
  const pkg = join(f.root, "fixture-package");
  const cache = join(f.root, "dependency-cache");
  mkdirSync(pkg);
  const manifest = { name: "forge-fixture-parser", version: "1.0.0", main: "index.js" };
  writeFileSync(join(pkg, "package.json"), JSON.stringify(manifest));
  writeFileSync(join(pkg, "index.js"), "export default 17;");
  const archive = join(f.root, "fixture.tgz");
  const trace = join(f.root, "suite-runs");
  const pack = Bun.spawnSync([process.execPath, "pm", "pack", "--ignore-scripts", "--filename", archive], {
    cwd: pkg,
  });
  expect(pack.exitCode, pack.stderr.toString()).toBe(0);
  const tarball = readFileSync(archive);
  let fetches = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      ++fetches;
      expect(request.headers.get("authorization")).toBeNull();
      if (request.url.endsWith(".tgz")) return new Response(tarball);
      return Response.json({
        name: manifest.name,
        "dist-tags": { latest: "1.0.0" },
        versions: {
          "1.0.0": {
            ...manifest,
            dist: { tarball: new URL("/fixture.tgz", request.url).href },
          },
        },
      });
    },
  });
  try {
    writeFileSync(
      join(f.repo, "package.json"),
      JSON.stringify({ dependencies: { [manifest.name]: "1.0.0" } }),
    );
    writeFileSync(
      join(f.repo, "bunfig.toml"),
      "[install]\nregistry = " + JSON.stringify(server.url.href) + "\n",
    );
    writeFileSync(join(f.repo, ".gitignore"), "node_modules/");
    writeFileSync(
      join(f.repo, "cached.test.ts"),
      [
        'import {test,expect} from "bun:test"; import value from "forge-fixture-parser";',
        'import {appendFileSync} from "node:fs";',
        `test("isolated dependency", () => { appendFileSync(${JSON.stringify(trace)}, "run\\n"); expect(value).toBe(17); expect(process.env.SYNTHETIC_OPERATOR_TOKEN).toBeUndefined(); expect(process.env.BUN_INSTALL_CACHE_DIR).toBeUndefined(); });`,
      ].join("\n"),
    );
    writeFileSync(
      join(f.repo, "cache-install.ts"),
      `const args = [process.execPath, "install", "--frozen-lockfile", "--ignore-scripts", "--backend=copyfile", "--cache-dir", process.argv[2]];
       if (process.env.FORGE_VERIFY_OFFLINE === "1") args.push("--offline");
       const child = Bun.spawnSync(args, {stdout: "inherit", stderr: "inherit"});
       if (child.exitCode !== 0) {
         console.error("Cannot install fixture dependencies");
         process.exit(child.exitCode);
       }`,
    );
    const install = Bun.spawn([process.execPath, "install", "--cache-dir", cache, "--ignore-scripts"], {
      cwd: f.repo,
      stdout: "ignore",
      stderr: "pipe",
    });
    const [code, text] = await Promise.all([install.exited, new Response(install.stderr).text()]);
    expect(code, text).toBe(0);
    f.git(
      "add",
      "--",
      ".gitignore",
      "package.json",
      "bunfig.toml",
      "cached.test.ts",
      "bun.lock",
      "cache-install.ts",
    );
    f.git("commit", "-m", "offline fixture");
    const docs = join(f.root, ".workbench/specs/task");
    mkdirSync(docs, { recursive: true });
    writeFileSync(
      join(docs, "scope.md"),
      "Exercise preloaded packages.\n\n## Assumptions & Missing Inputs\n- NONE\n",
    );
    f.ledger.freezeSpec({ task_id: "task" });
    const configFile = join(configureInstance(), "workbench.yaml");
    const config = parse(readFileSync(configFile, "utf8"));
    const selectCache = (installedCache: string) => {
      config.extensions = {
        actions: {
          install: {
            purpose: "prepare",
            argv: [process.execPath, "./cache-install.ts", installedCache],
            inputs: ["package.json", "bun.lock", "bunfig.toml"],
          },
          suite: { purpose: "verify", argv: ["bun", "test", "./cached.test.ts"] },
        },
        stages: { suite: { action: "suite" } },
        verification: { prepare: ["install"], stages: ["suite"] },
      };
      writeFileSync(configFile, stringify(config));
    };
    const args = ["--isolated", "--kind", "test", "--", "bun", "test"];
    const freshCache = join(f.root, "cold-cache");
    selectCache(freshCache);
    const before = fetches;
    const operator = { BUN_INSTALL_CACHE_DIR: cache, SYNTHETIC_OPERATOR_TOKEN: "fixture" };
    const online = await f.cliAsync("verify", args, operator);
    expect(online.exitCode, online.stderr + online.stdout).toBe(0);
    expect(readFileSync(trace, "utf8")).toBe("run\n");
    expect(fetches).toBeGreaterThan(before);
    const after = fetches;
    selectCache(join(f.root, "empty-cache"));
    const empty = await f.cliAsync("verify", ["--offline", ...args], operator);
    expect(empty.exitCode).not.toBe(0);
    expect(empty.stderr).toContain("Cannot install fixture dependencies");
    expect(readFileSync(trace, "utf8")).toBe("run\n");
    expect(f.evidence().at(-1)).toMatchObject({
      kind: "test",
      status: "fail",
      meta: { stage: "prepare install" },
    });
    expect(fetches).toBe(after);
    server.stop(true);

    selectCache(freshCache);
    const offline = f.cli("verify", ["--offline", ...args], operator);
    expect(offline.exitCode, offline.stderr.toString() + offline.stdout.toString()).toBe(0);
    expect(readFileSync(trace, "utf8")).toBe("run\nrun\n");

    // The cache is outside the checkout. The caller supplies its generation as a fixture
    // whenever it changes so the complete verification must recheck the declared recipe.
    const generation = join(f.root, "cache-generation");
    writeFileSync(generation, "warm");
    const verifyOffline = () =>
      f.cli(
        "verify",
        ["--isolated", "--offline", "--fixture-env", "FORGE_FIXTURE_CACHE_GENERATION=" + generation],
        operator,
      );
    const complete = verifyOffline();
    expect(complete.exitCode, complete.stderr.toString() + complete.stdout.toString()).toBe(0);
    expect(readFileSync(trace, "utf8")).toBe("run\nrun\nrun\n");
    const receipt = f.evidence().at(-1);
    expect(receipt).toMatchObject({ kind: "verify", status: "pass", meta: { environment: "isolated" } });
    expect(receipt.meta.reuse_key).toBeString();
    const reused = verifyOffline();
    expect(reused.exitCode, reused.stderr.toString() + reused.stdout.toString()).toBe(0);
    expect(JSON.parse(reused.stdout.toString())).toMatchObject({ reused: true });

    renameSync(freshCache, freshCache + ".saved");
    mkdirSync(freshCache);
    writeFileSync(generation, "cleared");
    const cleared = verifyOffline();
    expect(cleared.exitCode).not.toBe(0);
    expect(cleared.stderr.toString()).toContain("Cannot install fixture dependencies");
    expect(readFileSync(trace, "utf8")).toBe("run\nrun\nrun\n");
    expect(f.evidence().slice(-2)).toEqual([
      receipt,
      expect.objectContaining({
        kind: "verify",
        status: "fail",
        meta: expect.objectContaining({
          failed_phase: "prepare install",
          policy_sha256: receipt.meta.policy_sha256,
        }),
      }),
    ]);
  } finally {
    server.stop(true);
  }
}, 20_000);

test("project verification resolves inputs and programs from the selected linked worktree commit", () => {
  const configDir = configureInstance();
  const configFile = join(configDir, "workbench.yaml");
  const config = parse(readFileSync(configFile, "utf8"));
  const output = join(f.root, "verification-output");
  const action = { purpose: "verify", cwd: ".", argv: ["./checks/run"], inputs: ["checks/rules"] };
  config.extensions = {
    actions: { project: action },
    stages: { check: { action: "project" } },
    verification: { stages: ["check"] },
  };
  writeFileSync(configFile, stringify(config));
  const docs = join(configDir, "specs/task");
  mkdirSync(docs, { recursive: true });
  writeFileSync(
    join(docs, "scope.md"),
    "Use files from the verified commit.\n\n## Assumptions & Missing Inputs\n- NONE\n",
  );
  f.ledger.freezeSpec({ task_id: "task" });
  f.git("switch", "-c", "main");
  const linked = join(f.root, "service.worktrees/topic");
  f.git("worktree", "add", linked, "feature");
  mkdirSync(join(linked, "checks"));
  writeFileSync(join(linked, "checks/rules"), "selected commit");
  writeFileSync(
    join(linked, "checks/run"),
    "#!/usr/bin/env bun\nawait Bun.write(" +
      JSON.stringify(output) +
      ", await Bun.file(process.argv[2]).text());",
    { mode: 0o755 },
  );
  f.git("-C", linked, "add", "--", "checks/run", "checks/rules");
  f.git("-C", linked, "commit", "-m", "add branch-local verifier");
  expect(existsSync(join(f.repo, "checks/run"))).toBe(false);
  for (const cwd of [".", "service/checks"]) {
    Object.assign(
      action,
      cwd === "."
        ? { cwd, argv: ["./checks/run", "checks/rules"], inputs: ["checks/rules"] }
        : { cwd, argv: ["./run", "rules"], inputs: ["rules"] },
    );
    writeFileSync(configFile, stringify(config));
    const diagnosis = f.cli("doctor", [f.root, "--json"]);
    const issues = JSON.parse(diagnosis.stdout.toString()).issues;
    expect(issues.filter((issue: { check: string }) => issue.check === "configuration")).toEqual([]);
    expect(issues).not.toContainEqual(
      expect.objectContaining({ check: "verification", message: expect.stringContaining("selected commit") }),
    );
    const result = f.cli("verify", ["--task", "task", "--cwd", linked]);
    expect(result.exitCode, result.stderr.toString() + result.stdout.toString()).toBe(0);
    expect(readFileSync(output, "utf8")).toBe("selected commit");
    expect(
      f.ledger
        .getTaskEvents("task")
        .filter((e) => e.event_type === "EVIDENCE_CAPTURED")
        .at(-1)?.sha,
    ).toBe(f.git("-C", linked, "rev-parse", "HEAD"));
  }

  action.inputs = ["missing"];
  writeFileSync(configFile, stringify(config));
  const missing = f.cli("verify", ["--task", "task", "--cwd", linked]);
  expect(missing.exitCode).not.toBe(0);
  expect(missing.stderr.toString() + missing.stdout.toString()).toContain(
    "Missing verification file at selected commit",
  );
  action.inputs = [];
  action.argv = ["./rules"];
  writeFileSync(configFile, stringify(config));
  const mode = f.cli("verify", ["--task", "task", "--cwd", linked]);
  expect(mode.exitCode).not.toBe(0);
  expect(mode.stderr.toString() + mode.stdout.toString()).toContain("not executable at selected commit");
}, 30_000);

test("verification materializes nested fixed gitlinks locally and stops before stages if an object source is absent", () => {
  const configDir = configureInstance();
  const leaf = join(f.root, "leaf-origin");
  const library = join(f.root, "library-origin");
  for (const source of [leaf, library]) {
    mkdirSync(source);
    f.git("-C", source, "init", "-b", "main");
    f.git("-C", source, "config", "user.name", "Fixture");
    f.git("-C", source, "config", "user.email", "fixture@example.invalid");
  }
  writeFileSync(join(leaf, "value"), "nested content");
  const log = join(f.root, "stage-runs");
  const script = [
    'import {appendFileSync} from "node:fs";',
    'const git = cwd => Bun.spawnSync(["git","-C",cwd,"rev-parse","HEAD"]).stdout.toString().trim();',
    'const path = Bun.file("vendor/leaf/value");',
    "appendFileSync(" +
      JSON.stringify(log) +
      ', JSON.stringify([git("vendor"),git("vendor/leaf"),await path.exists() ? await path.text() : null])+"\\n");',
  ].join("\n");
  writeFileSync(join(leaf, "probe.ts"), script);
  f.git("-C", leaf, "add", "--", "value", "probe.ts");
  f.git("-C", leaf, "commit", "-m", "leaf content");
  f.git("-C", library, "-c", "protocol.file.allow=always", "submodule", "add", leaf, "leaf");
  f.git("-C", library, "commit", "-m", "pin nested module");
  f.git("-c", "protocol.file.allow=always", "submodule", "add", library, "vendor");
  f.git("-c", "protocol.file.allow=always", "submodule", "update", "--init", "--recursive");
  const base = f.git("-C", "vendor", "rev-parse", "HEAD");
  const nested = f.git("-C", "vendor/leaf", "rev-parse", "HEAD");
  // The selected checkout is the only available object source for this verification.
  renameSync(leaf, leaf + ".unavailable");
  renameSync(library, library + ".unavailable");
  f.git("commit", "-m", "pin supplied module");
  const cfgFile = join(configDir, "workbench.yaml");
  const cfg = parse(readFileSync(cfgFile, "utf8"));
  cfg.extensions = {
    actions: {
      probe: { purpose: "verify", argv: ["bun", "vendor/leaf/probe.ts"], inputs: ["vendor/leaf/value"] },
    },
    stages: { probe: { action: "probe" } },
    verification: { environment: "isolated", stages: ["probe"] },
  };
  writeFileSync(cfgFile, stringify(cfg));
  mkdirSync(join(configDir, "specs/task"), { recursive: true });
  writeFileSync(
    join(configDir, "specs/task/scope.md"),
    "Read pinned submodule revisions.\n\n## Assumptions & Missing Inputs\n- NONE\n",
  );
  f.ledger.freezeSpec({ task_id: "task" });
  const pass = f.cli("verify", []);
  expect(pass.exitCode, pass.stderr.toString() + pass.stdout.toString()).toBe(0);
  const first = readFileSync(log, "utf8");
  expect(JSON.parse(first)).toEqual([base, nested, "nested content"]);
  // The probe references only the parent for policy preflight. It still needs
  // both nested gitlinks materialized in order to observe their revisions.
  cfg.extensions.actions.probe = { purpose: "verify", argv: ["bun", "-e", script] };
  writeFileSync(cfgFile, stringify(cfg));
  const primed = f.cli("verify", []);
  expect(primed.exitCode, primed.stderr.toString() + primed.stdout.toString()).toBe(0);
  const prior = readFileSync(log, "utf8");
  expect(prior).toBe(first + first);
  const reused = f.cli("verify", []);
  expect(reused.exitCode, reused.stderr.toString() + reused.stdout.toString()).toBe(0);
  expect(JSON.parse(reused.stdout.toString())).toMatchObject({ reused: true });
  expect(readFileSync(log, "utf8")).toBe(prior);

  f.git("-C", "vendor", "submodule", "deinit", "--force", "--", "leaf");
  const missing = f.cli("verify", []);
  expect(missing.exitCode).not.toBe(0);
  expect(missing.stderr.toString() + missing.stdout.toString()).toContain("Missing local gitlink checkout");
  expect(readFileSync(log, "utf8")).toBe(prior);
  expect(f.evidence().at(-1)).toMatchObject({
    kind: "verify",
    status: "fail",
    meta: { failed_phase: "gitlink preparation" },
  });
}, 30_000);

test("forge verify passes only declared read-only fixture copies into a pinned test checkout", () => {
  const configDir = configureInstance();
  const specs = join(configDir, "specs/task");
  mkdirSync(specs, { recursive: true });
  writeFileSync(
    join(specs, "scope.md"),
    "Use the authenticated test archive.\n\n## Assumptions & Missing Inputs\n- NONE\n",
  );
  const source = join(f.root, "input.tar");
  const trace = join(f.root, "fixture-location");
  writeFileSync(source, "pinned bytes\n");
  f.git("switch", "-c", "unrelated");
  writeFileSync(join(f.repo, "branch-only"), "unrelated branch object");
  f.git("add", "--", "branch-only");
  f.git("commit", "-m", "other branch");
  const unrelated = f.git("rev-parse", "HEAD:branch-only");
  f.git("switch", "feature");
  const parent = f.git("rev-parse", "HEAD");
  writeFileSync(
    join(f.repo, "fixture.test.ts"),
    `
import {expect,test} from "bun:test";
import {statSync,readFileSync,writeFileSync} from "node:fs";
import {join} from "node:path";
test("check fixture contract",()=>{
  const git=(...args) => Bun.spawnSync(["git",...args]);
  expect(git("rev-parse","--is-shallow-repository").stdout.toString().trim()).toBe("true");
  expect(git("rev-list","--count","HEAD").stdout.toString().trim()).toBe("1");
  expect(git("for-each-ref").stdout.toString()).toBe("");
  expect(git("cat-file","-e",${JSON.stringify(unrelated)}).exitCode).not.toBe(0);
  expect(git("cat-file","-e",${JSON.stringify(parent)}).exitCode).not.toBe(0);
  const path=process.env.EXAMPLE_TEST_ARCHIVE;
  expect(path).toBe(join(process.env.TMPDIR,"fixtures","EXAMPLE_TEST_ARCHIVE"));
  expect(readFileSync(path,"utf8")).toBe("pinned bytes\\n");
  expect(statSync(path).mode & 0o222).toBe(0);
  expect(process.env.UNRELATED_TEST_FILE).toBeUndefined();
  expect(process.env.OPERATOR_CREDENTIAL).toBeUndefined();
  writeFileSync(${JSON.stringify(trace)},path);
});
`,
  );
  f.git("add", "--", "fixture.test.ts");
  f.git("commit", "-m", "Add pinned verification contract");
  f.ledger.freezeSpec({ task_id: "task" });
  const testArgs = ["--isolated", "--kind", "test", "--", "bun", "test", "./fixture.test.ts"];
  const entry = "EXAMPLE_TEST_ARCHIVE=" + source;
  const result = f.cli("verify", ["--fixture-env", entry, ...testArgs], {
    EXAMPLE_TEST_ARCHIVE: "untrusted inherited value",
    UNRELATED_TEST_FILE: source,
    OPERATOR_CREDENTIAL: "private",
  });
  expect(result.exitCode, result.stderr.toString() + result.stdout.toString()).toBe(0);
  const copy = readFileSync(trace, "utf8");
  expect(copy).not.toBe(source);
  expect(existsSync(copy)).toBe(false);
  expect(f.evidence().at(-1).meta.fixture_sha256).toEqual({
    EXAMPLE_TEST_ARCHIVE: new Bun.CryptoHasher("sha256").update("pinned bytes\n").digest("hex"),
  });
  for (const arg of ["GIT_CONFIG_GLOBAL=" + source, "EXAMPLE_TEST_ARCHIVE=" + configDir]) {
    const refused = f.cli("verify", ["--fixture-env", arg, ...testArgs]);
    expect(refused.exitCode).not.toBe(0);
  }
});

test("direct and delegated Go runners execute in the isolated checkout environment", () => {
  const configDir = configureInstance();
  const specs = join(configDir, "specs/task");
  const operator = join(f.root, "operator");
  const settings = join(operator, "go.env");
  const calls = join(f.root, "go-calls");
  mkdirSync(specs, { recursive: true });
  mkdirSync(operator);
  writeFileSync(settings, "-tags=operator_saved");
  writeFileSync(
    join(specs, "scope.md"),
    "Verify the committed Go checks in isolation.\n\n## Assumptions & Missing Inputs\n- NONE\n",
  );
  writeFileSync(
    join(f.root, "go"),
    `#!/usr/bin/env bun
import {appendFileSync} from "node:fs";
const [op] = process.argv.slice(2);
const {HOME, GOENV, GOFLAGS} = process.env;
appendFileSync(${JSON.stringify(calls)}, JSON.stringify({op, HOME, GOENV, GOFLAGS})+"\\n");
if (op === "test") console.log("ok  example/service  0.01s");
else process.exit(2);
`,
    { mode: 0o755 },
  );
  writeFileSync(
    join(f.repo, "delegate.test.ts"),
    `import {expect,test} from "bun:test";
test("execute Go project checks", () => expect(Bun.spawnSync(["go","test","./..."]).exitCode).toBe(0));
`,
  );
  f.git("add", "--", "delegate.test.ts");
  f.git("commit", "-m", "delegated test");
  f.ledger.freezeSpec({ task_id: "task" });
  for (const [flags, command] of [
    ["-tags=operator_direct", ["bun", "test", "./delegate.test.ts"]],
    ["", ["bun", "test", "./delegate.test.ts"]],
    ["-n", ["go", "test", "./..."]],
  ] as const) {
    writeFileSync(calls, "");
    const result = f.cli("verify", ["--isolated", "--kind", "test", "--", ...command], {
      HOME: operator,
      GOENV: settings,
      GOFLAGS: flags,
      PATH: f.root + ":" + process.env.PATH,
    });
    expect(result.exitCode, result.stderr.toString() + result.stdout.toString()).toBe(0);
    const log = readFileSync(calls, "utf8")
      .trim()
      .split("\n")
      .map((row) => JSON.parse(row));
    expect(log.map((call) => call.op)).toEqual(["test"]);
    for (const call of log) {
      expect(call.HOME).not.toBe(operator);
      expect(call.GOENV).toBeUndefined();
      expect((call.GOFLAGS ?? "").trim()).toBe("");
    }
  }
});
