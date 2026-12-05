import { expect, test } from "bun:test";
import { message, withAudit } from "../helpers/audit-cli";

test(
  "T17 fresh installation ignores generated audit artifacts",
  () =>
    withAudit((f) => {
      f.s.git(f.s.work, "init", "-b", "main");
      f.open("hidden", ["--session-id", "hidden"]);
      f.put("hidden", [message(1, "user", "fresh installation content")]);
      f.json("archive", "hidden");
      for (const file of ["trace.jsonl", "summary.json", "summary.md"]) {
        const path = ".workbench/audit/hidden/" + file;
        expect(f.s.git(f.s.work, "check-ignore", path).trim()).toBe(path);
      }
    }),
  30_000,
);
