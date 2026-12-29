import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { Ledger } from "../../src/ledger/ledger";
import { snapshot } from "../helpers/ledger-snapshot";
import { sandbox } from "../helpers/sandbox";
import { refusal, success } from "../helpers/lifecycle-fixture";
import { binding, branch, ref, repo, sourceCLI, task, traceGit, withPushFixture } from "./push-fixture";

type Fixture = Parameters<Parameters<typeof withPushFixture>[0]>[0];
const timeout = 30_000;
const missingPush =
  /requires recorded push delivery evidence|missing push (?:delivery )?(?:evidence|receipt)/i;

function assertReadOnly(calls: string[]) {
  expect(calls.some((line) => /(?:^| )ls-remote(?: |$)/.test(line))).toBe(true);
  for (const call of calls) expect(call).not.toMatch(/(?:^| )(?:fetch|pull|push|update-ref)(?: |$)/);
}

/** Witness one exact tool event, an unchanged history prefix, and read-only Git operation. */
function synced(f: Fixture, head: string, remoteRef: string, oid = head, options: string[] = []) {
  const before = f.status();
  const refs = f.refs();
  const response = f.sync(...options);
  expect(response.code, response.err + response.out).toBe(0);
  const after = f.status();
  expect(after.events.slice(0, -1)).toEqual(before.events);
  expect(after.events).toHaveLength(before.events.length + 1);
  const event = after.events.at(-1)!;
  expect(event).toMatchObject({ event_type: "EVIDENCE_CAPTURED", actor: "tool", repo, branch, sha: head });
  expect(JSON.parse(event.payload_json)).toMatchObject({
    kind: "push",
    source: "tool",
    status: "pass",
    meta: { remote: "origin", remote_ref: remoteRef, remote_oid: oid, pushed_head: head },
  });
  expect(after.repos).toEqual(
    before.repos.map((row) =>
      row.repo === repo && row.branch === branch ? { ...row, head_sha: head } : row,
    ),
  );
  expect(f.refs()).toEqual(refs);
  return event.seq;
}

function rejected(f: Fixture, diagnostic: RegExp, ...options: string[]) {
  const before = f.status();
  const refs = f.refs();
  const result = f.sync(...options);
  refusal(result, diagnostic);
  expect(f.status()).toEqual(before);
  expect(f.refs()).toEqual(refs);
  return result;
}

function expectReady(f: Fixture, head: string) {
  expect(success(f.readiness())).toMatchObject({
    ready: true,
    missing: [],
    bindings: [{ repo, branch, head, required_review_roles: ["quality"] }],
    required_evidence: [{ repo, branch, head, kind: "staging", status: "pass" }],
  });
}

test(
  "P01 push-sync help and invalid arguments leave the ledger and Git untouched",
  () => {
    const s = sandbox();
    try {
      s.privateFile(".workbench/workbench.yaml", "name: Help fixture\nrepos: []\n");
      const trace = traceGit(s);
      const parent = s.ok([...sourceCLI, "ledger", "--help"]);
      const leaf = s.ok([...sourceCLI, "ledger", "push-sync", "--help"]);
      expect(parent).toContain("push-sync");
      expect(leaf).toMatch(/<task[_-]id>/);
      for (const flag of ["--repo", "--branch", "--ref"]) expect(leaf).toContain(flag);
      expect(existsSync(join(s.work, ".workbench/ledger"))).toBe(false);
      expect(trace.calls()).toEqual([]);
    } finally {
      s.cleanup();
    }
    withPushFixture((f) => {
      f.open();
      const before = f.status();
      const trace = traceGit(f.s);
      for (const [args, diagnostic] of [
        [["--repo", repo], /task|usage/i],
        [[task], /--repo|usage/i],
        [[task, "--repo", repo, "--invalid-fixture-option"], /unknown|invalid-fixture-option/i],
      ] as const) {
        refusal(f.call("push-sync", ...args), diagnostic);
        expect(trace.calls()).toEqual([]);
        expect(f.status()).toEqual(before);
        trace.clear();
      }
      f.git("push", "origin", branch);
      synced(f, f.base, ref(branch));
    });
  },
  timeout,
);

test(
  "P02 a published feature branch takes precedence and its current local head replaces the stale binding",
  () => {
    withPushFixture((f) => {
      f.open();
      const head = f.advance();
      expect(f.status().repos[0].head_sha).toBe(f.base);
      f.git("push", "origin", branch);
      expect(f.remote("rev-parse", "refs/heads/main")).toBe(f.base);
      const trace = traceGit(f.s);
      synced(f, head, ref(branch));
      assertReadOnly(trace.calls());
      f.checkChain();
    });
  },
  timeout,
);

test(
  "P03 a feature without a remote branch is proved against the configured origin/HEAD",
  () => {
    const main = "trunk";
    withPushFixture(
      (f) => {
        const head = f.advance();
        f.open(head);
        f.git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/" + main);
        f.git("switch", main);
        f.git("merge", "--ff-only", branch);
        f.git("push", "origin", main);
        f.git("update-ref", "-d", "refs/remotes/origin/" + main);
        expect(f.git("symbolic-ref", "refs/remotes/origin/HEAD")).toBe("refs/remotes/origin/" + main);
        expect(f.refs().local).not.toContain("refs/remotes/origin/" + main + " ");
        expect(f.refs().remote).not.toContain(ref(branch) + " ");
        synced(f, head, ref(main));
        f.checkChain();
      },
      { main },
    );
  },
  timeout,
);

test(
  "P04 explicit branch refs match an exact live remote head and never fall back",
  () => {
    withPushFixture((f) => {
      const head = f.advance();
      f.open(head);
      const remoteBranch = "publish/candidate";
      const oid = f.advance("Remote publication");
      f.git("push", "origin", oid + ":" + ref(remoteBranch));
      f.git("update-ref", "refs/remotes/origin/" + remoteBranch, f.base);
      f.git("push", "origin", head + ":refs/tags/" + remoteBranch);
      f.git("push", "origin", head + ":" + ref("prefix/" + ref(remoteBranch)));
      f.git("update-ref", ref(branch), head);
      f.git("push", "origin", head + ":" + ref("main"));

      synced(f, head, ref(remoteBranch), oid, ["--ref", remoteBranch]);
      synced(f, head, ref(remoteBranch), oid, ["--ref", ref(remoteBranch)]);
      const missing = "absent/candidate";
      f.git("push", "origin", head + ":refs/tags/" + missing, head + ":" + ref("prefix/" + ref(missing)));
      rejected(f, /absent\/candidate/i, "--ref", missing);
      f.checkChain();
    });
  },
  timeout,
);

test(
  "P05 the live feature branch must contain the bound commit even with a newer tracking ref and main",
  () => {
    withPushFixture((f) => {
      f.open();
      const head = f.advance();
      f.git("push", "origin", head + ":" + ref("main"), f.base + ":" + ref(branch));
      f.git("update-ref", "refs/remotes/origin/" + branch, head);
      expect(f.remote("rev-parse", ref(branch))).toBe(f.base);
      expect(f.remote("rev-parse", ref("main"))).toBe(head);
      rejected(f, /ancestor|contain|包含/i);
      f.git("push", "origin", branch);
      synced(f, head, ref(branch));
      f.checkChain();
    });
  },
  timeout,
);

test(
  "P06 unknown remote objects and unavailable origin fail without fetching, and can be retried",
  () => {
    withPushFixture((f) => {
      const head = f.advance();
      f.open(head);
      f.git("push", "origin", branch);
      const clone = join(f.s.root, "publisher");
      f.s.git(f.s.root, "clone", "--branch", branch, f.bare, clone);
      const git = (...args: string[]) => f.s.git(clone, ...args).trim();
      git(
        "-c",
        "user.name=Publisher",
        "-c",
        "user.email=fixture@example.invalid",
        "commit",
        "--allow-empty",
        "-m",
        "Remote-only tip",
      );
      git("push", "origin", branch);
      const oid = git("rev-parse", "HEAD");
      const localObject = () => f.s.run(["git", "-C", f.dir, "cat-file", "-e", oid + "^{commit}"]).code;
      expect(localObject()).not.toBe(0);
      const trace = traceGit(f.s);
      rejected(f, /object|locally available commit|无法.*(?:判断|验证)|history/i);
      expect(localObject()).not.toBe(0);
      assertReadOnly(trace.calls());
      f.git("fetch", "origin", branch);
      expect(localObject()).toBe(0);
      synced(f, head, ref(branch), oid);

      const noRef = rejected(f, /unpublished/i, "--ref", "unpublished");
      trace.clear();
      f.s.env.FORGE_FIXTURE_GIT_UNAVAILABLE = "yes";
      const unavailable = rejected(
        f,
        /(?:access|query|read|unavailable|访问|查询|读取).*origin|remote unavailable|ls-remote/i,
      );
      expect(unavailable.err.trim()).not.toBe(noRef.err.trim());
      assertReadOnly(trace.calls());
      delete f.s.env.FORGE_FIXTURE_GIT_UNAVAILABLE;
      synced(f, head, ref(branch), oid);
      f.checkChain();
    });
  },
  timeout,
);

test(
  "P07 only one OPEN binding may receive evidence and no missing branch is inferred",
  () => {
    withPushFixture((f) => {
      f.open(f.base, "cancelled-fixture");
      f.ledger("cancel", "cancelled-fixture", "--reason", "Fixture abandoned");
      f.open();
      const head = f.advance();
      f.git("push", "origin", branch);
      f.ledger("attach", task, "--repo", repo, "--branch", "main", "--base", f.base, "--head", f.base);
      f.ledger("open", "--id", "no-head-fixture", "--title", "Missing head fixture", "--endpoint", "push");
      f.ledger("attach", "no-head-fixture", "--repo", repo, "--branch", "vanished", "--base", f.base);
      const withoutHead = f.status("no-head-fixture");
      expect(withoutHead.repos).toMatchObject([{ branch: "vanished", head_sha: null }]);

      const before = snapshot(f.s.work);
      const refs = f.refs();
      refusal(f.call("push-sync", "unknown-fixture", "--repo", repo), /task|unknown-fixture/i);
      refusal(f.call("push-sync", "cancelled-fixture", "--repo", repo), /OPEN|CANCELLED/i);
      refusal(f.call("push-sync", task, "--repo", "unbound"), /attach|bind|unbound/i);
      refusal(f.sync(), /branch|binding|分支/i);
      refusal(f.sync("--branch", "wrong"), /branch|binding|wrong|分支/i);
      refusal(f.call("push-sync", "no-head-fixture", "--repo", repo), /head|vanished|分支/i);
      expect(snapshot(f.s.work)).toEqual(before);
      expect(f.refs()).toEqual(refs);
      synced(f, head, ref(branch), head, ["--branch", branch]);
      expect(f.status().repos).toContainEqual(expect.objectContaining({ branch: "main", head_sha: f.base }));
      f.checkChain();
    });
  },
  timeout,
);

test(
  "P08 movement after the live origin query rolls back the push receipt and permits a clean retry",
  () => {
    withPushFixture((f) => {
      f.open();
      const head = f.advance();
      f.git("push", "origin", branch);
      const later = f.git("commit-tree", "HEAD^{tree}", "-p", head, "-m", "Concurrent local advance");
      const before = f.status();
      expect(before.repos[0].head_sha).toBe(f.base);
      const refs = f.refs();
      const trace = traceGit(f.s);
      Object.assign(f.s.env, {
        FORGE_FIXTURE_GIT_ADVANCE_TO: later,
        FORGE_FIXTURE_GIT_DIR: f.dir,
        FORGE_FIXTURE_GIT_REF: ref(branch),
      });
      refusal(f.sync(), /changed|mov(?:e|ed|ement)|drift|变动|变化/i);
      expect(existsSync(trace.injected)).toBe(true);
      expect(f.status()).toEqual(before);
      expect(f.refs()).toEqual({
        ...refs,
        local: refs.local.replace(ref(branch) + " " + head, ref(branch) + " " + later),
        localHeadOid: later,
      });
      assertReadOnly(trace.calls());
      f.git("push", "origin", branch);
      synced(f, later, ref(branch));
      f.checkChain();
    });
  },
  timeout,
);

for (const scenario of ["feature", "retained", "deleted", "packaged"] as const) {
  test(
    "L01 manual push closes normally for " + scenario,
    () => {
      withPushFixture(
        (f) => {
          const head = f.advance();
          f.open(head);
          f.frozen();
          f.gates(head);
          let remoteRef = ref(branch);
          let oid = head;
          if (scenario === "retained" || scenario === "deleted") {
            f.git("switch", "main");
            f.git("merge", "--ff-only", branch);
            oid = f.advance("Integration tip beyond feature");
            f.git("push", "origin", "main");
            remoteRef = ref("main");
            f.git("update-ref", "refs/remotes/origin/main", f.base);
            if (scenario === "deleted") f.git("branch", "-d", branch);
            expect(f.refs().remote).not.toContain(ref(branch) + " ");
            expect(f.refs().local).not.toContain("refs/remotes/origin/HEAD");
            expect(f.remote("rev-parse", remoteRef)).toBe(oid);
          } else {
            f.git("push", "origin", branch);
          }
          f.rejectClose(
            scenario === "deleted"
              ? /live branch .*could not be resolved|requires recorded push delivery evidence/i
              : missingPush,
          );
          const seq = synced(f, head, remoteRef, oid);
          expectReady(f, head);
          f.closeAndVerify();
          expect(f.status().events.some((event) => event.seq === seq)).toBe(true);
        },
        { packaged: scenario === "packaged" },
      );
    },
    timeout,
  );
}

test(
  "L02 a legal push receipt cannot fill a missing required staging receipt",
  () => {
    withPushFixture((f) => {
      const head = f.advance();
      f.open(head);
      f.frozen();
      f.gates(head, false);
      f.git("push", "origin", branch);
      synced(f, head, ref(branch));
      const readiness = f.readiness();
      expect(readiness.code).toBe(1);
      expect(JSON.parse(readiness.out)).toMatchObject({
        ready: false,
        required_evidence: [{ repo, branch, head, kind: "staging", status: "missing" }],
      });
      f.rejectClose(/staging/);
      f.checkChain();
    });
  },
  timeout,
);

test(
  "L02 an old push receipt cannot close a fully verified newer commit",
  () => {
    withPushFixture((f) => {
      const old = f.advance();
      f.open(old);
      f.frozen();
      f.gates(old);
      f.git("push", "origin", branch);
      synced(f, old, ref(branch));

      const head = f.advance("Independently verified newer candidate");
      expect(f.status().repos[0].head_sha).toBe(old);
      f.gates(head);
      expect(f.status().repos[0].head_sha).toBe(head);
      f.git("push", "origin", branch);
      expectReady(f, head);
      f.rejectClose(new RegExp("push delivery evidence for " + repo + "@" + head.slice(0, 8), "i"));
      synced(f, head, ref(branch));
      f.closeAndVerify();
    });
  },
  timeout,
);

test(
  "L03 an additional delivery stage still needs its own tool receipt",
  () => {
    withPushFixture(
      (f) => {
        const head = f.advance();
        f.open(head);
        f.frozen();
        f.gates(head);
        f.git("push", "origin", branch);
        synced(f, head, ref(branch));
        expectReady(f, head);
        f.rejectClose(missingPush);

        const ledger = new Ledger(f.s.work);
        try {
          ledger.recordEvidence({
            task_id: task,
            repo,
            branch,
            sha: head,
            kind: "prod",
            source: "tool",
            actor: "tool",
            status: "pass",
            summary: "Fixture delivery stage completed",
            meta: {
              delivery_endpoint: "push",
              stage_receipts: [
                { stage: "rollout", endpoint: "push", state: "completed", versions: [{ repo, head }] },
              ],
            },
          });
        } finally {
          ledger.closeDb();
        }
        f.closeAndVerify();
      },
      { rollout: true },
    );
  },
  timeout,
);

test(
  "L03 manual record cannot attest a push even when origin already contains the candidate",
  () => {
    withPushFixture((f) => {
      const head = f.advance();
      f.open(head);
      f.frozen();
      f.gates(head);
      f.git("push", "origin", branch);
      const before = f.status();
      refusal(
        f.call(
          "record",
          task,
          ...binding,
          "--sha",
          head,
          "--kind",
          "push",
          "--status",
          "pass",
          "--summary",
          "Fixture push attestation",
        ),
        /unsupported|kind|source|manual|工具|来源/i,
      );
      expect(f.status()).toEqual(before);
      expectReady(f, head);
      f.rejectClose(missingPush);
      synced(f, head, ref(branch));
      f.closeAndVerify();
    });
  },
  timeout,
);

test(
  "T01 close after deleting the branch binds the snapshot to the earlier push witness",
  () => {
    withPushFixture((f) => {
      const head = f.advance();
      f.open(head);
      f.frozen();
      f.gates(head);
      const freeze = f.status().events.findLast((event) => event.event_type === "SPEC_FROZEN");
      expect(freeze).toBeDefined();
      f.git("push", "origin", branch);
      const witness = synced(f, head, ref(branch));
      f.git("switch", "main");
      f.git("branch", "-D", branch);
      expect(f.refs().local).not.toContain(ref(branch) + " ");
      f.closeAndVerify();
      const events = f.status().events;
      const event = events.at(-1)!;
      expect(events.find((row) => row.seq === witness)?.sha).toBe(head);
      const pass = { state: "pass", missing: [] };
      expect(JSON.parse(event.payload_json).gate_snapshot).toMatchObject({
        captured_at: event.ts,
        endpoint: "push",
        readiness: pass,
        attachments: [
          {
            repo,
            branch,
            head_sha: head,
            freeze_seq: freeze!.seq,
            readiness: pass,
            stages: { spec: pass, review: pass, verify: pass, ship: pass },
          },
        ],
      });
    });
  },
  timeout,
);
