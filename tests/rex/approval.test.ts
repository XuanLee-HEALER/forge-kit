import { expect, test } from "bun:test";
import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import { snapshot } from "../helpers/ledger-snapshot";
import { approvalFixture, mainSession, openSpec, prompt, setupWorkbench } from "./approval-fixture";
import { cli, rexFixture } from "./fixture";
import { actionMock } from "./action-mock";

interface PendingItem {
  id: string;
  kind: string;
  status: string;
  actions: string[];
  task_ids: string[];
  target: unknown;
  summary: unknown;
  scope: unknown;
  versions: unknown;
  risk: unknown;
  impact: unknown;
  timing: unknown;
  fingerprint: string;
}
interface PendingResult {
  workbench_root: string;
  pending: PendingItem[];
  revocable: PendingItem[];
}

const timeout = 90_000;

test(
  "T28 pending approval commands emit permission waiting on real Rex TTY",
  () => {
    const base = rexFixture();
    try {
      base.env.REX_BLOCK = "fixture-pane";
      const observed: string[] = [];
      const f = approvalFixture(base, (...args) => {
        const kind = args[1];
        if (!["review-record", "waiver", "runbook", "fast-track"].includes(kind)) return base.ok(...args);
        const output = base.privateFile("approval-output.json", "");
        const result = base.run([
          "/usr/bin/script",
          "-q",
          "/dev/null",
          "/bin/sh",
          "-c",
          'out="$1"; shift; exec "$@" > "$out"',
          "fixture",
          output,
          process.execPath,
          cli,
          ...args,
        ]);
        expect(result.code, result.out + result.err).toBe(0);
        const frames = [...(result.out + result.err).matchAll(/\x1b\]7501;([^\x1b]*)\x1b\\/g)];
        const receipt = readFileSync(output, "utf8");
        if (kind === "review-record") {
          expect(JSON.parse(receipt).circuit_breaker?.triggered).not.toBe(true);
          expect(frames).toHaveLength(0);
        } else {
          expect(frames).toHaveLength(1);
          expect(frames[0][1]).toMatch(/^state=blocked:kind=permission:app=forge:msg=[A-Za-z0-9+/]+={0,2}$/);
        }
        observed.push(kind);
        return receipt;
      });
      const book = f.runbook("rb-notify");
      const fastTrack = f.fastTrack();
      expect(observed).toEqual(["review-record", "waiver", "waiver", "runbook", "fast-track"]);
      const pending: PendingResult = JSON.parse(f.ok("rex", "pending", "--json"));
      for (const id of [f.rw, f.bw, book, fastTrack]) {
        expect(pending.pending.find((item) => item.id === id)?.status).toBe("PENDING");
      }
    } finally {
      base.cleanup();
    }
  },
  timeout,
);

test(
  "T01-1 pending projects the current eligible approvals and separate revoke actions without ledger writes",
  () => {
    const base = rexFixture();
    const other = rexFixture();
    try {
      const f = approvalFixture(base);
      const rb = f.runbook("rb-awaiting");
      const active = f.runbook("rb-authorized");
      const revoked = f.runbook("rb-revoked");
      prompt(f, `批准 ${active}`);
      prompt(f, `撤销 ${revoked}`);
      openSpec(f, "confirmed-spec");
      prompt(f, "确认规格 confirmed-spec");
      const invalid = openSpec(f, "unresolved-spec");
      writeFileSync(invalid, "# Requirements\n- OPEN: Unresolved assumption\n");
      const ft = f.fastTrack();
      const bg = f.prepareBreakGlass();
      setupWorkbench(other);
      openSpec(other, "foreign-spec");
      const before = snapshot(f.work);
      const otherBefore = snapshot(other.work);
      const expected = [
        ["spec", f.existingSpec, [f.existingSpec]],
        ["runbook", rb, []],
        ["fast_track", ft, [f.task]],
        ["review_waiver", f.rw, [f.task]],
        ["baseline_waiver", f.bw, [f.task]],
        ["break_glass", bg, []],
      ] as const;
      const parsed: PendingResult = JSON.parse(f.ok("rex", "pending", "--json"));
      expect(parsed.workbench_root).toBe(realpathSync(f.work));
      expect(parsed.pending.map((p) => p.id).sort()).toEqual(expected.map(([, id]) => id).sort());
      for (const [kind, id, tasks] of expected) {
        const item = parsed.pending.find((p) => p.id === id)!;
        expect(item).toMatchObject({ kind, id, task_ids: tasks, actions: ["approve"] });
        expect(item.status).toMatch(/PENDING|PREPARED/);
        expect(item.fingerprint).toMatch(/^[a-f0-9]{64}$/);
        expect(item.target).not.toBeNull();
        expect(item.summary).not.toBeNull();
        expect(item.scope).not.toBeUndefined();
        expect(item.versions).not.toBeUndefined();
      }
      expect(parsed.pending.find((item) => item.id === f.rw)?.risk).toBe("L3");
      expect(parsed.revocable.map(({ id }) => id).sort()).toEqual([rb, active, ft, bg].sort());
      expect(parsed.revocable.every(({ actions }) => actions.includes("revoke"))).toBe(true);
      expect(parsed.revocable.find(({ id }) => id === active)?.status).toBe("APPROVED");
      const plain = f.ok("rex", "pending");
      for (const [, id] of expected) expect(plain).toContain(id);
      for (const id of [revoked, "confirmed-spec", "unresolved-spec", "foreign-spec"])
        expect(plain).not.toContain(id);
      expect(snapshot(f.work)).toEqual(before);
      expect(snapshot(other.work)).toEqual(otherBefore);
      expect(f.calls()).toEqual([]);
    } finally {
      base.cleanup();
      other.cleanup();
    }
  },
  timeout,
);

test(
  "T01-1 empty workbench pending CLI is explicit and has no terminal side effect",
  () => {
    const f = rexFixture();
    try {
      setupWorkbench(f);
      expect(JSON.parse(f.ok("rex", "pending", "--json"))).toMatchObject({ pending: [], revocable: [] });
      expect(f.ok("rex", "pending")).toMatch(/no pending|empty|暂无|没有待/i);
      expect(f.calls()).toEqual([]);
    } finally {
      f.cleanup();
    }
  },
  timeout,
);

test(
  "T01-5 manual SSOT confirmation and alias still work without Rex, including inaccessible XDG storage",
  () => {
    const f = rexFixture();
    try {
      setupWorkbench(f);
      delete f.env.REX_BLOCK;
      const badXdg = f.privateFile("../not-a-directory", "fixture sentinel");
      f.env.XDG_DATA_HOME = badXdg;
      for (const [id, verb] of [
        ["manual-primary", "确认规格"],
        ["manual-alias", "confirm spec"],
      ]) {
        openSpec(f, id);
        prompt(f, `${verb} ${id}`, { agent_id: "fixture-child", agent_type: "scanner" });
        const status = () => JSON.parse(f.ok("ledger", "status", "--task", id, "--json"));
        expect(status().spec.ssot_confirmed).toBe(false);
        prompt(f, `${verb} ${id}`);
        const confirmed = status();
        expect(confirmed.spec.ssot_confirmed).toBe(true);
        expect(
          confirmed.events.filter((event: { event_type: string }) => event.event_type === "SPEC_CONFIRMED"),
        ).toEqual([expect.objectContaining({ actor: "human", session_id: mainSession })]);
      }
      expect(f.calls()).toEqual([]);
    } finally {
      f.cleanup();
    }
  },
  timeout,
);

test(
  "T01-2/3/4 installed approval Action confirms each exact operation, preserves target and refuses forged, stale and cancelled requests",
  () => {
    const base = rexFixture();
    try {
      const f = approvalFixture(base);
      const rb = f.runbook("rb-awaiting");
      const ft = f.fastTrack();
      const bg = f.prepareBreakGlass();
      const pending: PendingResult = JSON.parse(f.ok("rex", "pending", "--json"));
      f.install();
      const root = realpathSync(f.work);
      const original = snapshot(f.work);
      const operations = [
        ["spec", f.existingSpec, "approve", "确认规格"],
        ["runbook", rb, "approve", "批准"],
        ["fast_track", ft, "approve", "快轨批准"],
        ["review_waiver", f.rw, "approve", "批准"],
        ["baseline_waiver", f.bw, "approve", "批准"],
        ["break_glass", bg, "approve", "进入应急模式"],
        ["runbook", rb, "revoke", "撤销"],
        ["fast_track", ft, "revoke", "快轨撤销"],
        ["break_glass", bg, "revoke", "撤销应急模式"],
      ] as const;
      const execute = (entry: (typeof operations)[number], overrides: Record<string, unknown> = {}) => {
        const [kind, id, operation, prefix] = entry;
        const line = `${prefix} ${id}`;
        return actionMock(f, {
          action: "forge_approve",
          root,
          pending,
          kind,
          id,
          operation,
          line,
          choices: [line, "confirm"],
          ...overrides,
        });
      };
      for (const operation of operations) {
        const [, id, , prefix] = operation;
        const line = `${prefix} ${id}`;
        const trace = execute(operation, { failure: "focus-switch" });
        expect(trace.result.status).toBe("submitted");
        expect(trace.result.detail).toMatch(/witness|见证/i);
        expect(trace.writes).toEqual([{ block_id: "block-one", data: line + "\r", after_picks: 2 }]);
        const pickEvents = trace.trace.filter((entry) => entry.kind === "pick");
        expect(pickEvents).toHaveLength(2);
        const details = JSON.stringify(pickEvents[1].value);
        for (const field of ["Target", "Summary", "Scope", "Versions", "Risk", "Impact", "Timing"])
          expect(details).toContain(field);
        expect(details).toContain(id);
        expect(details).toContain(line);
        if (id === f.rw) expect(details).toContain("L3");
        expect(trace.trace.findIndex((entry) => entry.kind === "write")).toBeGreaterThan(
          trace.trace.indexOf(pickEvents[1]),
        );
        expect(snapshot(f.work)).toEqual(original);
      }
      const spec = operations[0];
      const changed = structuredClone(pending);
      changed.pending.find((item) => item.id === f.existingSpec)!.fingerprint = "f".repeat(64);
      const expired = structuredClone(pending);
      expired.pending = expired.pending.filter((item) => item.id !== f.existingSpec);
      for (const [failure, drift] of [
        ["drift", changed],
        ["expired", expired],
        ["wrong-workbench", null],
        ["wrong-cwd", null],
        ["unknown-session", null],
        ["new-session", null],
        ["unknown-pane", null],
        ["cancel", null],
        ["ui-failed", null],
        ["forged-choice", null],
        ["wrong-line", null],
        ["prepared-expired", null],
      ] as const) {
        const result = execute(spec, { failure, drift });
        expect(result.result.status, failure).not.toBe("submitted");
        expect(result.writes, failure).toEqual([]);
        expect(snapshot(f.work)).toEqual(original);
      }
      // Neither caller parameters nor an injected identifier can stand in for a human confirmation.
      const supplied = {
        cwd: root,
        confirmed: true,
        id: f.existingSpec,
        command: "批准 rb-arbitrary",
        line: "批准 rb-arbitrary\nextra",
      };
      const cancelled = execute(spec, { args: supplied, failure: "cancel" });
      expect(cancelled.result.status).toBe("cancelled");
      expect(cancelled.writes).toEqual([]);
      const injected = structuredClone(pending);
      injected.pending[0] = { ...injected.pending[0], id: f.existingSpec + "\nextra" };
      expect(execute(spec, { pending: injected, failure: "forged-choice" }).writes).toEqual([]);
      const duplicate = execute(spec, { failure: "double-click" });
      expect(duplicate.trace.find((event) => event.kind === "double-click")?.value).toMatchObject({
        status: "busy",
      });
      expect(duplicate.writes).toHaveLength(1);
      const uncertain = execute(spec, { failure: "unknown-write" });
      expect(uncertain.result.status).not.toBe("submitted");
      expect(uncertain.writes).toEqual([
        { block_id: "block-one", data: `确认规格 ${f.existingSpec}\r`, after_picks: 2 },
      ]);
      expect(execute(spec).result.status).toBe("submitted");
      expect(snapshot(f.work)).toEqual(original);
      expect(f.calls().every((args) => args[0] === "do")).toBe(true);
    } finally {
      base.cleanup();
    }
  },
  timeout,
);

test(
  "T01-1/5 waivers bound to a closed task are no longer pending candidates",
  () => {
    const base = rexFixture();
    try {
      const f = approvalFixture(base);
      const initial: PendingResult = JSON.parse(f.ok("rex", "pending", "--json"));
      expect(initial.pending.map((item) => item.id)).toContain(f.rw);
      expect(initial.pending.map((item) => item.id)).toContain(f.bw);
      f.privateFile("service/main.txt", "new revision\n");
      f.git("commit", "-am", "Supersede the reviewed revision");
      const advanced = snapshot(f.work);
      const afterHead: PendingResult = JSON.parse(f.ok("rex", "pending", "--json"));
      expect(afterHead.pending.map((item) => item.id)).toContain(f.rw);
      expect(afterHead.pending.map((item) => item.id)).not.toContain(f.bw);
      prompt(f, `批准 ${f.bw}`);
      expect(snapshot(f.work)).toEqual(advanced);
      f.ok(
        "ledger",
        "close",
        f.task,
        "--force-incomplete",
        "--reason",
        "Fixture closes without authorization",
        "--no-archive",
      );
      const before = snapshot(f.work);
      const pending: PendingResult = JSON.parse(f.ok("rex", "pending", "--json"));
      for (const id of [f.rw, f.bw]) {
        expect(pending.pending.map((item) => item.id)).not.toContain(id);
        prompt(f, `批准 ${id}`);
        expect(snapshot(f.work)).toEqual(before);
      }
    } finally {
      base.cleanup();
    }
  },
  timeout,
);
