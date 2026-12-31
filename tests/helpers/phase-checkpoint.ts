import { expect } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parse, stringify } from "yaml";
import type { EventRecord } from "../../src/ledger/base/types";
import { reviewSession } from "./review-session";
import { sandbox } from "./sandbox";
import { success } from "./lifecycle-fixture";

export const phaseSession = "fixture-main";
export const phaseRoles = ["business", "quality"];
export const phaseStages = ["build", "test", "docs"];

function fixture(s: ReturnType<typeof sandbox>, roles = phaseRoles, thirdRepo = false) {
  s.fresh();
  s.env.FORGE_SESSION_ID = phaseSession;
  const call = (...args: string[]) => s.run([s.forge, ...args]);
  const ledger = (...args: string[]) => success(call("ledger", ...args));
  const original = parse(s.read(".workbench/workbench.yaml"));
  const tracePath = join(s.root, "trace.log");
  const codePath = join(s.root, "codes.json");
  function configure(codes = [0, 0, 0], policyChange = false) {
    writeFileSync(codePath, JSON.stringify(codes));
    const actions = Object.fromEntries(
      phaseStages.map((id, index) => [
        id,
        {
          purpose: "verify",
          argv: [
            "bun",
            "-e",
            `import {appendFileSync,readFileSync} from "node:fs";
appendFileSync(${JSON.stringify(tracePath)}, ${JSON.stringify(id + "\n")});
process.exit(JSON.parse(readFileSync(${JSON.stringify(codePath)}, "utf8"))[${index}]);` +
              (policyChange ? "\n// Revised policy" : ""),
          ],
        },
      ]),
    );
    s.privateFile(
      ".workbench/workbench.yaml",
      stringify({
        ...original,
        repos: ["service", "sibling", ...(thirdRepo ? ["third"] : [])],
        extensions: {
          actions,
          stages: Object.fromEntries(
            phaseStages.map((id) => [
              id,
              { action: id, ...(id === "build" ? {} : { depends_on: ["build"] }) },
            ]),
          ),
          delivery: { endpoint: "local" },
          verification: { environment: "worktree", stages: phaseStages },
          review: { required_roles: { full: roles } },
        },
      }),
    );
  }
  configure();
  function repo(name: string) {
    const dir = join(s.work, name);
    mkdirSync(dir);
    const git = (...args: string[]) => s.git(dir, ...args).trim();
    git("init", "-b", "main");
    git("config", "user.name", "Phase Fixture");
    git("config", "user.email", "fixture@example.invalid");
    const head = () => git("rev-parse", "HEAD");
    function commit(path: string, contents = path + "\n") {
      writeFileSync(join(dir, path), contents);
      git("add", "--", path);
      git("commit", "-m", "Fixture change " + path);
      return head();
    }
    commit("initial.txt", name);
    const base = commit("contract.txt", "Fixture contract\n");
    const branch = "feature/" + name;
    git("switch", "-c", branch);
    return { name, dir, branch, base, git, head, commit };
  }
  const primary = repo("service");
  const sibling = repo("sibling");
  const tertiary = thirdRepo ? repo("third") : undefined;
  type Repo = typeof primary;
  const target = (r: Repo) => ["--repo", r.name, "--branch", r.branch];
  const attachment = (r: Repo) => [...target(r), "--worktree", r.dir, "--base", r.base, "--head", r.head()];
  function open(id = "phase-fixture", targets = [primary], frozen = true) {
    ledger(
      "open",
      id,
      "--title",
      id,
      "--depth",
      "full",
      "--endpoint",
      "local",
      ...(targets[0] ? attachment(targets[0]) : []),
    );
    const attach = (r: Repo) => ledger("attach", id, ...attachment(r));
    for (const other of targets.slice(1)) attach(other);
    const specDir = ".workbench/specs/" + id;
    const ssot = s.privateFile(
      specDir + "/ssot.md",
      "Fixture requirement.\n\n## Assumptions & Missing Inputs\n- NONE\n",
    );
    const status = () => ledger("status", "--task", id, "--json");
    const events = (): EventRecord[] => status().events;
    function freeze() {
      const hooks = s.hook("UserPromptSubmit", { session_id: phaseSession, prompt: `确认规格 ${id}` });
      for (const hook of hooks) expect(hook.code, hook.text).toBe(0);
      expect(events().some((event) => event.event_type === "SPEC_CONFIRMED")).toBe(true);
      s.privateFile(specDir + "/tech-spec.md", "Fixture implementation.\n");
      s.privateFile(specDir + "/test-spec.md", "Fixture verification.\n");
      return ledger("freeze", id, "--lock-tests", "contract.txt").spec.freeze_seq as number;
    }
    if (frozen) freeze();
    function amend(refreeze = true, ...args: string[]) {
      ledger("amend", id, "--scope", "requirement", "--reason", "Fixture requirement change", ...args);
      writeFileSync(ssot, "Revised fixture requirement.\n" + readFileSync(ssot, "utf8"));
      return refreeze ? freeze() : undefined;
    }
    const phase = (action: string, ...args: string[]) =>
      call("ledger", "phase", action, id, ...args, "--json");
    const phaseJson = (action: string, ...args: string[]) => success(phase(action, ...args));
    const start = (phaseId: string, ...args: string[]) =>
      phaseJson("start", "--id", phaseId, "--title", "Phase " + phaseId, ...args);
    const checkpoint = (...args: string[]) =>
      phaseJson("checkpoint", "--summary", "Accepted fixture", ...args);
    const plan = (r = primary, ...args: string[]) =>
      ledger("review-plan", id, ...target(r), "--json", ...args);
    let reportNumber = 0;
    function reviewRecord(r: Repo, role: string, ...args: string[]) {
      const report = s.privateFile(
        `.workbench/runs/${id}/review-${++reportNumber}.md`,
        "Reviewed frozen fixture.\n",
      );
      return call(
        "ledger",
        "review-record",
        id,
        ...target(r),
        "--role",
        role,
        "--report",
        report,
        "--summary",
        "Reviewed fixture",
        "--session-id",
        reviewSession("phase-reviewer-" + role),
        ...args,
      );
    }
    function review(r = primary, selectedRoles = roles) {
      const pending = plan(r);
      for (const range of pending.dispatch_ranges) {
        for (const role of range.roles.filter((role: string) => selectedRoles.includes(role))) {
          success(reviewRecord(r, role, "--base", range.base, "--head", range.head, "--status", "pass"));
        }
      }
    }
    const verify = (r = primary, ...args: string[]) =>
      call(
        "verify",
        "--task",
        id,
        "--repo",
        r.name,
        "--cwd",
        r.dir,
        "--offline",
        ...(args.includes("--stage") || args.includes("--mode") ? [] : ["--mode", "all"]),
        ...args,
      );
    const receipts = () =>
      events()
        .filter((event) => event.event_type === "EVIDENCE_CAPTURED")
        .map((event) => ({ ...event, receipt: JSON.parse(event.payload_json) }));
    const memory = () => ledger("memory", id, "--json");
    const memoryFile = () => s.read(`.workbench/runs/${id}/memory.md`);
    return {
      id,
      ssot,
      status,
      events,
      phase,
      phaseJson,
      start,
      checkpoint,
      plan,
      review,
      reviewRecord,
      verify,
      freeze,
      amend,
      receipts,
      attach,
      memory,
      memoryFile,
    };
  }
  const trace = () => (existsSync(tracePath) ? readFileSync(tracePath, "utf8").trim().split("\n") : []);
  return { s, call, ledger, primary, sibling, tertiary, configure, trace, open, target };
}

export type PhaseFixture = ReturnType<typeof fixture>;
export type PhaseTask = ReturnType<PhaseFixture["open"]>;

export function withPhaseFixture(run: (f: PhaseFixture) => void, roles = phaseRoles, thirdRepo = false) {
  const s = sandbox();
  try {
    run(fixture(s, roles, thirdRepo));
  } finally {
    s.cleanup();
    expect(existsSync(s.root)).toBe(false);
  }
}

export async function withAsyncPhaseFixture(
  run: (f: PhaseFixture) => Promise<void>,
  roles = phaseRoles,
  thirdRepo = false,
) {
  const s = sandbox();
  try {
    await run(fixture(s, roles, thirdRepo));
  } finally {
    s.cleanup();
    expect(existsSync(s.root)).toBe(false);
  }
}
