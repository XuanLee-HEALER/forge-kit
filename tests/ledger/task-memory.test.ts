import { confirmFixtureSpec } from "../helpers/spec-confirmation";
import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { snapshot } from "../helpers/ledger-snapshot";
import {
  configureReceipts,
  fixtureSecret,
  memoryFixture,
  openChildNoRepos,
  recordReceipt,
  safeOutput,
  syncFixturePr,
} from "./memory-fixture";
import { candidateCli, childSession, parentSession, withParentFixture } from "./parent-fixture";
import { reviewSession } from "../helpers/review-session";

const timeout = 50_000;
const assumptions = "\n\n## Assumptions & Missing Inputs\n- NONE\n";

test(
  "M01 memory reads authoritative ordered state through the public command without writing",
  () =>
    withParentFixture((f) => {
      const m = memoryFixture(f);
      const id = "ordered-parent";
      const [ledgerHelp, memoryHelp] = [[], ["memory"]].map((args) =>
        f.call(parentSession, ...args, "--help"),
      );
      for (const help of [ledgerHelp, memoryHelp]) {
        expect(help.code, help.err).toBe(0);
        expect(help.out).toMatch(/memory\b/);
      }
      for (const flag of ["--json", "--refresh"]) expect(memoryHelp.out).toContain(flag);
      expect(readFileSync(join(import.meta.dir, "../../src/cli/ledger/command-help.ts"), "utf8")).toMatch(
        /memory[^\n]*--json[^\n]*--refresh/,
      );

      f.open(parentSession, id);
      m.removeCache(id);
      const initialTip = f.status(id).task.tip_hash;
      expect(m.query(id)).toMatchObject({
        task: { task_id: id, title: id, status: "OPEN", endpoint: "local", verification_depth: "targeted" },
        parent_task_id: null,
        parent_title: null,
        children: [],
        pending_absorb: [],
        decisions: [],
        blockers: [],
        repos: [],
        memory_path: m.memoryPath(id),
      });
      expect(existsSync(join(f.s.work, m.memoryPath(id)))).toBe(false);
      expect(f.status(id).task.tip_hash).toBe(initialTip);

      const [other, app] = ["other", "app"].map((name) => {
        const r = f.repo(name);
        const branch = `topic/${name}`;
        r.git("switch", "-c", branch);
        const head = r.commit(branch, `initial-${name}`);
        f.ledger(
          parentSession,
          "attach",
          id,
          "--repo",
          name,
          "--branch",
          branch,
          "--base",
          r.base,
          "--head",
          head,
        );
        return r;
      });
      for (const child of ["ordered-z", "ordered-a", "ordered-b"])
        f.open(childSession, child, "local", "--parent", id);
      // The tied creation times exercise the ID tie-breaker independently of insertion and event order.
      const db = new Database(join(f.s.work, ".workbench/ledger/ledger.sqlite"));
      try {
        db.run(
          `UPDATE tasks SET created_at = CASE task_id WHEN 'ordered-b' THEN '2025-01-01' ELSE '2025-02-01' END WHERE parent_task_id = 'ordered-parent'`,
        );
      } finally {
        db.close();
      }
      const old = f.ledger(parentSession, "decide", id, "--key", "delivery", "--summary", "Old decision");
      const second = f.ledger(
        parentSession,
        "decide",
        id,
        "--key",
        "quality",
        "--summary",
        "Run the contract",
      );
      const revised = f.ledger(
        parentSession,
        "decide",
        id,
        "--key",
        "delivery",
        "--summary",
        "Use local delivery",
        "--supersedes",
        String(old.seq),
      );
      for (const [action, key, summary] of [
        ["open", "B-old", "Old blocker detail"],
        ["open", "B-live", "Awaiting test data"],
        ["close", "B-old", "Old blocker cleared"],
      ])
        f.ledger(parentSession, "blocker", id, action, "--id", key, "--summary", summary);

      const file = join(f.s.work, m.memoryPath(id));
      m.removeCache(id);
      const before = snapshot(f.s.work);
      const initial = m.query(id);
      expect(initial.repos.map((repo: { repo: string }) => repo.repo)).toEqual([app.name, other.name]);
      expect(initial.children.map((child: { task_id: string }) => child.task_id)).toEqual([
        "ordered-b",
        "ordered-a",
        "ordered-z",
      ]);
      expect(initial.decisions).toMatchObject([
        { seq: second.seq, key: "quality", summary: "Run the contract" },
        { seq: revised.seq, key: "delivery", summary: "Use local delivery" },
      ]);
      expect(initial.blockers).toMatchObject([{ blocker_id: "B-live", summary: "Awaiting test data" }]);
      expect(initial.markdown).not.toMatch(/Old decision|Old blocker detail|Old blocker cleared/);
      const human = f.call(parentSession, "memory", id);
      expect(human.code, human.err).toBe(0);
      expect(human.out.trimEnd()).toBe(initial.markdown.trimEnd());
      expect(m.query("ordered-a")).toMatchObject({ parent_task_id: id, parent_title: id });
      expect(existsSync(file)).toBe(false);

      const liveHead = app.commit("topic/app", "unregistered-head");
      const advanced = m.query(id);
      expect(advanced.repos[0]).toMatchObject({
        head_sha: initial.repos[0].head_sha,
        live_head_sha: liveHead,
      });
      expect(advanced.markdown).toContain(liveHead);
      for (const contents of ["# Forged memory", "not a valid projection\u0000"]) {
        writeFileSync(file, contents);
        expect(m.query(id)).toEqual(advanced);
        expect(readFileSync(file, "utf8")).toBe(contents);
      }
      const unknown = f.call(parentSession, "memory", `missing-${fixtureSecret}`, "--json", "--refresh");
      expect(unknown.code).toBe(1);
      expect(unknown.out).toBe("");
      expect(unknown.err).toMatch(/not found|unknown|不存在|未找到/i);
      safeOutput(unknown.err);
      expect(existsSync(dirname(join(f.s.work, m.memoryPath(`missing-${fixtureSecret}`))))).toBe(false);
      expect(snapshot(f.s.work)).toEqual(before);
    }),
  timeout,
);

function fullSpec(
  f: Parameters<Parameters<typeof withParentFixture>[0]>[0],
  directory: string,
  text: string,
) {
  const path = f.s.privateFile(`${directory}/ssot.md`, text + assumptions);
  f.s.privateFile(`${directory}/tech-spec.md`, "Test the frozen declaration.\n");
  f.s.privateFile(`${directory}/test-spec.md`, "Check the declaration by its digest.\n");
  return path;
}

test(
  "M02 memory only extracts trusted frozen specifications and recovers from drift and amendment",
  () =>
    withParentFixture(async (f) => {
      const m = memoryFixture(f);
      const id = "spec-identity";
      const defaultDir = `.workbench/specs/${id}`;
      const customDir = ".workbench/specs/confirmed-contract";
      const draft = "# Original declaration\n\n- INV-07 Keep the recorded version.\n\nBODY-SENTINEL-ORIGINAL";
      f.open(parentSession, id, "local", "--depth", "full");
      const defaultFile = fullSpec(f, defaultDir, draft);
      confirmFixtureSpec(f.s.work, id, parentSession);
      f.ledger(parentSession, "decide", id, "--key", "review", "--summary", "Keep the verified range");
      expect(m.query(id).spec).toMatchObject({ title: null, reason: expect.any(String) });
      f.ledger(parentSession, "freeze", id);
      expect(m.currentCache(id).spec).toMatchObject({ state: "FROZEN", title: "Original declaration" });
      expect(m.query(id).markdown).toContain("Keep the recorded version");
      expect(JSON.stringify(m.query(id))).not.toContain("BODY-SENTINEL-ORIGINAL");

      const customText =
        "# Registered declaration\n\n## INV-08 Persist the contract\n\nBODY-SENTINEL-REGISTERED";
      const file = fullSpec(f, customDir, customText);
      f.ledger(
        parentSession,
        "amend",
        id,
        "--scope",
        "requirement",
        "--reason",
        "Choose the registered draft",
        "--spec-dir",
        customDir,
      );
      expect(m.currentCache(id).spec).toMatchObject({
        state: "AMENDED",
        title: null,
        reason: expect.any(String),
      });
      expect(f.call(parentSession, "freeze", id, "--spec-dir", customDir).code).toBe(1);
      confirmFixtureSpec(f.s.work, id, parentSession);
      f.ledger(parentSession, "freeze", id, "--spec-dir", customDir);
      const trusted = m.currentCache(id);
      expect(trusted.spec).toMatchObject({
        state: "FROZEN",
        spec_dir: customDir,
        title: "Registered declaration",
      });
      expect(trusted.markdown).toContain("Persist the contract");
      expect(JSON.stringify(trusted)).not.toMatch(/BODY-SENTINEL|Original declaration/);

      const original = readFileSync(file);
      function missingSummary() {
        const current = m.query(id);
        expect(current.spec).toMatchObject({
          state: "FROZEN",
          title: null,
          reason: expect.stringMatching(/\S/),
        });
        expect(JSON.stringify(current)).not.toMatch(/Registered declaration|BODY-SENTINEL|OUTSIDE-SPEC/);
        expect(current.markdown).toContain("Keep the verified range");
        return current.spec.reason;
      }
      rmSync(file);
      const absent = missingSummary();
      writeFileSync(file, "# Changed declaration\n\n## INV-08 Untrusted drift\n");
      expect(missingSummary()).not.toBe(absent);
      writeFileSync(file, original);
      if (process.getuid?.() !== 0) {
        chmodSync(file, 0o000);
        try {
          missingSummary();
        } finally {
          chmodSync(file, 0o600);
        }
      }

      // A blocked FIFO writer proves the out-of-workbench target was never opened for reading.
      const outside = join(f.s.root, "outside-spec");
      mkdirSync(outside);
      const probe = join(outside, "ssot.md");
      const observed = join(outside, "read-observed");
      f.s.ok(["mkfifo", probe]);
      const writer = Bun.spawn([
        "/bin/sh",
        "-c",
        'printf "%s" OUTSIDE-SPEC > "$1"; touch "$2"',
        "probe",
        probe,
        observed,
      ]);
      try {
        rmSync(file);
        symlinkSync(probe, file);
        missingSummary();
        expect(existsSync(observed)).toBe(false);
        expect(writer.exitCode).toBeNull();
        rmSync(file);
        writeFileSync(file, original);

        const directory = dirname(file);
        renameSync(directory, `${directory}-saved`);
        symlinkSync(outside, directory);
        missingSummary();
        expect(existsSync(observed)).toBe(false);
        expect(writer.exitCode).toBeNull();
        rmSync(directory);
        renameSync(`${directory}-saved`, directory);
      } finally {
        writer.kill();
        await writer.exited;
      }
      expect(m.query(id)).toEqual(trusted);
      expect(readFileSync(defaultFile, "utf8")).toBe(draft + assumptions);

      const light = "lightweight-spec";
      f.open(parentSession, light);
      f.s.privateFile(`.workbench/specs/${light}/scope.md`, "Validate the small scope." + assumptions);
      f.ledger(parentSession, "freeze", light);
      expect(m.currentCache(light).spec).toMatchObject({
        state: "FROZEN",
        title: null,
        reason: expect.any(String),
      });

      const big = "oversized-spec";
      f.open(parentSession, big, "local", "--depth", "full");
      fullSpec(f, `.workbench/specs/${big}`, "# Oversized declaration\n\n" + "Long body ".repeat(110_000));
      confirmFixtureSpec(f.s.work, big, parentSession);
      f.ledger(parentSession, "freeze", big);
      expect(m.currentCache(big).spec).toMatchObject({
        state: "FROZEN",
        title: null,
        reason: expect.any(String),
      });
      expect(m.query(big).markdown).not.toContain("Oversized declaration");
    }),
  timeout,
);

test(
  "M05 memory applies UTF-8 limits after redaction and safely replaces the explicit refresh destination",
  () =>
    withParentFixture((f) => {
      const m = memoryFixture(f);
      const id = "memory-budget";
      f.open(parentSession, id, "local", "--depth", "full", "--title", `保留任务标题 ${fixtureSecret}`);
      const short = m.query(id);
      expect(short.markdown).toContain("保留任务标题");
      expect(Buffer.byteLength(short.markdown)).toBeLessThanOrEqual(4096);

      const repos = ["app", "other", "fresh"].map((name) => {
        const repo = f.repo(name);
        const branch = `memo/${name}`;
        repo.git("switch", "-c", branch);
        const head = repo.commit(branch, "capture");
        f.ledger(
          parentSession,
          "attach",
          id,
          "--repo",
          name,
          "--branch",
          branch,
          "--base",
          repo.base,
          "--head",
          head,
        );
        f.ledger(
          parentSession,
          "record",
          id,
          "--repo",
          name,
          "--branch",
          branch,
          "--sha",
          head,
          "--kind",
          "deploy",
          "--status",
          "pass",
          "--summary",
          `部署记录 ${fixtureSecret}`,
          "--meta",
          JSON.stringify({ raw: "PAYLOAD-SENTINEL", command: "do not expose the full command" }),
        );
        return { name, branch };
      });
      const pending = "child-budget-pending";
      openChildNoRepos(f, pending, id);
      const childIds = [
        pending,
        ...Array.from({ length: 14 }, (_, index) => `child-budget-${String(index).padStart(2, "0")}`),
      ];
      for (const child of childIds.slice(1))
        f.open(
          childSession,
          child,
          "local",
          "--parent",
          id,
          "--title",
          `子任务 ${"说明".repeat(220)} ${fixtureSecret}`,
        );
      f.ledger(
        parentSession,
        "blocker",
        id,
        "open",
        "--id",
        "B-KEEP",
        "--summary",
        `关键阻断 ${fixtureSecret}`,
      );
      for (let index = 0; index < 10; index++) {
        f.ledger(
          parentSession,
          "decide",
          id,
          "--key",
          `option-${index}`,
          "--summary",
          `分支说明 ${"字".repeat(1349)} ${fixtureSecret} ${"尾".repeat(300)}`,
        );
      }
      fullSpec(
        f,
        `.workbench/specs/${id}`,
        `# 规格 ${fixtureSecret}\n\n- INV-03 ${"规".repeat(1340)} ${fixtureSecret}\n\nBODY-SENTINEL`,
      );
      confirmFixtureSpec(f.s.work, id, parentSession);
      f.ledger(parentSession, "freeze", id);

      const file = join(f.s.work, m.memoryPath(id));
      const fresh = m.query(id, "--refresh");
      const cli = f.call(parentSession, "memory", id);
      expect(cli.code, cli.err).toBe(0);
      expect(cli.out.trimEnd()).toBe(fresh.markdown.trimEnd());
      expect(fresh.memory_path).toBe(m.memoryPath(id));
      const bytes = m.cache(id);
      expect(bytes.byteLength).toBeLessThanOrEqual(4096);
      expect(new TextDecoder("utf-8", { fatal: true }).decode(bytes)).toBe(fresh.markdown);
      for (const output of [JSON.stringify(fresh), fresh.markdown, cli.out, bytes.toString()]) {
        safeOutput(output);
        expect(output).not.toMatch(/PAYLOAD-SENTINEL|BODY-SENTINEL|do not expose the full command/);
      }
      expect(fresh.markdown).toMatch(/省略|截断|omitt|truncat/i);
      expect(fresh.markdown).toMatch(/(ledger )?(list|memory)/i);
      for (const marker of [id, "B-KEEP", pending, ...repos.map((repo) => repo.branch)]) {
        expect(fresh.markdown).toContain(marker);
      }
      expect(fresh.children.map((child: { task_id: string }) => child.task_id).sort()).toEqual(
        childIds.sort(),
      );
      expect(fresh.repos).toHaveLength(repos.length);
      expect(JSON.stringify(fresh)).not.toContain("字".repeat(1349));

      const outside = join(f.s.root, "outside-cache");
      mkdirSync(outside);
      const target = join(outside, "memory.md");
      writeFileSync(target, "outside cache sentinel");
      const rejectRefresh = () => {
        const rejected = f.call(parentSession, "memory", id, "--json", "--refresh");
        expect(rejected.code).toBe(1);
        expect(rejected.err).toMatch(/\S/);
        safeOutput(rejected.err);
        expect(readFileSync(target, "utf8")).toBe("outside cache sentinel");
      };
      const saved = `${file}.saved`;
      renameSync(file, saved);
      symlinkSync(target, file);
      rejectRefresh();
      rmSync(file);
      renameSync(saved, file);

      const directory = dirname(file);
      renameSync(directory, `${directory}-saved`);
      symlinkSync(outside, directory);
      rejectRefresh();
      rmSync(directory);
      renameSync(`${directory}-saved`, directory);
      expect(m.cache(id)).toEqual(bytes);

      if (process.getuid?.() !== 0) {
        chmodSync(directory, 0o500);
        try {
          rejectRefresh();
          expect(m.cache(id)).toEqual(bytes);
        } finally {
          chmodSync(directory, 0o700);
        }
      }
      expect(m.query(id, "--refresh")).toEqual(fresh);
      expect(m.cache(id)).toEqual(bytes);
    }),
  timeout,
);

test(
  "M03 memory classifies real evidence per registered branch, head and freeze",
  () =>
    withParentFixture((f) => {
      const m = memoryFixture(f);
      const id = "versioned-evidence";
      f.open(parentSession, id);
      configureReceipts(f.s);
      const [a, b] = ["app", "other"].map((name) => {
        const repo = f.repo(name);
        const branch = `evidence/${name}`;
        repo.git("switch", "-c", branch);
        const head = repo.commit(branch, `change-${name}`);
        f.ledger(
          parentSession,
          "attach",
          id,
          "--repo",
          name,
          "--branch",
          branch,
          "--base",
          repo.base,
          "--head",
          head,
        );
        return { repo: name, branch, head, git: repo };
      });
      function review(binding: typeof a, role = "quality") {
        const summary = `Confirmed ${binding.repo} ${role}`;
        const report = f.s.privateFile(`.workbench/runs/${id}/${binding.repo}-${role}.md`, summary);
        return f.ledger(
          parentSession,
          "review-record",
          id,
          "--repo",
          binding.repo,
          "--branch",
          binding.branch,
          "--base",
          binding.git.base,
          "--head",
          binding.head,
          "--role",
          role,
          "--status",
          "pass",
          "--summary",
          summary,
          "--report",
          report,
          "--session-id",
          reviewSession(`independent-${binding.repo}-${role}`),
        );
      }
      function verify(binding: typeof a, ...extra: string[]) {
        return f.invoke(
          candidateCli,
          parentSession,
          ["verify", "--task", id, "--repo", binding.repo, "--cwd", binding.git.dir, ...extra],
          binding.git.dir,
        );
      }
      function all(binding: typeof a) {
        const result = verify(binding, "--mode", "all");
        expect(result.code, result.err + result.out).toBe(0);
        expect(JSON.parse(result.out)).toMatchObject({
          ok: true,
          head: binding.head,
          results: [{ exit_code: 0 }],
        });
      }
      function evidence(binding: typeof a) {
        review(binding);
        all(binding);
        recordReceipt(f, id, binding, "fat", `FAT confirmed for ${binding.repo}`);
        recordReceipt(f, id, binding, "deploy", `Deployment confirmed for ${binding.repo}`);
      }
      function repo(name: string) {
        return m.currentCache(id).repos.find((entry: { repo: string }) => entry.repo === name);
      }
      function current(binding: typeof a) {
        const status = { sha: binding.head, status: "pass", freshness: "fresh" };
        expect(repo(binding.repo)).toMatchObject({
          repo: binding.repo,
          branch: binding.branch,
          base_sha: binding.git.base,
          head_sha: binding.head,
          reviews: expect.arrayContaining([expect.objectContaining({ role: "quality", ...status })]),
          verification: { ...status, depth: expect.any(String) },
          fat: { ...status, summary: `FAT confirmed for ${binding.repo}` },
          deployment: { ...status, summary: `Deployment confirmed for ${binding.repo}` },
        });
        const markdown = m.query(id).markdown;
        expect(markdown).toContain(binding.git.base.slice(0, 7));
        expect(markdown).toContain(binding.head.slice(0, 7));
      }
      f.s.privateFile(`.workbench/specs/${id}/scope.md`, "Record real evidence." + assumptions);
      f.ledger(parentSession, "freeze", id, "--lock-tests", "contract.ts");
      evidence(a);
      evidence(b);
      review(a, "business");
      expect(repo(a.repo).reviews).toContainEqual(
        expect.objectContaining({ role: "business", status: "pass" }),
      );
      current(a);
      current(b);

      const old = a.head;
      a.head = a.git.commit(a.branch, "registered-successor");
      f.ledger(parentSession, "attach", id, "--repo", a.repo, "--branch", a.branch, "--head", a.head);
      expect(repo(a.repo)).toMatchObject({
        head_sha: a.head,
        reviews: expect.arrayContaining([
          expect.objectContaining({ role: "quality", sha: old, freshness: "stale" }),
        ]),
        verification: { sha: old, freshness: "stale" },
        fat: { sha: old, freshness: "stale" },
        deployment: { sha: old, freshness: "stale" },
      });
      current(b);

      const failing = verify(a, "--kind", "test", "--", "bun", "-e", "process.exit(9)");
      expect(failing.code).toBe(1);
      expect(repo(a.repo).verification).toMatchObject({ sha: a.head, status: "fail" });
      f.ledger(
        parentSession,
        "record",
        id,
        "--repo",
        a.repo,
        "--branch",
        a.branch,
        "--kind",
        "deploy",
        "--status",
        "pass",
        "--summary",
        "Missing version",
      );
      expect(repo(a.repo).deployment.freshness).not.toBe("fresh");
      evidence(a);
      current(a);
      current(b);

      f.ledger(
        parentSession,
        "amend",
        id,
        "--scope",
        "requirement",
        "--reason",
        "Start a new verification round",
      );
      f.ledger(parentSession, "freeze", id);
      expect(repo(a.repo).verification.freshness).not.toBe("fresh");
      expect(repo(a.repo).fat.freshness).not.toBe("fresh");
      const narrow = verify(a, "--kind", "lint", "--", "bun", "--version");
      expect(narrow.code, narrow.err + narrow.out).toBe(0);
      expect(repo(a.repo).verification).toMatchObject({ sha: a.head, kind: "lint", status: "pass" });
      expect(repo(a.repo).verification.freshness).not.toBe("fresh");
      evidence(a);
      current(a);

      const previousBranch = a.branch;
      f.ledger(
        parentSession,
        "detach",
        id,
        "--repo",
        a.repo,
        "--branch",
        previousBranch,
        "--reason",
        "Replace the work branch",
      );
      a.branch = "evidence/replacement";
      a.git.git("switch", "-c", a.branch);
      f.ledger(
        parentSession,
        "attach",
        id,
        "--repo",
        a.repo,
        "--branch",
        a.branch,
        "--base",
        a.git.base,
        "--head",
        a.head,
      );
      const moved = repo(a.repo);
      expect(moved.branch).toBe(a.branch);
      expect(moved.verification.freshness).not.toBe("fresh");

      const full = "full-depth-evidence";
      const fullHead = a.git.branchHead(previousBranch);
      a.git.git("switch", previousBranch);
      f.open(parentSession, full, "local", "--depth", "full");
      f.ledger(
        parentSession,
        "attach",
        full,
        "--repo",
        a.repo,
        "--branch",
        previousBranch,
        "--base",
        a.git.base,
        "--head",
        fullHead,
      );
      fullSpec(
        f,
        `.workbench/specs/${full}`,
        "# Full verification requirement\n\n- INV-01 Verification covers configured stages.",
      );
      confirmFixtureSpec(f.s.work, full, parentSession);
      f.ledger(parentSession, "freeze", full);
      const targeted = f.invoke(
        candidateCli,
        parentSession,
        [
          "verify",
          "--task",
          full,
          "--repo",
          a.repo,
          "--kind",
          "test",
          "--",
          "bun",
          "-e",
          "console.log('executed targeted check')",
        ],
        a.git.dir,
      );
      expect(targeted.code, targeted.err + targeted.out).toBe(0);
      const proof = m.currentCache(full).repos[0].verification;
      expect(proof).toMatchObject({ sha: fullHead, depth: "targeted", status: "pass" });
      expect(proof.freshness).not.toBe("fresh");
    }),
  timeout,
);

test(
  "M06 cache publication follows the ordinary ledger event stream and recovers after a write failure",
  () =>
    withParentFixture((f) => {
      const m = memoryFixture(f);
      const id = "cache-lifecycle";
      const repo = f.repo("app");
      const branch = "memory/lifecycle";
      repo.git("switch", "-c", branch);
      let head = repo.commit(branch, "candidate");
      const change = (event: string, sub: string, ...args: string[]) =>
        m.change(id, parentSession, [event], sub, id, ...args);
      change("TASK_OPENED", "open", "--title", id, "--endpoint", "pr", "--depth", "targeted");
      change(
        "REPO_ATTACHED",
        "attach",
        "--repo",
        repo.name,
        "--branch",
        branch,
        "--base",
        repo.base,
        "--head",
        head,
      );
      f.s.privateFile(`.workbench/specs/${id}/scope.md`, "Test the ordinary cache lifecycle." + assumptions);
      change("SPEC_FROZEN", "freeze", "--lock-tests", "contract.ts");
      const first = change("DECISION_LOCKED", "decide", "--key", "route", "--summary", "Initial route");
      change(
        "DECISION_SUPERSEDED",
        "decide",
        "--key",
        "route",
        "--summary",
        "Confirmed route",
        "--supersedes",
        String(first.seq),
      );
      change("BLOCKER_OPENED", "blocker", "open", "--id", "B-HOLD", "--summary", "Wait for fixture");
      change("BLOCKER_CLOSED", "blocker", "close", "--id", "B-HOLD", "--summary", "Fixture arrived");
      change("SPEC_AMENDED", "amend", "--scope", "test_spec", "--reason", "Restate the executable check");
      change("SPEC_FROZEN", "freeze");
      head = repo.commit(branch, "replacement");
      change("REPO_ATTACHED", "attach", "--repo", repo.name, "--branch", branch, "--head", head);

      const report = f.s.privateFile(`.workbench/runs/${id}/review.md`, "Inspected this range.\n");
      change(
        "EVIDENCE_CAPTURED",
        "review-record",
        "--repo",
        repo.name,
        "--branch",
        branch,
        "--base",
        repo.base,
        "--head",
        head,
        "--role",
        "quality",
        "--status",
        "pass",
        "--summary",
        "Independent review",
        "--report",
        report,
        "--session-id",
        reviewSession("fixture-reviewer"),
      );
      const beforeVerify = f.status(id).events.length;
      const result = f.invoke(
        candidateCli,
        parentSession,
        ["verify", "--task", id, "--repo", repo.name, "--mode", "all"],
        repo.dir,
      );
      expect(result.code, result.err + result.out).toBe(0);
      expect(f.status(id).events.slice(beforeVerify)).toMatchObject([{ event_type: "EVIDENCE_CAPTURED" }]);
      m.currentCache(id);

      configureReceipts(f.s);
      for (const kind of ["fat", "deploy"])
        change(
          "EVIDENCE_CAPTURED",
          "record",
          "--repo",
          repo.name,
          "--branch",
          branch,
          "--sha",
          head,
          "--kind",
          kind,
          "--status",
          "pass",
          "--summary",
          `${kind} observed`,
        );
      syncFixturePr(f, id, repo.name, branch, head);
      m.currentCache(id);
      change("HANDOFF_RECORDED", "handoff");
      expect(m.query(id).task.status).toBe("HANDED_OFF");
      change("TASK_RESUMED", "resume", "--reason", "One more adjustment");
      expect(m.query(id).task.status).toBe("OPEN");
      change(
        "TASK_CLOSED",
        "close",
        "--force-incomplete",
        "--reason",
        "Fixture finalization",
        "--no-archive",
      );
      change("TASK_REOPENED", "reopen", "--reason", "Verify reopening");

      const bytes = m.cache(id);
      const directory = dirname(join(f.s.work, m.memoryPath(id)));
      const before = f.status(id);
      renameSync(directory, `${directory}-saved`);
      writeFileSync(directory, "block cache publication");
      try {
        f.ledger(
          parentSession,
          "decide",
          id,
          "--key",
          "recovery",
          "--summary",
          "Durable while cache is unavailable",
        );
        expect(f.status(id).events.slice(before.events.length)).toMatchObject([
          { event_type: "DECISION_LOCKED" },
        ]);
        expect(f.status(id).task.tip_hash).not.toBe(before.task.tip_hash);
        expect(m.query(id).markdown).toContain("Durable while cache is unavailable");
        expect(readFileSync(join(`${directory}-saved`, "memory.md"))).toEqual(bytes);
      } finally {
        rmSync(directory);
        renameSync(`${directory}-saved`, directory);
      }
      expect(m.cache(id)).toEqual(bytes);
      const committed = snapshot(f.s.work);
      m.query(id, "--refresh");
      expect(m.currentCache(id).markdown).toContain("Durable while cache is unavailable");
      expect(snapshot(f.s.work)).toEqual(committed);
    }),
  timeout,
);
