import { expect, test } from "bun:test";
import { bootstrap } from "../helpers/sandbox";
import { createWaiver, listWaivers, withEvidence } from "../helpers/evidence-fixture";

for (const [name, separator] of [
  ["vertical tab", "\u000b"],
  ["form feed", "\u000c"],
  ["next line", "\u0085"],
] as const) {
  test(`a leading or trailing ${name} leaves a baseline waiver pending`, () => {
    withEvidence(bootstrap, (f) => {
      const task = f.open(f.initRepo("service"), "approval-line-break", "push");
      const id = createWaiver(f, task, "staging");
      const phrase = "批准 " + id;
      const previous = listWaivers(f, task);
      const events = task.events();
      expect(previous).toEqual([expect.objectContaining({ waiver_id: id, status: "PENDING" })]);

      for (const prompt of [separator + phrase, phrase + separator]) {
        const results = f.s.hook("UserPromptSubmit", { session_id: "fixture-main", prompt });
        const hint = results
          .map(({ code, text }) => {
            expect(code, text).toBe(0);
            return text;
          })
          .join("\n");
        expect(hint).toMatch(/聊天框.*单独发送.*一行/);
        expect(hint).toContain(phrase);
        expect(listWaivers(f, task)).toEqual(previous);
        expect(task.events()).toEqual(events);
      }

      expect(f.approve(id).some(({ text }) => text.includes(id + " APPROVED"))).toBe(true);
      expect(listWaivers(f, task)).toEqual([expect.objectContaining({ waiver_id: id, status: "APPROVED" })]);
    });
  }, 60_000);
}
