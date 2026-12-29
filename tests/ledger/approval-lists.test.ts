import { afterAll, beforeAll, expect, test } from "bun:test";
import { releaseCLI } from "../helpers/historical-kit";
import { createWaiver, listWaivers, withEvidence } from "../helpers/evidence-fixture";
import { sandbox } from "../helpers/sandbox";

const release = sandbox();
const timeout = 60_000;
let candidate: string;
beforeAll(() => {
  candidate = releaseCLI(release);
}, timeout);
afterAll(() => release.cleanup());

for (const family of ["bw", "rb"] as const) {
  test(
    `A01–A04 ${family} approval parses complete main-session lists and applies each distinct ID`,
    () => {
      withEvidence(candidate, (f) => {
        const repo = f.initRepo("service");
        const task = f.open(repo, "approval-fixture", "push");
        const approvalEvents = (id: string) =>
          task
            .events()
            .filter(
              (event) =>
                event.event_type === "BASELINE_WAIVER_APPROVED" &&
                JSON.parse(event.payload_json).waiver_id === id,
            );
        function pending() {
          if (family === "bw") return createWaiver(f, task, "staging");
          const row = f.ledger("runbook", "create", "--title", "Fixture approval", "--pr", "service:42");
          expect(row.status).toBe("PENDING");
          expect(row.runbook_id).toMatch(/^rb-\d{4}-[a-f0-9]{4}$/);
          return row.runbook_id as string;
        }
        function state(id: string) {
          return family === "bw"
            ? listWaivers(f, task).find((waiver) => waiver.waiver_id === id)
            : f.ledger("runbook", "show", id);
        }
        function expectPending(id: string) {
          expect(state(id)).toMatchObject({ status: "PENDING" });
          if (family === "bw") expect(approvalEvents(id)).toHaveLength(0);
          else expect(state(id).approved_at ?? null).toBeNull();
        }
        function expectApproved(id: string) {
          expect(state(id)).toMatchObject({ status: "APPROVED" });
          if (family === "bw") expect(approvalEvents(id)).toHaveLength(1);
          else
            expect(state(id)).toMatchObject({
              approved_session_id: "fixture-main",
              approved_at: expect.any(String),
            });
        }
        function prompt(text: string, child = false) {
          return f.s
            .hook("UserPromptSubmit", {
              session_id: "fixture-main",
              prompt: text,
              ...(child && { agent_id: "fixture-child" }),
            })
            .map((result) => {
              expect(result.code, result.text).toBe(0);
              const payload = result.text.trim();
              return payload ? (JSON.parse(payload).hookSpecificOutput?.additionalContext ?? "") : "";
            })
            .join("\n");
        }
        const notesFor = (message: string, id: string) =>
          message.split("\n").filter((line) => line.includes(id));
        function successNotes(message: string, id: string) {
          return notesFor(message, id).filter((line) => /\bAPPROVED\b/.test(line));
        }

        const untouched = pending();
        for (const [prefix, separators] of [
          ["批准", []],
          ["approve", []],
          ["批准", [" "]],
          ["approve", [", "]],
          ["批准", ["，"]],
          ["approve", [",", " ", "， "]],
        ] as const) {
          const ids = Array.from({ length: separators.length + 1 }, pending);
          const body = ids.reduce((text, id, index) => (index ? text + separators[index - 1] + id : id), "");
          const message = prompt(prefix + " " + body);
          for (const id of ids) {
            expect(successNotes(message, id), message).toHaveLength(1);
            expectApproved(id);
          }
          expectPending(untouched);
        }

        const first = pending();
        const last = pending();
        const missing = `${family}-0000-ffff`;
        const partial = prompt(`approve ${first}, ${missing}，${last} ${first} ${missing}`);
        for (const id of [first, last]) {
          expect(notesFor(partial, id), partial).toHaveLength(1);
          expect(successNotes(partial, id), partial).toHaveLength(1);
          expectApproved(id);
        }
        const failures = notesFor(partial, missing);
        expect(failures, partial).toHaveLength(1);
        expect(failures[0]).toMatch(/PENDING|not found|不存在|未找到/i);

        const childTarget = pending();
        if (family === "rb") {
          const truncated = untouched.slice(0, -1);
          expect(prompt(`批准 ${truncated}`)).toMatch(/PENDING|not found|不存在|未找到/i);
          expectPending(untouched);
        }
        for (const bad of [
          `approve ${untouched} and release`,
          `review first then approve ${untouched}`,
          `do not approve ${untouched}`,
          `批准 ${untouched}\n${childTarget}`,
          untouched,
          `批准 ${untouched} ${childTarget}!`,
          `批准 ${untouched} ${childTarget.replace("-", "_")}`,
          `批准 ${untouched},`,
        ]) {
          const result = prompt(bad);
          for (const id of [untouched, childTarget]) {
            expect(successNotes(result, id), bad).toHaveLength(0);
            expectPending(id);
          }
        }
        for (const text of [`批准 ${untouched}`, `approve ${untouched}, ${childTarget}`]) {
          const result = prompt(text, true);
          for (const id of [untouched, childTarget]) {
            expect(successNotes(result, id)).toHaveLength(0);
            expectPending(id);
          }
        }
        const main = prompt(`approve ${untouched}, ${childTarget}`);
        for (const id of [untouched, childTarget]) {
          expect(successNotes(main, id), main).toHaveLength(1);
          expectApproved(id);
        }
      });
    },
    timeout,
  );
}
