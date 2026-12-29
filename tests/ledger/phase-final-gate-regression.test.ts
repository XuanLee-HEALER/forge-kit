import { expect, test } from "bun:test";
import { parse, stringify } from "yaml";
import { phaseSession, withPhaseFixture } from "../helpers/phase-checkpoint";
import { refusal, success } from "../helpers/lifecycle-fixture";

for (const phased of [false, true]) {
  test(`Q5 ${phased ? "phase" : "ordinary"} readiness honors colliding manual and configured failure metadata`, () => {
    withPhaseFixture((f) => {
      const config = parse(f.s.read(".workbench/workbench.yaml"));
      config.extensions.verification.required_evidence = ["smoke"];
      f.s.privateFile(".workbench/workbench.yaml", stringify(config));
      const t = f.open();
      if (phased) t.start("p1");
      const head = f.primary.commit("change.txt");
      t.review();
      success(t.verify());
      const record = (kind: string, status: string, collision = false) =>
        f.ledger(
          "record",
          t.id,
          ...f.target(f.primary),
          "--sha",
          head,
          "--kind",
          kind,
          "--status",
          status,
          "--summary",
          `${kind} fixture ${status}`,
          ...(collision ? ["--meta", '{"verification_scope":"phase"}'] : []),
        );
      const readiness = () => f.call("ledger", "readiness", t.id, "--json");
      record("smoke", "pass");
      record("manual", "pass");
      expect(success(readiness()).ready).toBe(true);
      for (const kind of ["manual", "smoke"]) {
        const fail = record(kind, "fail", true);
        const result = readiness();
        const view = JSON.parse(result.out);
        expect(result.code).not.toBe(0);
        expect(view.ready).toBe(false);
        expect(view.missing.join("\n")).toMatch(new RegExp(kind + ".*fail", "i"));
        if (kind === "smoke")
          expect(view.required_evidence).toContainEqual(
            expect.objectContaining({ kind, status: "fail", receipt_seq: fail.seq }),
          );
        refusal(f.call("ledger", "close", t.id), new RegExp(kind + ".*fail", "i"));
        expect(t.status().task.status).toBe("OPEN");
        record(kind, "pass");
        expect(success(readiness()).ready).toBe(true);
      }
      expect(f.ledger("close", t.id).task.status).toBe("CLOSED");
    });
  }, 120_000);
}

for (const forced of [false, true]) {
  test(`B3 attached phase investigation ${forced ? "forced" : "normal"} close requires current full verification`, () => {
    withPhaseFixture((f) => {
      const id = "investigation-phase";
      const r = f.primary;
      f.ledger(
        "open",
        id,
        "--title",
        id,
        "--endpoint",
        "investigation",
        "--depth",
        "full",
        ...f.target(r),
        "--worktree",
        r.dir,
        "--base",
        r.base,
        "--head",
        r.head(),
      );
      f.s.privateFile(
        `.workbench/specs/${id}/ssot.md`,
        "Fixture investigation.\n\n## Assumptions & Missing Inputs\n- NONE\n",
      );
      f.s.privateFile(`.workbench/specs/${id}/tech-spec.md`, "Fixture implementation.\n");
      f.s.privateFile(`.workbench/specs/${id}/test-spec.md`, "Fixture verification.\n");
      for (const hook of f.s.hook("UserPromptSubmit", { session_id: phaseSession, prompt: `确认规格 ${id}` }))
        expect(hook.code, hook.text).toBe(0);
      f.ledger("freeze", id, "--lock-tests", "contract.txt");
      f.ledger("phase", "start", id, "--id", "p1", "--title", "Investigation", "--json");
      const verify = (...args: string[]) =>
        success(f.call("verify", "--task", id, "--repo", r.name, "--cwd", r.dir, "--offline", ...args));
      const close = () =>
        f.call(
          "ledger",
          "close",
          id,
          ...(forced ? ["--force-incomplete", "--reason", "Fixture investigation"] : []),
        );
      const status = () => f.ledger("status", "--task", id, "--json");
      r.commit("investigation.txt");
      verify("--stage", "test", "--stage", "docs");
      refusal(close(), /final full verification/i);
      expect(status().task.status).toBe("OPEN");
      verify("--mode", "all");
      expect(success(close()).task.status).toBe("CLOSED");
      const closed = status();
      expect(closed.task.status).toBe("CLOSED");
      const gate = JSON.parse(
        closed.events.findLast((row: { event_type: string }) => row.event_type === "TASK_CLOSED")
          .payload_json,
      ).gate_snapshot;
      expect(gate).toMatchObject({
        endpoint: "investigation",
        readiness: { state: "not_applicable" },
        attachments: [{ repo: r.name, branch: r.branch, readiness: { state: "not_applicable" } }],
      });
    });
  }, 120_000);
}

test("Q5 colliding failure metadata cannot advance a previously passed receipt to a new HEAD", () => {
  withPhaseFixture((f) => {
    const config = parse(f.s.read(".workbench/workbench.yaml"));
    config.extensions.verification.required_evidence = ["smoke"];
    f.s.privateFile(".workbench/workbench.yaml", stringify(config));
    const t = f.open();
    const source = f.primary.commit("first.md");
    t.review();
    success(t.verify());
    const record = (kind: string, status: string, collision = false) =>
      f.ledger(
        "record",
        t.id,
        ...f.target(f.primary),
        "--sha",
        source,
        "--kind",
        kind,
        "--status",
        status,
        "--summary",
        "Fixture observation",
        ...(collision ? ["--meta", '{"verification_scope":"phase"}'] : []),
      );
    for (const kind of ["manual", "smoke"]) {
      record(kind, "pass");
      record(kind, "fail", true);
    }
    const head = f.primary.commit("second.md");
    t.review();
    for (const kind of ["manual", "smoke"]) {
      const advance = () =>
        f.call(
          "ledger",
          "advance",
          t.id,
          ...f.target(f.primary),
          "--from",
          source,
          "--to",
          head,
          "--kind",
          kind,
          "--reason",
          "Fixture prose change",
          "--json",
        );
      const before = t.events();
      refusal(advance(), /fail|source|pass|receipt/i);
      expect(t.events()).toEqual(before);
      record(kind, "pass");
      expect(success(advance())).toContainEqual(expect.objectContaining({ kind, sha: head }));
    }
  });
}, 120_000);
