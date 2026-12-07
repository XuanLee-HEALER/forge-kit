import { createHash } from "node:crypto";
import {
  accessSync,
  constants,
  existsSync,
  statSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  openSync,
  readSync,
  closeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import { findWorkbenchRoot } from "../config";
import { checkoutEnvironment, runGit, runProcess } from "../git";
import {
  missingVerificationStages,
  resolveInstance,
  resolveVerificationForRepo,
  runInstanceStage,
  verificationStageCwd,
  type VerificationEnvironment,
} from "../instance";
import {
  listWaivers,
  targetedTestReceipt,
  waivedStageTargetedReceipt,
  waiverForStage,
  waiverReferenceValid,
} from "../ledger/baseline-waivers";
import { executionSnapshot, recheckExecution } from "../ledger/execution";
import { Ledger } from "../ledger/store";
import { withImmediateTx } from "../ledger/transactions";
import { evidenceSource, usesV05 } from "../ledger/types";
import { checkMigration } from "../managed-assets";
import { redactArguments, redactSecrets } from "../shared/redact";
import { copyVerificationFixtures } from "./verification-fixtures";
import {
  checkoutLocalRevision,
  materializeGitlinks,
  recheckCheckoutGitlinks,
  snapshotCheckoutGitlinks,
} from "./verification-gitlinks";
import { defaultVerificationTimeout, VerificationLog, verificationLogDirectory } from "./verification-log";
import {
  currentVerificationMeta,
  fullVerificationStatus,
  type FullVerificationMeta,
  type VerificationStageResult,
} from "./verification-receipt";
import { verificationReuseKey } from "./verification-reuse";
import { enterVerificationScope } from "./verification-scope";
import { VerificationSchedule, VerificationSchedulingError } from "./verification-scheduling";
import { installedInstance, lockedFailureParser, verificationPolicy } from "../workflow-config";

type Kind = "lint" | "test" | "build" | "hurl";

type Runtime = "bun" | "node";

const isNestedAction = (arg?: string) => arg === "verify" || arg === "ship";

function isForgeEntry(arg: string | undefined, cwd: string, root: string): boolean {
  if (!arg || arg === "-") return false;
  let script: string;
  if (arg.startsWith("file:")) {
    try {
      script = fileURLToPath(arg);
    } catch {
      return false;
    }
  } else script = resolve(cwd, arg);
  if (!existsSync(script) || !statSync(script).isFile()) return false;
  const actual = realpathSync(script);
  for (const entry of [process.argv[1], join(root, ".workbench/bin/cli.js")]) {
    if (entry && existsSync(entry) && realpathSync(entry) === actual) return true;
  }
  const kit = actual.replace(/\/(?:src\/bin\/cli\.ts|dist\/cli\.js)$/, "");
  return (
    kit !== actual &&
    existsSync(join(kit, "kit.toml")) &&
    /^name\s*=\s*"forge-kit"\s*$/m.test(readFileSync(join(kit, "kit.toml"), "utf8"))
  );
}

function nativeRunner(file: string): boolean {
  const fd = openSync(file, "r");
  try {
    const header = Buffer.alloc(4);
    if (readSync(fd, header, 0, header.length, 0) !== header.length) return false;
    // Executables on Linux, Darwin and Windows. Never query a user-named script.
    return /^(?:7f454c46|cafebabe|bebafeca|cafebabf|bfbafeca|feedfac[ef]|c[ef]faedfe|4d5a)/.test(
      header.toString("hex"),
    );
  } finally {
    closeSync(fd);
  }
}

function runtimeValueOptions(runtime: Runtime, real: string): Set<string> | undefined {
  // The caller selected this native runtime, which may differ from the default on PATH.
  // Query its help in an empty directory without caller arguments or environment.
  const cwd = createTemporaryDirectory(process.cwd());
  try {
    const help = Bun.spawnSync(runtime === "bun" ? [real, "run", "--help"] : [real, "--help"], {
      cwd,
      env: { HOME: cwd, XDG_CONFIG_HOME: cwd, PATH: "", NO_COLOR: "1" },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "ignore",
      timeout: 2_000,
    });
    if (help.exitCode !== 0) return;
    const flags = new Set<string>();
    for (const line of help.stdout.toString().split("\n")) {
      const declaration = /^\s+(-[-\w]+(?:,\s+-[-\w]+)*)=\S+/.exec(line)?.[1];
      if (!declaration) continue;
      // These optional values use =value. The next argv item is the program.
      if (
        runtime === "node"
          ? declaration.split(", ").includes("--config-file")
          : /(?:--inspect(?:-wait|-brk)?|--config)$/.test(declaration)
      )
        continue;
      for (const flag of declaration.split(/,\s+/)) flags.add(flag);
    }
    return flags.size ? flags : undefined;
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

function recursiveRuntime(
  argv: string[],
  dir: string,
  root: string,
  real: string,
  runtime: Runtime,
): boolean {
  // Only a candidate Forge path followed by a protected action can require a metadata query.
  const cwds = new Set([dir]);
  if (runtime === "bun") {
    for (const [i, arg] of argv.entries()) {
      if (arg === "--cwd" && argv[i + 1]) cwds.add(resolve(dir, argv[i + 1]));
      else if (arg.startsWith("--cwd=")) cwds.add(resolve(dir, arg.slice(6)));
    }
  }
  if (
    !argv.some(
      (arg, i) =>
        i > 0 && isNestedAction(argv[i + 1]) && [...cwds].some((cwd) => isForgeEntry(arg, cwd, root)),
    )
  )
    return false;
  if (!nativeRunner(real)) return false;

  let cwd = dir,
    i = 1,
    bunRun = false;
  let takesValue: Set<string> | undefined;
  for (; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--") {
      i++;
      break;
    }
    const option = arg.split("=", 1)[0];
    if (
      arg === "-" ||
      ["-e", "-p", "--eval", "--print"].includes(option) ||
      (runtime === "node" && option === "--run")
    )
      return false;
    if (runtime === "bun") {
      if (arg === "run" && !bunRun) {
        bunRun = true;
        continue;
      }
      if (arg === "--cwd" && argv[i + 1]) {
        cwd = resolve(dir, argv[++i]);
        continue;
      }
      if (arg.startsWith("--cwd=")) {
        cwd = resolve(dir, arg.slice(6));
        continue;
      }
    }
    if (!arg.startsWith("-")) break;
    if (arg.includes("=")) continue;
    takesValue ??= runtimeValueOptions(runtime, real);
    if (!takesValue) return true;
    if (takesValue.has(runtime === "node" ? arg.replaceAll("_", "-") : arg)) i++;
  }
  return isNestedAction(argv[i + 1]) && isForgeEntry(argv[i], cwd, root);
}

function executableFor(argv: string[], dir: string, root: string, env: NodeJS.ProcessEnv) {
  if (!argv[0] || argv.some((arg) => arg.includes("\0"))) return;
  const path = Bun.which(argv[0], { cwd: dir, PATH: env.PATH });
  if (!path) return;
  const real = realpathSync(path);
  if (!statSync(real).isFile()) return;
  accessSync(real, constants.X_OK);
  const names = [basename(real), basename(argv[0])];
  if (names.some((name) => ["true", "false", ":", "echo", "printf"].includes(name))) return;
  if (names.includes("forge") && isNestedAction(argv[1])) return;
  const runtime = names.find((name): name is Runtime => name === "bun" || name === "node");
  if (runtime && recursiveRuntime(argv, dir, root, real, runtime)) return;
  return path;
}

type StageResult = ReturnType<VerificationLog["finish"]> &
  VerificationStageResult & {
    kind: Kind | "verify";
    action?: string;
    options_sha256?: string;
    command: string[];
  };

function createTemporaryDirectory(checkout: string) {
  const parent = realpathSync(tmpdir());
  const path = relative(realpathSync(checkout), parent);
  if (!(path === ".." || path.startsWith(".." + sep) || isAbsolute(path)))
    throw new Error(
      "Verification needs a temporary directory outside the target checkout; set TMPDIR to an external directory",
    );
  return mkdtempSync(join(parent, "forge-verify-"));
}

function findReusableReceipt(
  ledger: Ledger,
  snap: ReturnType<typeof executionSnapshot>,
  environment: VerificationEnvironment,
  stages: string[],
  expectedPolicy: (environment?: string) => string | undefined,
  reuseKey: string,
) {
  const waivers = listWaivers(ledger, { task: snap.task_id });
  const targeted = waivers.length ? targetedTestReceipt(ledger, snap, snap.floors.test) : undefined;
  const rows = ledger.db
    .query<{ seq: number; actor: string; payload_json: string }, [string, string, string, string, number]>(
      `SELECT seq, actor, payload_json FROM events WHERE task_id=? AND canonical_repo(repo)=? AND branch=? AND sha=? AND seq>=?
     AND event_type='EVIDENCE_CAPTURED'
     AND (json_extract(payload_json,'$.kind')='verify' OR
       (json_extract(payload_json,'$.kind') IN ('lint','test','build','hurl') AND json_extract(payload_json,'$.status')='fail'))
     ORDER BY seq DESC`,
    )
    .iterate(
      snap.task_id,
      snap.repo,
      snap.branch,
      snap.head,
      Math.max((snap.freeze_seq ?? 0) + 1, snap.floors.lint, snap.floors.test),
    );
  for (const row of rows) {
    const receipt = JSON.parse(row.payload_json) as {
      kind: string;
      status: string;
      source?: string;
      meta?: FullVerificationMeta;
    };
    const source = evidenceSource(receipt, row.actor);
    if (receipt.kind !== "verify") {
      if (source !== "manual") return undefined;
      continue;
    }
    if (row.actor !== "tool" || source !== "tool") continue;
    const meta = currentVerificationMeta(receipt.meta, snap.task_id, snap.freeze_seq);
    if (!meta) continue;
    const sameExecution = meta.environment === environment && meta.reuse_key === reuseKey;
    if (
      receipt.status === "pass" &&
      !sameExecution &&
      !(Array.isArray(meta.stages) && meta.stages.some((result) => result?.waiver_id))
    )
      continue;
    let fingerprintsUsed = false;
    const status = fullVerificationStatus(
      receipt.status,
      meta,
      stages,
      expectedPolicy(meta.environment),
      (result) => {
        const waiver = waiverReferenceValid(waivers, snap, result, row.seq, meta);
        if (waiver && "failure_fingerprint" in waiver) fingerprintsUsed = true;
        return (
          !!waiver &&
          waivedStageTargetedReceipt(ledger, waiver, snap, result, row.seq, snap.floors.test, targeted) !==
            undefined
        );
      },
    );
    if (status === "fail") return undefined;
    // A waived failure can change under the same HEAD and policy. Run the
    // candidate again to collect its current fingerprint before accepting it.
    if (status === "pass" && sameExecution)
      return fingerprintsUsed ? undefined : { seq: row.seq, results: meta.stages };
  }
}

export interface VerifyOptions {
  task?: string;
  repo?: string;
  cwd?: string;
  mode?: string;
  replace?: boolean;
  offline?: boolean;
  isolated?: boolean;
  fixtureEnv?: string[];
  kind?: string;
}

export function verifyCli(values: VerifyOptions, forwarded: string[] | undefined) {
  const argv = forwarded ?? [];
  const kind = values.kind as Kind | undefined;
  if (values.replace && values.kind !== undefined)
    throw new Error("--replace is only available for full verification");
  if (
    (values.mode !== undefined && values.mode !== "all") ||
    ((forwarded !== undefined || kind !== undefined) &&
      (!argv.length ||
        !kind ||
        !["lint", "test", "build", "hurl"].includes(kind) ||
        values.mode !== undefined))
  )
    throw new Error(
      "Use --mode all for the configured verification stages, or --kind lint|test|build|hurl -- <command> [args...] for an executable command",
    );
  const root = findWorkbenchRoot(values.cwd);
  checkMigration(root);
  const ledger = new Ledger(root);
  let temporary: string | undefined;
  let schedule: VerificationSchedule | undefined;
  let recordAborted: ((error: unknown) => Error) | undefined;
  const logs = new Map<string, VerificationLog>();
  try {
    const snap = executionSnapshot(ledger, values);
    const modern = usesV05(ledger, snap.task_id);
    const started = Date.now();
    const results: StageResult[] = [];
    let dir = snap.dir;
    let phase = "instance configuration";
    let environment: VerificationEnvironment | undefined;
    let fixtures: ReturnType<typeof copyVerificationFixtures> | undefined;
    const fixtureMetadata = () => (fixtures ? { fixture_sha256: fixtures.digests } : {});
    let policyDigest: string | undefined;
    let reuseKey: string | undefined;
    let logDir: string | undefined;
    function log(key: string) {
      let journal = logs.get(key);
      if (!journal) {
        journal = new VerificationLog(
          (logDir ??= verificationLogDirectory(root, 7, snap.task_id)),
          schedule?.lease,
        );
        logs.set(key, journal);
      }
      return journal;
    }
    function finishLog(
      key: string,
      failed: boolean,
      keepSuccess = false,
      evidence?: Parameters<VerificationLog["finish"]>[2],
    ) {
      const meta = log(key).finish(failed, keepSuccess, evidence);
      logs.delete(key);
      return meta;
    }
    const recordRun = (passed: boolean, aborted = false) =>
      ledger.recordEvidence({
        task_id: snap.task_id,
        repo: snap.repo,
        branch: snap.branch,
        sha: snap.head,
        kind: "verify",
        source: "tool",
        actor: "tool",
        status: passed ? "pass" : "fail",
        summary: aborted ? "Verification failed during " + phase : "Configured verification stages",
        meta: {
          mode: "all",
          ...(reuseKey && { reuse_key: reuseKey }),
          ...fixtureMetadata(),
          ...(environment && { environment }),
          ...(policyDigest && { policy_sha256: policyDigest }),
          stages: results,
          review_task_id: snap.task_id,
          freeze_seq: snap.freeze_seq,
          started_at: new Date(started).toISOString(),
          duration_ms: Date.now() - started,
          ...(aborted && { startup_failure: true, failed_phase: phase }),
        },
      });
    function saveReceipt(write: () => void) {
      const current = schedule;
      try {
        if (!current) ledger.db.transaction(write).immediate();
        else
          withImmediateTx(ledger.db, () => {
            current.checkpoint();
            write();
            current.complete();
          });
      } catch (error) {
        if (error instanceof VerificationSchedulingError) throw error;
        const cause = redactSecrets(error instanceof Error ? error.message : String(error));
        const paths = results
          .filter((r) => r.log_path)
          .map((r) => r.stage + " (exit " + r.exit_code + "): " + r.output_excerpt + "\n" + r.log_path);
        throw new Error([...paths, "Cannot save verification receipt: " + cause].join("\n"));
      }
    }
    recordAborted = (error) => {
      const message = redactSecrets(error instanceof Error ? error.message : String(error));
      const key = logs.has(phase) ? phase : ([...logs.keys()].at(-1) ?? phase);
      log(key).note(message);
      const failure = finishLog(key, true);
      const command = kind ? redactArguments(argv) : ["forge", "verify"];
      const executed = kind && results.find((result) => result.kind === kind);
      results.push({ kind: kind ?? "verify", stage: phase, command, exit_code: 1, ...failure });
      if (snap.freeze_seq)
        saveReceipt(() => {
          recheckExecution(ledger, snap);
          if (!kind) recordRun(false, true);
          else
            ledger.recordEvidence({
              task_id: snap.task_id,
              repo: snap.repo,
              branch: snap.branch,
              sha: snap.head,
              kind,
              source: "tool",
              actor: "tool",
              status: "fail",
              summary: "Verification failed during " + phase,
              meta: {
                ...failure,
                command,
                stage: phase,
                exit_code: executed ? executed.exit_code : 1,
                ...(executed && { executed }),
                freeze_seq: snap.freeze_seq,
                review_task_id: snap.task_id,
                mode: "targeted",
                ...(executed ? { failed_phase: phase } : { startup_failure: true }),
                started_at: new Date(started).toISOString(),
                duration_ms: Date.now() - started,
              },
            });
        });
      return Error(phase + " (exit 1): " + failure.output_excerpt + "\n" + failure.log_path);
    };

    const config = kind ? installedInstance(root) : resolveInstance(root);
    const selection = config && resolveVerificationForRepo(config, snap.repo);
    const stages = selection?.stages ?? [];
    const actualEnvironment = values.isolated ? "isolated" : (selection?.environment ?? "worktree");
    environment = actualEnvironment;
    const timeoutMs = config?.verification.value.timeout_ms ?? defaultVerificationTimeout;
    logDir = verificationLogDirectory(
      root,
      config?.verification.value.failure_log_retention_days ?? 7,
      snap.task_id,
    );
    if (!kind && !stages.length) throw new Error(missingVerificationStages(snap.repo));
    if ((!kind || modern) && !snap.freeze_seq)
      throw new Error("Freeze the confirmed specification before verification");
    if (!kind && config)
      policyDigest = verificationPolicy(root, snap.repo, snap.head, config, environment, snap.dir);
    const commonEnv = {
      FORGE_VERIFICATION_SCOPES: enterVerificationScope(root, { task: snap.task_id, head: snap.head }),
      FORGE_VERIFY_ACTIVE_SHA: snap.head,
      FORGE_VERIFY_ENVIRONMENT: environment,
      GIT_TERMINAL_PROMPT: "0",
    };
    if (!kind && config) {
      schedule = new VerificationSchedule(
        ledger,
        snap,
        logDir,
        started,
        actualEnvironment === "isolated" ? timeoutMs : 10_000,
      );
      schedule.acquire(Boolean(values.replace), config.verification.value.max_concurrent);
      recheckExecution(ledger, snap);
    }
    let baseEnv: NodeJS.ProcessEnv = { ...checkoutEnvironment(), ...commonEnv };
    phase = "fixture preparation";
    if (values.fixtureEnv?.length) {
      temporary = createTemporaryDirectory(snap.dir);
      fixtures = copyVerificationFixtures(temporary, values.fixtureEnv);
    }
    schedule?.checkpoint();
    function recheckPolicy() {
      if (
        policyDigest &&
        verificationPolicy(root, snap.repo, snap.head, resolveInstance(root), actualEnvironment, snap.dir) !==
          policyDigest
      )
        throw new Error("Configured verification inputs changed during this run");
    }
    function checkStageDirectories() {
      if (!kind && config)
        for (const id of stages) {
          const stage = config.stages.get(id)!;
          const action = config.actions.get(stage.value.action)!;
          try {
            verificationStageCwd(root, snap.repo, dir, action.value.cwd, config.repos);
          } catch (error) {
            throw new Error(
              `Repository "${snap.repo}", verification stage "${id}", extensions.actions.${action.id}.cwd: ${(error as Error).message}`,
            );
          }
        }
    }
    function prepareGit(argv: string[], cwd: string, env: NodeJS.ProcessEnv, current: VerificationSchedule) {
      const journal = new VerificationLog(logDir!, current.lease);
      try {
        const { code, termination } = journal.run(argv, cwd, env, timeoutMs);
        current.checkpoint();
        const output: Buffer[] = [];
        if (code) journal.read(0, (chunk) => output.push(Buffer.from(chunk)));
        return { code, stdout: "", stderr: Buffer.concat(output).toString().trimEnd() || termination };
      } finally {
        journal.dispose();
      }
    }
    function isolatedGit(cwd: string, args: string[]) {
      schedule?.checkpoint();
      const argv = ["git", "-c", "core.hooksPath=/dev/null", ...args];
      const env = {
        ...baseEnv,
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_ALLOW_PROTOCOL: "file",
        GIT_NO_LAZY_FETCH: "1",
        GIT_NO_REPLACE_OBJECTS: "1",
      };
      // The checkout commands are quiet and only their status and diagnostics
      // are consumed. Keep structured metadata output on the direct Git path.
      const preparesCheckout = args[0] === "init" || args[0] === "fetch" || args[0] === "checkout";
      const result =
        schedule && preparesCheckout
          ? prepareGit(argv, cwd, env, schedule)
          : runProcess(argv, { cwd, timeoutMs, env });
      schedule?.checkpoint();
      if (result.code) log(phase).note(result.stdout + "\n" + result.stderr);
      return result;
    }
    function worktreeGit(cwd: string, args: string[]) {
      schedule?.checkpoint();
      const result = runGit(cwd, args);
      schedule?.checkpoint();
      return result;
    }
    if (environment === "isolated") {
      phase = "checkout preparation";
      temporary ??= createTemporaryDirectory(snap.dir);
      dir = join(temporary, "checkout");
      const home = join(temporary, "home");
      mkdirSync(home, { mode: 0o700 });
      baseEnv = {
        PATH: process.env.PATH,
        LANG: process.env.LANG,
        HOME: home,
        TMPDIR: temporary,
        GIT_CONFIG_NOSYSTEM: "1",
        ...commonEnv,
      };
      mkdirSync(dir);
      checkoutLocalRevision(snap.dir, dir, snap.head, isolatedGit);
      phase = "gitlink preparation";
      materializeGitlinks(snap.dir, dir, snap.head, isolatedGit);
    }
    phase = "stage directory preflight";
    checkStageDirectories();
    if (environment === "isolated") {
      phase = "dependency installation";
      if (["bun.lock", "bun.lockb"].some((lock) => existsSync(join(dir, lock)))) {
        const cache = process.env.BUN_INSTALL_CACHE_DIR;
        const installArgs = [process.execPath, "install", "--frozen-lockfile", "--ignore-scripts"];
        if (cache) installArgs.push("--cache-dir", resolve(cache), "--backend=copyfile");
        if (values.offline) installArgs.push("--offline");
        const install = log(phase).run(installArgs, dir, baseEnv, timeoutMs);
        schedule?.checkpoint();
        if (install.code)
          throw new Error("Cannot install locked verification dependencies (exit " + install.code + ")");
        finishLog(phase, false);
      } else if (
        !existsSync(join(dir, "node_modules")) &&
        ["package-lock.json", "pnpm-lock.yaml", "yarn.lock"].some((lock) => existsSync(join(dir, lock)))
      ) {
        throw new Error(
          "Isolated verification cannot install dependencies without a Bun lockfile; use environment: worktree with existing project dependencies and rerun without --isolated",
        );
      }
    }
    const checkGit = environment === "isolated" ? isolatedGit : worktreeGit;
    phase = "checkout preflight";
    const worktreeGitlinks =
      environment === "worktree" ? snapshotCheckoutGitlinks(dir, snap.head, checkGit) : undefined;
    if (policyDigest && config && selection) {
      phase = "receipt reuse";
      const policies = new Map<VerificationEnvironment, string>([[actualEnvironment, policyDigest]]);
      const expectedPolicy = (candidate?: string) => {
        if (candidate !== "isolated" && candidate !== selection.environment) return undefined;
        if (!policies.has(candidate))
          policies.set(
            candidate,
            verificationPolicy(root, snap.repo, snap.head, config, candidate, snap.dir),
          );
        return policies.get(candidate);
      };
      const worktree = worktreeGitlinks && { checkout: dir, gitlinks: worktreeGitlinks };
      const candidateKey = verificationReuseKey(
        policyDigest,
        Boolean(values.offline),
        fixtures?.digests ?? {},
        worktree,
      );
      reuseKey = candidateKey;
      const receipt = ledger.db
        .transaction(() => {
          schedule?.checkpoint();
          const candidate = findReusableReceipt(
            ledger,
            snap,
            actualEnvironment,
            stages,
            expectedPolicy,
            candidateKey,
          );
          if (!candidate) return;
          fixtures?.verify();
          recheckExecution(ledger, snap);
          recheckPolicy();
          if (worktreeGitlinks) recheckCheckoutGitlinks(dir, worktreeGitlinks, checkGit);
          return candidate;
        })
        .deferred();
      if (receipt) {
        withImmediateTx(ledger.db, () => schedule?.complete());
        return {
          ok: true,
          reused: true,
          receipt_seq: receipt.seq,
          task_id: snap.task_id,
          head: snap.head,
          results: receipt.results,
        };
      }
    }
    Object.assign(baseEnv, fixtures?.env);
    phase = "checkout preflight";
    recheckExecution(ledger, snap);
    const checkoutGitlinks = worktreeGitlinks ?? snapshotCheckoutGitlinks(dir, snap.head, checkGit);

    if (kind) {
      phase = kind;
      const executable = executableFor(argv, dir, root, baseEnv);
      if (!executable) throw new Error("Expected an executable verification runner for " + kind);
      const child = log(phase).run([executable, ...argv.slice(1)], dir, baseEnv, timeoutMs);
      results.push({
        kind,
        stage: phase,
        command: redactArguments(argv),
        exit_code: child.code,
        termination: child.termination,
        ...finishLog(phase, child.code !== 0 || !!child.termination, true),
      });
    } else if (config) {
      for (const id of stages) {
        schedule?.checkpoint();
        phase = "stage " + id;
        const stage = config.stages.get(id)!;
        const action = config.actions.get(stage.value.action)!;
        let termination: string | undefined;
        const code = runInstanceStage(root, id, {
          checkout: dir,
          head: snap.head,
          task: snap.task_id,
          repo: snap.repo,
          config,
          environment,
          env: baseEnv,
          log: log(phase),
          onResult: (result) => {
            termination = result.termination;
          },
        });
        schedule?.checkpoint();
        const result: StageResult = {
          kind: "verify",
          stage: id,
          action: stage.value.action,
          command: ["forge", "instance", "run", id],
          options_sha256: createHash("sha256")
            .update(JSON.stringify([action.value, stage.value.options]))
            .digest("hex"),
          exit_code: code,
          termination,
          ...finishLog(phase, code !== 0, false, {
            checkout: dir,
            bindParser: () =>
              stage.value.failure_parser
                ? lockedFailureParser(
                    root,
                    snap.repo,
                    snap.head,
                    config,
                    actualEnvironment,
                    id,
                    snap.dir,
                    dir,
                    policyDigest!,
                  )
                : undefined,
          }),
        };
        const waiver =
          code !== 0 &&
          termination === "" &&
          waiverForStage(
            listWaivers(ledger, { task: snap.task_id }),
            snap,
            result,
            { policy_sha256: policyDigest, environment },
            targetedTestReceipt(ledger, snap, snap.floors.test),
          );
        if (waiver)
          Object.assign(result, { waiver_id: waiver.waiver_id, waiver_approval_seq: waiver.approval_seq });
        results.push(result);
        if (code !== 0 && !waiver) break;
      }
    }
    phase = "post-execution checks";
    schedule?.checkpoint();
    fixtures?.verify();
    const current = checkGit(dir, ["rev-parse", "HEAD"]);
    const changes = checkGit(dir, [
      "status",
      "--porcelain",
      "--untracked-files=no",
      "--ignore-submodules=untracked",
    ]);
    if (current.code || current.stdout.trim() !== snap.head || changes.code || changes.stdout)
      throw new Error("Verification changed the " + environment + " checkout revision or tracked inputs");
    recheckCheckoutGitlinks(dir, checkoutGitlinks, checkGit);
    let ok = kind ? results[0].exit_code === 0 && !results[0].termination : false;
    saveReceipt(() => {
      recheckExecution(ledger, snap);
      recheckPolicy();
      recordAborted = undefined;
      if (!kind) {
        const waivers = results.some((result) => result.waiver_id)
          ? listWaivers(ledger, { task: snap.task_id })
          : [];
        const targeted = waivers.length ? targetedTestReceipt(ledger, snap, snap.floors.test) : undefined;
        ok =
          fullVerificationStatus(
            "pass",
            { stages: results, policy_sha256: policyDigest, environment },
            stages,
            policyDigest,
            (result) => {
              if (
                targeted === undefined ||
                !waiverReferenceValid(waivers, snap, result, Infinity, {
                  policy_sha256: policyDigest,
                  environment,
                })
              )
                return false;
              result.targeted_seq = targeted;
              return true;
            },
          ) === "pass";
        recordRun(ok);
      } else {
        const [{ kind: _kind, ...meta }] = results;
        ledger.recordEvidence({
          task_id: snap.task_id,
          repo: snap.repo,
          branch: snap.branch,
          sha: snap.head,
          kind,
          source: "tool",
          actor: "tool",
          status: ok ? "pass" : "fail",
          summary: kind + " verification",
          meta: {
            ...meta,
            ...fixtureMetadata(),
            duration_ms: Date.now() - started,
            started_at: new Date(started).toISOString(),
            mode: "targeted",
            freeze_seq: snap.freeze_seq,
            review_task_id: snap.task_id,
            review_floor_seq: snap.floors.review,
          },
        });
      }
    });
    return { ok, task_id: snap.task_id, head: snap.head, results };
  } catch (error) {
    if (error instanceof VerificationSchedulingError) throw error;
    schedule?.checkpoint();
    throw recordAborted ? recordAborted(error) : error;
  } finally {
    try {
      for (const journal of logs.values()) journal.dispose();
    } finally {
      try {
        if (temporary) rmSync(temporary, { recursive: true, force: true });
      } finally {
        try {
          schedule?.dispose();
        } finally {
          ledger.closeDb();
        }
      }
    }
  }
}
