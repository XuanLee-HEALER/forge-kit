import { withLegacyLedger } from "./legacy-ledger";
import { expect } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { parse, stringify } from "yaml";
import { sandbox } from "./sandbox";
import { historicalKit, withHistoricalModels } from "./historical-kit";
import { reviewSession } from "./review-session";

interface ReviewOptions {
  role?: string;
  status?: string;
  risk?: "L1" | "L2" | "L3";
  summary?: string;
  body?: string;
  session?: string;
}

export function withReviewDelivery(
  run: (fixture: ReturnType<typeof reviewDelivery>) => void,
  options?: { skipFreeze?: boolean; controlledVerification?: boolean; full?: boolean },
) {
  const s = sandbox();
  try {
    run(reviewDelivery(s, options));
  } finally {
    s.cleanup();
    expect(existsSync(s.root)).toBe(false);
  }
}

export async function withAsyncReviewDelivery(
  run: (fixture: ReturnType<typeof reviewDelivery>) => Promise<void>,
) {
  const s = sandbox();
  try {
    await run(reviewDelivery(s, { controlledVerification: true }));
  } finally {
    s.cleanup();
    expect(existsSync(s.root)).toBe(false);
  }
}

function reviewDelivery(
  s: ReturnType<typeof sandbox>,
  { skipFreeze = false, controlledVerification = false, full = false } = {},
) {
  s.fresh();
  s.env.FORGE_SESSION_ID = "fixture-operator";
  const config = parse(s.read(".workbench/workbench.yaml"));
  const repoName = "app";
  const branch = "main";
  const task = "review-delivery";
  s.privateFile(
    ".workbench/workbench.yaml",
    stringify({
      ...config,
      repos: [repoName],
      guard: { ...config.guard, protected_branches: [branch], allow_protected_ff: [branch] },
      extensions: {
        delivery: full ? { endpoint: "local" } : { endpoint: "push", stages: ["ship"] },
        ...(full && {
          review: { required_roles: { full: ["business", "quality", "simplify", "comments"] } },
        }),
        verification: {
          environment: "isolated",
          stages: controlledVerification ? ["smoke", "check"] : ["check"],
        },
        stages: { check: { action: "check" }, ...(controlledVerification && { smoke: { action: "smoke" } }) },
        actions: {
          check: { purpose: "verify", cwd: ".", argv: ["bun", "check.ts"], inputs: ["check.ts"] },
          ...(controlledVerification && {
            smoke: { purpose: "verify", argv: ["bun", "-e", "process.exit(0)"] },
          }),
        },
      },
    }),
  );
  const app = join(s.work, repoName);
  const failureFlag = join(s.root, "force-check-failure");
  s.privateFile(
    "app/check.ts",
    'const revision = await Bun.file("revision.txt").text(); if (!revision.trim()) process.exit(1);\n' +
      (controlledVerification ? "if (Bun.env.FORGE_FIXTURE_VERIFICATION) process.exit(23);\n" : ""),
  );
  const git = (...args: string[]) => s.git(app, ...args).trim();
  git("init", "-b", branch);
  git("config", "user.name", "Fixture");
  git("config", "user.email", "fixture@example.invalid");
  const head = () => git("rev-parse", "HEAD");
  function change(contents: string, file = "revision.txt") {
    s.privateFile(`app/${file}`, contents + "\n");
    git("add", "--", "check.ts", file);
    git("commit", "-m", contents);
    return head();
  }
  const base = change("baseline");
  const bare = join(s.root, "origin.git");
  s.git(s.root, "init", "--bare", "-b", branch, bare);
  git("remote", "add", "origin", bare);
  git("push", "origin", branch);
  const remote = () => s.git(bare, "rev-parse", "refs/heads/" + branch).trim();

  const ledger = (...args: string[]) => JSON.parse(s.ok([s.forge, "ledger", ...args]));
  ledger(
    "open",
    "--id",
    task,
    "--title",
    "Exact review delivery",
    "--repo",
    repoName,
    "--branch",
    branch,
    "--base",
    base,
    "--head",
    base,
    "--endpoint",
    full ? "local" : "push",
    "--depth",
    full ? "full" : "targeted",
  );
  const specDir = `.workbench/specs/${task}`;
  const scope = `${specDir}/${full ? "ssot" : "scope"}.md`;
  s.privateFile(
    scope,
    "A nonempty revision is successfully reviewed and verified.\n\n## Assumptions & Missing Inputs\n- NONE\n",
  );
  if (full) {
    s.hook("UserPromptSubmit", { session_id: s.env.FORGE_SESSION_ID, prompt: `确认规格 ${task}` });
    s.privateFile(`${specDir}/tech-spec.md`, "Keep the existing revision reader.\n");
    s.privateFile(`${specDir}/test-spec.md`, "Check nonempty revisions.\n");
  }
  const freeze = () => ledger("freeze", task, "--lock-tests", "check.ts");
  if (!skipFreeze) freeze();
  const status = () => ledger("status", "--task", task, "--json");
  const deliveryEvents = () =>
    status().events.filter(
      (event: { event_type: string; payload_json: string }) =>
        event.event_type === "EVIDENCE_CAPTURED" &&
        JSON.parse(event.payload_json).meta?.delivery_endpoint === "push",
    );
  const reviews = () => ledger("reviews", task);
  const runVerify = () =>
    s.run([
      s.forge,
      "verify",
      "--task",
      task,
      "--cwd",
      app,
      "--mode",
      "all",
      "--offline",
      ...(existsSync(failureFlag) ? ["--fixture-env", `FORGE_FIXTURE_VERIFICATION=${failureFlag}`] : []),
    ]);
  const verify = () => {
    const result = runVerify();
    expect(result.code, result.err + result.out).toBe(0);
    expect(JSON.parse(result.out)).toMatchObject({ ok: true, head: head() });
  };
  let reports = 0;
  function native(
    from: string,
    to: string,
    {
      role = "quality",
      status = "pass",
      risk = "L2",
      summary = "Reviewed the pinned revision",
      body = summary + "\n",
      session = reviewSession(`fixture-${role}`),
    }: ReviewOptions = {},
  ) {
    const report = s.privateFile(`.workbench/runs/${task}/fixture-report-${++reports}.md`, body);
    return ledger(
      "review-record",
      task,
      "--repo",
      repoName,
      "--branch",
      branch,
      "--role",
      role,
      "--base",
      from,
      "--head",
      to,
      "--status",
      status,
      ...(status === "blocked" ? ["--risk", risk] : []),
      "--summary",
      summary,
      "--report",
      report,
      "--session-id",
      session,
    );
  }
  const runbookArgs = (title: string) => [
    "runbook",
    "create",
    "--task",
    task,
    "--exact",
    "--push",
    "app:main",
    "--title",
    title,
  ];
  let historicalRoot: string | undefined;
  function previouslyRegisteredRunbook(title = "Fixture push") {
    const old = (historicalRoot ??= historicalKit(s, "0.6.4"));
    const cli = join(old, "dist/cli.js");
    return withLegacyLedger(s.work, () =>
      withHistoricalModels(s.env, old, () => JSON.parse(s.ok(["bun", cli, "ledger", ...runbookArgs(title)]))),
    );
  }
  function authorize(book = ledger(...runbookArgs("Fixture push"))) {
    const envelope = ledger(
      "fast-track",
      "prepare",
      task,
      "--runbook",
      book.runbook_id,
      "--paths",
      "revision.txt,side.txt",
    );
    s.hook("UserPromptSubmit", { session_id: s.env.FORGE_SESSION_ID, prompt: envelope.approval });
    expect(ledger("fast-track", "status", envelope.envelope_id)[0].status).toBe("ACTIVE");
    return envelope.envelope_id as string;
  }
  const ship = (action: "evaluate" | "run", envelope: string) => {
    const result = s.run([s.forge, "ship", action, "--envelope", envelope]);
    return { ...result, result: JSON.parse(result.out) };
  };
  function eligible(envelope: string) {
    const result = ship("evaluate", envelope);
    expect(result.code, result.err + result.out).toBe(0);
    expect(result.result).toMatchObject({ ok: true, status: "ELIGIBLE" });
  }
  function blocked(envelope: string, action: "evaluate" | "run" = "evaluate") {
    const result = ship(action, envelope);
    expect(result.code, result.err + result.out).toBe(1);
    expect(result.result).toMatchObject({ ok: false, receipts: [] });
    return result.result.reason.message as string;
  }
  function deliver(envelope: string) {
    const target = head();
    const result = ship("run", envelope);
    expect(result.code, result.err + result.out).toBe(0);
    expect(result.result).toMatchObject({
      status: "REDEEMED",
      receipts: [{ status: "confirmed", observation: target }],
    });
    expect(remote()).toBe(target);
    const delivery = deliveryEvents();
    expect(delivery).toHaveLength(1);
    expect(JSON.parse(delivery[0].payload_json)).toMatchObject({
      source: "tool",
      status: "pass",
      meta: { new_sha: target },
    });
    expect(ledger("close", task).task.status).toBe("CLOSED");
    expect(ledger("verify", "--task", task, "--json").ok).toBe(true);
  }
  return {
    s,
    base,
    task,
    git,
    head,
    change,
    remote,
    ledger,
    scope,
    specDir,
    freeze,
    status,
    deliveryEvents,
    reviews,
    verify,
    runVerify,
    failureFlag,
    native,
    authorize,
    previouslyRegisteredRunbook,
    authorizePreviouslyRegistered: () => authorize(previouslyRegisteredRunbook()),
    eligible,
    blocked,
    deliver,
    ship,
  };
}
