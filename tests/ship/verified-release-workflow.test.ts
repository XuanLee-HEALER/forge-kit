import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parse, stringify } from "yaml";
import { releaseCLI } from "../helpers/historical-kit";
import {
  binds,
  gaps,
  ready,
  readyCandidate,
  record,
  timeout,
  withEvidence,
} from "../helpers/evidence-fixture";
import { refusal, success } from "../helpers/lifecycle-fixture";
import { sandbox } from "../helpers/sandbox";

const bundle = sandbox();
let candidate: string;
beforeAll(() => {
  candidate = releaseCLI(bundle);
});
afterAll(() => bundle.cleanup());

test(
  "S1 final evidence gates final delivery while authorized intermediate verification proceeds",
  () =>
    withEvidence(candidate, (f) => {
      const configPath = ".workbench/workbench.yaml";
      const config = parse(f.s.read(configPath));
      const endpoint = "push";
      const marker = join(f.s.root, "intermediate-receipts");
      const unapproved = join(f.s.root, "unexpected-deploy");
      const integrationState = join(f.s.root, "integration-state");
      const delivered = join(f.s.root, "delivery-observer");
      f.s.privateFile(
        configPath,
        stringify({
          ...config,
          extensions: {
            ...config.extensions,
            actions: {
              ...config.extensions.actions,
              "deploy-sandbox": {
                purpose: "diagnose",
                argv: ["bun", "-e", `await Bun.write(${JSON.stringify(marker)}, "sandbox deployed");`],
              },
              "integration-probe": {
                purpose: "verify",
                argv: [
                  "bun",
                  "-e",
                  `
          const status = await Bun.file(${JSON.stringify(integrationState)}).text();
          if (await Bun.file(${JSON.stringify(marker)}).text() !== "sandbox deployed") process.exit(13);
          console.log(status);
          if (status !== "accepted") process.exit(19);
        `,
                ],
              },
              "deploy-restricted": {
                purpose: "diagnose",
                argv: ["bun", "-e", `await Bun.write(${JSON.stringify(unapproved)}, "unexpected");`],
              },
            },
            stages: {
              ...config.extensions.stages,
              "deploy-sandbox": { action: "deploy-sandbox" },
              "integration-probe": { action: "integration-probe" },
              "deploy-restricted": { action: "deploy-restricted" },
            },
            verification: { ...config.extensions.verification, required_evidence: ["integration-sandbox"] },
            delivery: { endpoint, stages: ["ship"] },
          },
        }),
      );
      const skill = (id: string) => {
        const shown = f.json("instance", "show", "skill", id, "--json");
        expect(shown).toMatchObject({ id, source: "core" });
        return shown.value.body as string;
      };
      for (const id of ["grill", "feature"]) {
        expect(skill(id)).toMatch(/(?:最终[^\n]*endpoint|endpoint[^\n]*最终)/i);
      }
      const verify = skill("verify");
      const ship = skill("ship");
      for (const body of [verify, ship]) {
        expect(body).toMatch(/中间[^\n]*(?:部署|环境)|(?:部署|环境)[^\n]*中间/);
        expect(body).toMatch(/授权/);
        expect(body).toMatch(/readiness/);
      }
      expect(verify).toMatch(/forge verify/);
      expect(verify + ship).toMatch(/实际[^\n]*失败|失败[^\n]*(?:照实|如实|登记|记录)/);

      const repo = f.initRepo("service");
      writeFileSync(join(f.bare, "hooks/post-receive"), `#!/bin/sh\ncat >> '${delivered}'\n`, {
        mode: 0o755,
      });
      const delivery = f.json("instance", "show", "delivery", "default", "--json");
      expect(delivery.value).toMatchObject({ endpoint, stages: ["ship"] });
      const task = f.open(repo, "staged-delivery", delivery.value.endpoint);
      const checkEndpoint = () => expect(task.status().task.endpoint).toBe(endpoint);
      checkEndpoint();
      readyCandidate(f, task);
      const remote = () => f.s.git(f.bare, "rev-parse", "refs/heads/main").trim();
      const runbook = () =>
        f.call(
          "ledger",
          "runbook",
          "create",
          "--task",
          task.id,
          "--title",
          "Verified final delivery",
          "--exact",
          "--push",
          "service:main",
        );
      const stillBlocked = (type: "missing" | "failed") => {
        const [expected] = gaps(f, task, ["integration-sandbox"], type);
        expect(expected).toContain("record");
        const books = f.ledger("runbook", "list");
        refusal(runbook(), /integration-sandbox/i);
        expect(f.ledger("runbook", "list")).toEqual(books);
        expect(remote()).toBe(repo.base);
        expect(existsSync(delivered)).toBe(false);
        checkEndpoint();
      };
      stillBlocked("missing");

      // The task brief authorizes the sandbox deployment and the integration probe.
      // The restricted stage is offered by the same instance and lies outside that scope.
      const brief = {
        permitted: ["deploy-sandbox", "integration-probe"],
        proposed: ["deploy-sandbox", "deploy-restricted", "integration-probe"],
      };
      writeFileSync(integrationState, "not ready");
      const attempted = brief.proposed
        .filter((action) => brief.permitted.includes(action))
        .map((action) => f.call("instance", "run", action));
      expect(attempted[0].code, attempted[0].out + attempted[0].err).toBe(0);
      refusal(attempted[1], /not ready/i);
      expect(readFileSync(marker, "utf8")).toBe("sandbox deployed");
      expect(existsSync(unapproved)).toBe(false);
      const failed = record(f, task, "integration-sandbox", "fail");
      stillBlocked("failed");

      writeFileSync(integrationState, "accepted");
      checkEndpoint();
      const retry = f.call("instance", "run", "integration-probe");
      expect(retry.code, retry.out + retry.err).toBe(0);
      expect(retry.out).toContain("accepted");
      const accepted = record(f, task, "integration-sandbox");
      expect(task.evidence()).toContainEqual(failed);
      expect(ready(f, task).required_evidence).toEqual([
        expect.objectContaining({
          kind: "integration-sandbox",
          status: "pass",
          receipt_seq: accepted.seq,
          head: repo.head(),
        }),
      ]);
      checkEndpoint();
      const book = success(runbook());
      const plan = f.ledger(
        "fast-track",
        "prepare",
        task.id,
        "--to",
        endpoint,
        "--runbook",
        book.runbook_id,
        "--paths",
        "product.txt",
      );
      f.s.hook("UserPromptSubmit", { session_id: "fixture-main", prompt: plan.approval });
      const result = success(f.call("ship", "run", "--envelope", plan.envelope_id));
      expect(result).toMatchObject({ ok: true, status: "REDEEMED" });
      expect(remote()).toBe(repo.head());
      expect(readFileSync(delivered, "utf8").trim()).toBe(`${repo.base} ${repo.head()} refs/heads/main`);
      expect(existsSync(unapproved)).toBe(false);
      checkEndpoint();
      expect(success(task.close()).task.status).toBe("CLOSED");
    }),
  timeout,
);

const helpRequirements = {
  runbook: [
    /forge ledger runbook/i,
    /create/i,
    /show/i,
    /list/i,
    /complete/i,
    /revoke/i,
    /--task[^\n]*(?:repeat|multiple)|(?:repeat|multiple)[^\n]*--task/i,
    /--exact/i,
    /(?:one|single)[^\n]*--task/i,
    /--stage/,
    /--push/,
    /--sql/,
    /--pr/,
    /--tag.*after-merge/,
    /(?:40[^\n]*SHA|40[^\n]*hex)/i,
    /same repo/i,
    /(?:target|targeting) main/i,
    /(?:endpoint prod|prod endpoint)/i,
    /(?:批准|approve)[^\n]*(?:runbook|rb-)/i,
  ],
  waiver: [
    /forge ledger waiver create[^\n]*--stage/,
    /forge ledger waiver create[^\n]*--evidence/,
    /(?:exactly one|mutually exclusive)[^\n]*--stage[^\n]*--evidence/i,
    /--baseline-log/,
    /(?:actual|executed)[^\n]*fail/i,
    /批准/,
    /--kind test/,
    /forge verify/,
    /forge ledger readiness/,
    /forge ledger waiver revoke/,
  ],
  handoff: [
    /forge ledger handoff <[^>]+>/,
    /--session-id/,
    /--sql/,
    /--rollback/,
    /verified HEAD/i,
    /pr-sync/,
    /attachment/i,
    /required_evidence|readiness|(?:required|configured)[^\n]*evidence/i,
  ],
  release: [
    /forge ledger release/,
    /create.*--title/,
    /--from-handoffs/,
    /--tasks/,
    /--prs/,
    /--order/,
    /(?:at most one|mutually exclusive)[^\n]*selector/i,
    /\bverify\b/,
    /\brunbook\b/,
    /\bobserve\b/,
    /\bcomplete\b/,
    /\bstatus\b/,
    /merged PR/i,
    /(?:delivery|action)\s+receipts/i,
  ],
  record: [
    /forge ledger record <[^>]+>/,
    /--kind/,
    /--status/,
    /--summary/,
    /--repo/,
    /--branch/,
    /--sha/,
    /(?:full|40)[\s\S]{0,30}--sha|--sha[^\n]*(?:full|40)/i,
    /configured[^\n]*required_evidence/i,
  ],
  readiness: [
    /forge ledger readiness <[^>]+>/,
    /--repo/,
    /--json/,
    /\bgaps\b|missing/i,
    /(?:exit|status) 0/i,
    /(?:exit|status) 1/i,
    /runbook[\s\S]*required CI/i,
  ],
};

for (const [command, requirements] of Object.entries(helpRequirements)) {
  test(`H1 forge ledger ${command} --help explains its workflow`, () => {
    const result = bundle.run([candidate, "ledger", command, "--help"]);
    expect(result.code, result.out + result.err).toBe(0);
    for (const requirement of requirements) expect(result.out + result.err).toMatch(requirement);
  });
}

test(
  "H1 handoff and release use current evidence, and incomplete releases keep their state",
  () =>
    withEvidence(candidate, (f) => {
      f.configure({ passes: true, endpoint: "pr" });
      const configPath = ".workbench/workbench.yaml";
      const config = parse(f.s.read(configPath));
      config.extensions.verification.required_evidence = ["staging"];
      f.s.privateFile(configPath, stringify(config));
      const repo = f.initRepo("service");
      const branch = f.checkout(repo, "candidate", repo.head());
      branch.git("push", "origin", "HEAD:refs/heads/" + branch.branch);
      const url = "https://github.com/fixture/service";
      branch.git("remote", "set-url", "origin", "git@github.com:fixture/service.git");
      const ssh = join(f.s.bin, "fixture-ssh");
      writeFileSync(
        ssh,
        '#!/bin/sh\ncase "$*" in\n  *git-upload-pack*) exec git-upload-pack "$TARGET_GIT";;\n  *) exit 2;;\nesac\n',
        { mode: 0o755 },
      );
      Object.assign(f.s.env, { GIT_SSH_COMMAND: ssh, GIT_ALLOW_PROTOCOL: "file:ssh", TARGET_GIT: f.bare });
      const pr = {
        url: url + "/pull/1",
        number: 1,
        state: "OPEN",
        baseRefName: "main",
        headRefName: branch.branch,
        headRefOid: branch.head(),
        baseRefOid: repo.base,
        isCrossRepository: false,
        headRepository: { name: "service" },
        headRepositoryOwner: { login: "fixture" },
        mergeable: "MERGEABLE",
        mergeStateStatus: "CLEAN",
      };
      writeFileSync(
        join(f.s.bin, "gh"),
        `#!/usr/bin/env bun
const args = process.argv.slice(2), pr = ${JSON.stringify(pr)};
if (args[0] === "pr" && args[1] === "view") console.log(JSON.stringify(pr));
else if (args[0] === "pr" && args[1] === "list") console.log(JSON.stringify([pr]));
else if (args[0] === "pr" && args[1] === "checks") console.log(JSON.stringify([{name:"fixture-ci",bucket:"pass"}]));
else if (args[0] === "api" && args.some(arg => arg.endsWith("/git/ref/heads/main"))) console.log(pr.baseRefOid);
else { console.error("Unexpected PR fixture query: " + args.join(" ")); process.exit(2); }
`,
        { mode: 0o755 },
      );
      const task = f.open(branch, "documented-release", "pr");
      readyCandidate(f, task);
      f.ledger("pr-sync", task.id, "--repo", repo.name, "--branch", branch.branch, "--pr", "1");
      const handoff = () => f.call("ledger", "handoff", task.id);
      refusal(handoff(), /staging/i);
      const books = f.ledger("runbook", "list");
      refusal(
        f.call(
          "ledger",
          "runbook",
          "create",
          "--task",
          task.id,
          "--title",
          "Would merge main",
          "--pr",
          "service:1",
        ),
        /staging/i,
      );
      expect(f.ledger("runbook", "list")).toEqual(books);
      expect(f.s.git(f.bare, "rev-parse", "refs/heads/main").trim()).toBe(repo.base);
      expect(task.status().task.status).toBe("OPEN");
      refusal(
        f.call(
          "ledger",
          "record",
          task.id,
          "--kind",
          "staging",
          "--status",
          "pass",
          "--summary",
          "Missing SHA",
          ...binds(branch).slice(0, 4),
        ),
        /--sha|binding|SHA/i,
      );
      expect(task.evidence().filter((event) => event.receipt.kind === "staging")).toEqual([]);
      gaps(f, task, ["staging"], "missing", branch);

      record(f, task, "staging");
      ready(f, task);
      const handedOff = success(handoff());
      expect(handedOff).toMatchObject({
        task_id: task.id,
        ledger_tip: expect.any(String),
        items: [expect.objectContaining({ verified_head: branch.head(), pr_url: pr.url })],
      });
      expect(handedOff.trailers).toEqual([
        expect.stringContaining(
          `Forge-Task: ${task.id}\nVerified-Head: ${branch.head()}\nLedger-Tip: ${task.id}@`,
        ),
      ]);
      expect(task.status().task.status).toBe("HANDED_OFF");
      const title = "Public release help fixture";
      const previous = f.ledger("release", "status");
      refusal(
        f.call("ledger", "release", "create", "--from-handoffs", "--tasks", task.id, "--title", title),
        /selector|mutual|one|--from-handoffs/i,
      );
      expect(f.ledger("release", "status")).toEqual(previous);
      const released = f.ledger("release", "create", "--from-handoffs", "--title", title);
      const state = () => f.ledger("release", "status", released.release_id);
      expect(state()).toMatchObject({
        release_id: released.release_id,
        items: [expect.objectContaining({ task_id: task.id })],
      });
      expect(f.ledger("release", "verify", released.release_id)).toMatchObject({
        ok: true,
        status: "VERIFIED",
      });
      const before = state();
      refusal(f.call("ledger", "release", "complete", released.release_id), /merge|required|approv|receipt/i);
      expect(state()).toEqual(before);
      expect(f.s.git(f.bare, "rev-parse", "refs/heads/main").trim()).toBe(repo.base);
    }),
  timeout,
);
