import { expect, test } from "bun:test";
import { parse, stringify } from "yaml";
import { snapshot } from "../helpers/ledger-snapshot";
import { withReviewDelivery } from "../helpers/review-delivery";
import { refusal, success } from "../helpers/lifecycle-fixture";

type Fixture = Parameters<Parameters<typeof withReviewDelivery>[0]>[0];
const ordinaryReason = "The prose change leaves the staging observation applicable";
const timeout = 30_000;

function staging(f: Fixture) {
  const file = ".workbench/workbench.yaml";
  const config = parse(f.s.read(file));
  config.extensions.verification.required_evidence = ["staging"];
  config.extensions.review = { required_roles: { targeted: ["quality"] } };
  f.s.privateFile(file, stringify(config));
}

function attest(f: Fixture, sha: string, status = "pass") {
  return f.ledger(
    "record",
    f.task,
    "--repo",
    "app",
    "--branch",
    "main",
    "--sha",
    sha,
    "--kind",
    "staging",
    "--status",
    status,
    "--summary",
    "Staging fixture observation",
    ...(status === "fail" ? ["--meta", JSON.stringify({ action_id: "acceptance" })] : []),
  );
}

function advance(f: Fixture, from: string, reason = ordinaryReason) {
  return f.s.run([
    f.s.forge,
    "ledger",
    "advance",
    f.task,
    "--from",
    from,
    "--kind",
    "staging",
    "--reason",
    reason,
    "--json",
  ]);
}

function ready(f: Fixture) {
  const result = f.s.run([f.s.forge, "ledger", "readiness", f.task, "--json"]);
  expect(result.out, result.err).not.toBe("");
  return JSON.parse(result.out);
}

function rejectedWrite(f: Fixture, from: string, diagnostic: RegExp) {
  const before = snapshot(f.s.work);
  refusal(advance(f, from), diagnostic);
  expect(snapshot(f.s.work)).toEqual(before);
}

test(
  "B2 action metadata does not hide a later source failure from either hop",
  () => {
    withReviewDelivery((f) => {
      staging(f);
      const source = f.change("first candidate");
      attest(f, source);
      f.native(f.base, source);
      const middle = f.change("second candidate");
      f.native(source, middle);
      const [first] = success(advance(f, source));
      const target = f.change("third candidate");
      f.native(middle, target);
      const [second] = success(advance(f, middle));
      expect(second.carried_from_seq).toBe(first.seq);
      expect(ready(f).required_evidence).toContainEqual(
        expect.objectContaining({ kind: "staging", status: "pass" }),
      );

      attest(f, source, "fail");
      const view = ready(f);
      expect(view.required_evidence).toContainEqual(
        expect.objectContaining({ kind: "staging", status: "missing" }),
      );
      for (const row of [first, second]) {
        expect(view.evidence_advancements).toContainEqual(
          expect.objectContaining({
            seq: row.seq,
            valid: false,
            accepted: false,
            invalid_reason: expect.any(String),
          }),
        );
      }
      rejectedWrite(f, source, /fail/i);
      rejectedWrite(f, middle, /fail|invalid|advance/i);
    });
  },
  timeout,
);

test(
  "B2 the exact target failure takes priority even with action metadata",
  () => {
    withReviewDelivery((f) => {
      staging(f);
      const source = f.change("first candidate");
      attest(f, source);
      const target = f.change("second candidate");
      f.native(f.base, target);
      const failure = attest(f, target, "fail");
      expect(ready(f).required_evidence).toContainEqual(
        expect.objectContaining({ kind: "staging", status: "fail", receipt_seq: failure.seq }),
      );
      rejectedWrite(f, source, /fail/i);
      attest(f, target);
      const [proof] = success(advance(f, source));
      expect(proof.sha).toBe(target);
      const later = attest(f, target, "fail");
      const view = ready(f);
      expect(view.required_evidence).toContainEqual(
        expect.objectContaining({ kind: "staging", status: "fail", receipt_seq: later.seq }),
      );
      expect(view.evidence_advancements).toContainEqual(
        expect.objectContaining({ seq: proof.seq, valid: false, accepted: false }),
      );
    });
  },
  timeout,
);

test(
  "B3 an unbound legacy review is readable but cannot provide advancement coverage",
  () => {
    withReviewDelivery((f) => {
      staging(f);
      const source = f.change("first candidate");
      attest(f, source);
      const target = f.change("second candidate");
      const report = f.s.privateFile(
        ".workbench/runs/legacy-review.md",
        "Historical report for the full range.\n",
      );
      const legacy = f.ledger(
        "review-record",
        f.task,
        "--repo",
        "app",
        "--branch",
        "main",
        "--role",
        "quality",
        "--base",
        f.base,
        "--head",
        target,
        "--status",
        "pass",
        "--summary",
        "Historical review passed",
        "--report",
        report,
      );
      expect(f.reviews()).toContainEqual(
        expect.objectContaining({ seq: legacy.seq, status: "pass", session_id: null, head: target }),
      );
      rejectedWrite(f, source, /review|session/i);
      f.native(f.base, target);
      const [proof] = success(advance(f, source));
      expect(proof.sha).toBe(target);
    });
  },
  timeout,
);

test(
  "Q3 close archives redact runtime query arguments in advancement reasons",
  () => {
    withReviewDelivery((f) => {
      staging(f);
      const source = f.change("first candidate");
      attest(f, source);
      const target = f.change("second candidate");
      f.native(f.base, target);
      f.verify();
      const opaque = "query-fixture-opaque-observation";
      const reason = `Recorded staging observation.\nforge rt query --expr 'SCAN 0' --param scope=${opaque}`;
      const [proof] = success(advance(f, source, reason));
      expect(proof.reason).toBe(reason);
      f.deliver(f.authorize());
      f.ledger("archive", f.task);
      const directory = `.workbench/audit/${f.task}`;
      const json = f.s.read(`${directory}/summary.json`);
      const markdown = f.s.read(`${directory}/summary.md`);
      for (const artifact of [json, markdown]) {
        expect(artifact).toContain("Recorded staging observation");
        expect(artifact).not.toContain(opaque);
      }
      expect(JSON.parse(json).evidence_advancements).toContainEqual(
        expect.objectContaining({
          seq: proof.seq,
          sha: target,
          reason: expect.stringContaining("Recorded staging observation"),
        }),
      );
      const event = f.status().events.find((event: { seq: number }) => event.seq === proof.seq);
      expect(JSON.parse(event.payload_json).reason).toBe(reason);
    });
  },
  timeout,
);
