import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { runs, withCleanupFixture } from "./heavy-runs-extension-fixture";

test.each([true, false])(
  "R2 cross-task lease with missing output first=%s protects valid cwd",
  (missingFirst) => {
    withCleanupFixture(({ s, configure, open, close, prune, snapshot }) => {
      configure({ runs_cleanup: { reclaimable_globs: ["**/cache"] } });
      open("lease-owner");
      open("terminal");
      close("terminal");
      const cwd = join(s.work, runs, "terminal/cache");
      const content = s.privateFile(runs + "/terminal/cache/payload", "in use");
      const disjoint = s.privateFile(runs + "/terminal/other/cache/payload", "free");
      const outputPath = join(s.work, runs, "lease-owner/verify/future-output.json");
      expect(existsSync(outputPath)).toBe(false);
      const record = missingFirst
        ? { outputPath, cwd, pid: process.pid }
        : { cwd, outputPath, pid: process.pid };
      const lease = s.privateFile(runs + "/lease-owner/verify/lease-live.json", JSON.stringify(record));
      const before = snapshot();

      const preview = prune("--task", "terminal");
      expect(preview.candidates).toEqual([runs + "/terminal/other/cache"]);
      expect(readFileSync(disjoint, "utf8")).toBe("free");
      const applied = prune("--task", "terminal", "--apply");
      expect(applied.deleted).toEqual(preview.candidates);
      expect(applied.deleted_bytes).toBe(4);
      expect(existsSync(disjoint)).toBe(false);
      expect(readFileSync(content, "utf8")).toBe("in use");
      expect(JSON.parse(readFileSync(lease, "utf8"))).toEqual(record);
      expect(snapshot()).toEqual(before);
    });
  },
  60_000,
);
