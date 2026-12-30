import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { runs, withCleanupFixture } from "../ledger/heavy-runs-extension-fixture";

test("R2 legacy whole-directory selection is disclosed in help and preserves its deletion contract", () => {
  withCleanupFixture(({ s, configure, call, open, close, prune }) => {
    const help = call("ledger", "prune", "--help");
    expect(help.code).toBe(0);
    const normalized = help.out.replace(/\s+/g, " ");
    expect(normalized).toMatch(/extra_globs.*(?:including|delete|remove).*unregistered reports/i);
    expect(normalized).toMatch(/top-level memory\.md/i);

    configure({ runs_cleanup: { extra_globs: ["dist"] } });
    open("legacy");
    close("legacy");
    const root = runs + "/legacy";
    const discarded = [
      s.privateFile(root + "/dist/report.md", "old report"),
      s.privateFile(root + "/dist/nested/memory.md", "nested memory"),
    ];
    const kept = s.privateFile(root + "/memory.md", "task memory");
    const preview = prune("--task", "legacy");
    expect(preview.candidates).toEqual([root + "/dist"]);
    expect(discarded.map((file) => readFileSync(file, "utf8"))).toEqual(["old report", "nested memory"]);

    const applied = prune("--task", "legacy", "--apply");
    expect(applied.deleted).toEqual(preview.candidates);
    for (const file of discarded) expect(existsSync(file)).toBe(false);
    expect(readFileSync(kept, "utf8")).toBe("task memory");
  });
}, 60_000);
