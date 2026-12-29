import { afterAll, beforeAll, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { join } from "node:path";
import { historicalKit, releaseCLI } from "../helpers/historical-kit";
import { refusal, success, withLifecycle } from "../helpers/lifecycle-fixture";
import { sandbox } from "../helpers/sandbox";

const bundles = sandbox();
let candidate: string;
let previous: string;
beforeAll(() => {
  candidate = releaseCLI(bundles);
  previous = join(historicalKit(bundles, "0.6.4"), "bin/forge");
}, 45_000);
afterAll(() => bundles.cleanup());

type Fixture = Parameters<Parameters<typeof withLifecycle>[1]>[0];
type Task = ReturnType<Fixture["open"]>;
const denied = (result: { code: number; text: string }[]) =>
  result.some((reply) => reply.code === 2 || /"permissionDecision"\s*:\s*"deny"/.test(reply.text));
function guard(f: Fixture, t: Task, command: string) {
  return f.s.hook("PreToolUse", {
    cwd: t.repo.dir,
    session_id: "fixture-main",
    tool_name: "Bash",
    tool_input: { command },
  });
}
function retarget(f: Fixture, t: Task, endpoint: string, reason: string, depth?: string) {
  return f.call(
    "ledger",
    "retarget",
    t.id,
    "--endpoint",
    endpoint,
    "--reason",
    reason,
    ...(depth ? ["--depth", depth] : []),
  );
}
function book(f: Fixture, t: Task, tag = "v1.2.3", sha = t.repo.head()) {
  return f.call(
    "ledger",
    "runbook",
    "create",
    "--task",
    t.id,
    "--title",
    "Publish isolated fixture",
    "--tag",
    `${t.repo.name}:${tag}:${sha}`,
  );
}
const runbooks = (f: Fixture) => f.ledger("runbook", "list");

test(
  "R01 retarget records immutable old and new values and rolls back rejected changes",
  () =>
    withLifecycle(candidate, (f) => {
      const t = f.open(f.initRepo("service"), "retarget-lifecycle");
      let old = { endpoint: "local", depth: "targeted" };
      for (const [endpoint, depth] of [
        ["pr", "full"],
        ["fat", undefined],
        ["prod", "targeted"],
        ["local", undefined],
      ] as const) {
        const reason = "Fixture retarget to " + endpoint;
        const next = { endpoint, depth: depth ?? old.depth };
        const before = t.events();
        success(retarget(f, t, endpoint, reason, depth));
        expect(t.status().task).toMatchObject({ endpoint: next.endpoint, verification_depth: next.depth });
        const after = t.events();
        expect(after.slice(0, -1)).toEqual(before);
        expect(after).toHaveLength(before.length + 1);
        expect(after.at(-1)!.event_type).toBe("TASK_RETARGETED");
        const payload = JSON.parse(after.at(-1)!.payload_json);
        expect(payload).toMatchObject({
          prev_endpoint: old.endpoint,
          prev_depth: old.depth,
          endpoint: next.endpoint,
          depth: next.depth,
          reason,
        });
        expect(f.ledger("verify", "--task", t.id, "--json").ok).toBe(true);
        old = next;
      }
      const snapshot = t.status();
      refusal(retarget(f, t, "not-an-endpoint", "Fixture rejection"), /endpoint/i);
      expect(t.status()).toEqual(snapshot);
      refusal(retarget(f, t, "prod", "Fixture rejection", "not-a-depth"), /depth/i);
      expect(t.status()).toEqual(snapshot);

      const db = new Database(join(f.s.work, ".workbench/ledger/ledger.sqlite"));
      try {
        db.run(`CREATE TRIGGER fixture_reject_event BEFORE INSERT ON events
      WHEN NEW.event_type = 'TASK_RETARGETED' BEGIN SELECT RAISE(ABORT, 'fixture event refused'); END;`);
        refusal(retarget(f, t, "prod", "Verify transaction rollback"), /fixture event refused/i);
        expect(t.status()).toEqual(snapshot);
        expect(f.ledger("verify", "--task", t.id, "--json").ok).toBe(true);
      } finally {
        db.close();
      }
    }),
  30_000,
);

for (const version of ["0.6.4", "candidate"] as const) {
  test(
    "R02 set-endpoint and verified instance push in " + version,
    () =>
      withLifecycle(version === "0.6.4" ? previous : candidate, (f) => {
        f.configure({ endpoint: "push", passes: true });
        const t = f.open(f.initRepo("service"), "historical-push");
        f.ledger("set-endpoint", t.id, "--endpoint", "push", "--reason", "Use the configured instance push");
        expect(t.status().task.endpoint).toBe("push");
        t.review();
        expect(success(t.verify()).ok).toBe(true);
        const pending = f.ledger(
          "runbook",
          "create",
          "--task",
          t.id,
          "--exact",
          "--push",
          "service:main",
          "--title",
          "Publish approved fixture commit",
        );
        const envelope = f.ledger(
          "fast-track",
          "prepare",
          t.id,
          "--runbook",
          pending.runbook_id,
          "--paths",
          "product.txt",
        );
        f.s.hook("UserPromptSubmit", { session_id: "fixture-main", prompt: envelope.approval });
        expect(f.ledger("fast-track", "status", envelope.envelope_id)[0].status).toBe("ACTIVE");
        const result = f.json("ship", "run", "--envelope", envelope.envelope_id);
        expect(result).toMatchObject({
          status: "REDEEMED",
          receipts: [{ status: "confirmed", observation: t.repo.head() }],
        });
        expect(f.s.git(f.bare, "rev-parse", "refs/heads/main").trim()).toBe(t.repo.head());
        expect(t.repo.git("merge-base", t.repo.base, t.repo.head())).toBe(t.repo.base);
        expect(success(t.close()).task.status).toBe("CLOSED");
      }),
    45_000,
  );
}

test("R02 changing to prod leaves instance-protected remote tag writes unauthorized", () => {
  const tag = "v1.2.3";
  const command = "git push origin HEAD:refs/tags/" + tag;
  const customBlocks = [String.raw`^git\s+push\b.*refs/tags/v1\.2\.3(?:\s|$)`];
  function expectDenied(f: Fixture, t: Task) {
    const reply = guard(f, t, command);
    expect(denied(reply), JSON.stringify(reply)).toBe(true);
    expect(JSON.stringify(reply)).toContain("guard.custom_block_patterns");
    expect(f.s.git(f.bare, "tag", "--list", tag).trim()).toBe("");
  }
  withLifecycle(previous, (f) => {
    f.configure({ customBlocks });
    expectDenied(f, f.open(f.initRepo("service"), "baseline-tag-policy"));
  });
  withLifecycle(candidate, (f) => {
    f.configure({ passes: true, customBlocks });
    const t = f.open(f.initRepo("service"), "endpoint-without-authority");
    const before = runbooks(f);
    expectDenied(f, t);
    success(retarget(f, t, "prod", "Plan a production rollout"));
    expect(runbooks(f)).toEqual(before);
    expectDenied(f, t);

    t.review();
    expect(success(t.verify()).ok).toBe(true);
    const pending = success(book(f, t, tag));
    expect(pending).toMatchObject({ task_id: t.id, status: "PENDING" });
    refusal(f.call("ledger", "runbook", "complete", pending.runbook_id), /approval|approved|pending|批准/i);
    expect(f.ledger("runbook", "show", pending.runbook_id).status).toBe("PENDING");
    expectDenied(f, t);
  });
}, 30_000);

test(
  "R03 checks endpoint and current pre-delivery conditions before a production runbook is created",
  () =>
    withLifecycle(candidate, (f) => {
      f.configure({ passes: true });
      const t = f.open(f.initRepo("service"), "pre-delivery");
      const before = runbooks(f);
      function stillNoBook() {
        expect(runbooks(f)).toEqual(before);
        expect(t.events().some((event) => event.event_type === "RUNBOOK_CREATED")).toBe(false);
      }
      for (const endpoint of ["local", "pr"]) {
        if (endpoint === "pr") success(retarget(f, t, endpoint, "Evaluate code review endpoint"));
        refusal(book(f, t), new RegExp("forge ledger retarget " + t.id + " --endpoint prod --reason"));
        stillNoBook();
      }
      success(retarget(f, t, "prod", "Evaluate approved production endpoint"));
      t.review();
      refusal(book(f, t), /verification|verify/i);
      stillNoBook();
      expect(success(t.verify()).ok).toBe(true);

      const unchecked = f.open(f.initRepo("sibling"), "without-review", "prod");
      expect(success(unchecked.verify()).ok).toBe(true);
      refusal(book(f, unchecked), /review|评审/i);
      expect(unchecked.events().some((event) => event.event_type === "RUNBOOK_CREATED")).toBe(false);
      stillNoBook();

      f.ledger("blocker", t.id, "open", "--id", "fixture-hold", "--summary", "Fixture approval incomplete");
      refusal(book(f, t), /blocker|fixture-hold/i);
      stillNoBook();
      f.ledger("blocker", t.id, "close", "--id", "fixture-hold", "--summary", "Fixture condition resolved");
      refusal(book(f, t, "v1.2.3", t.repo.base), /HEAD|revision|version|SHA/i);
      stillNoBook();
    }),
  30_000,
);

test(
  "R04 approved precise production tag, deployment verification and close form a complete lifecycle",
  () =>
    withLifecycle(candidate, (f) => {
      f.configure({ passes: true });
      const t = f.open(f.initRepo("service"), "production-lifecycle");
      success(retarget(f, t, "prod", "Deploy to the local release substitute"));
      t.review();
      expect(success(t.verify()).ok).toBe(true);
      t.unready(/prod|delivery|上线/i);

      const ship = f.json("instance", "show", "skill", "ship", "--json");
      const body = (ship.value?.body ?? ship.body) as string;
      const ordered = [
        /runbook create/,
        /批准/,
        /执行|兑现/,
        /runbook complete/,
        /部署后|部署端|部署目标|目标侧/,
        /ledger close/,
      ];
      let rest = body.split("### 生产交付")[1] ?? "";
      for (const step of ordered) {
        const match = step.exec(rest);
        expect(match, "Missing delivery guidance: " + step).not.toBeNull();
        rest = rest.slice(match!.index + match![0].length);
      }

      const tag = "v1.2.3";
      const ref = "refs/tags/" + tag;
      const head = t.repo.head();
      const pending = success(book(f, t, tag, head));
      expect(pending).toMatchObject({ task_id: t.id, status: "PENDING" });
      expect(JSON.stringify(pending.actions)).toContain(head);
      const id = pending.runbook_id;
      f.approve(id, "fixture-child");
      expect(f.ledger("runbook", "show", id).status).toBe("PENDING");
      f.approve(id);
      expect(f.ledger("runbook", "show", id).status).toBe("APPROVED");

      const create = ["tag", tag, head];
      const push = ["push", "origin", ref];
      for (const argv of [create, push]) {
        const reply = guard(f, t, "git " + argv.join(" "));
        expect(denied(reply), JSON.stringify(reply)).toBe(false);
        t.repo.git(...argv);
      }
      const observed = f.s.git(f.bare, "rev-parse", ref).trim();
      expect(observed).toBe(head);
      expect(f.ledger("runbook", "complete", id).status).toBe("COMPLETED");
      t.unready(/prod|delivery|上线/i);
      f.ledger(
        "record",
        t.id,
        "--kind",
        "prod",
        "--status",
        "pass",
        "--repo",
        t.repo.name,
        "--branch",
        "main",
        "--sha",
        observed,
        "--summary",
        "Fixture remote confirms the approved production tag",
      );
      expect(success(t.close()).task.status).toBe("CLOSED");
      expect(f.ledger("verify", "--task", t.id, "--json").ok).toBe(true);
      expect(
        t
          .evidence()
          .some(
            (event) => event.sha === head && event.receipt.kind === "prod" && event.receipt.status === "pass",
          ),
      ).toBe(true);
    }),
  30_000,
);
