import { expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { snapshot } from "../helpers/ledger-snapshot";
import { prompt } from "./approval-fixture";
import { rexFixture } from "./fixture";
import { deliveryFixture, expectDrift, item, pending, terminalFixture } from "./remote-fixture";

for (const endpoint of ["push", "pr"]) {
  for (const witnessKind of ["runbook", "fast_track"]) {
    test(`T01-1/3/5 exact ${endpoint} ${witnessKind} rejects remote-only drift before submission and witness`, () => {
      const f = rexFixture();
      try {
        const { json, task, git, base, head, liveBase } = deliveryFixture(f, endpoint);
        const rb = json(
          "ledger",
          "runbook",
          "create",
          "--task",
          task,
          "--title",
          "Exact delivery",
          "--exact",
          ...(endpoint === "push" ? ["--push", "service:main"] : ["--pr", "service:1"]),
        ).runbook_id;
        const ft = json(
          "ledger",
          "fast-track",
          "prepare",
          task,
          "--to",
          endpoint,
          "--paths",
          "value.js",
          "--runbook",
          rb,
        ).envelope_id;
        const initial = pending(f);
        item(f, rb);
        item(f, ft);
        const witnessId = witnessKind === "runbook" ? rb : ft;
        const prepare = terminalFixture(f);
        const prepared = prepare(witnessKind, witnessId, item(f, witnessId).fingerprint);
        expect(prepared.code, prepared.err + prepared.out).toBe(0);
        expect(JSON.parse(prepared.out).status).toBe("prepared");

        // Keep the initiating checkout, origin URL and ledger unchanged. For PRs even the
        // PR view may lag the live target branch, so move only the mock API value.
        if (endpoint === "push") {
          const bare = join(f.root, "service.git");
          const remote = (...args: string[]) => f.git(bare, ...args).trim();
          const next = remote(
            "-c",
            "user.name=Fixture",
            "-c",
            "user.email=fixture@example.invalid",
            "commit-tree",
            base + "^{tree}",
            "-p",
            base,
            "-m",
            "Independent remote change",
          );
          remote("update-ref", "refs/heads/main", next, base);
          expect(remote("rev-parse", "refs/heads/main")).toBe(next);
        } else {
          const next = git("commit-tree", base + "^{tree}", "-p", base, "-m", "Independent remote change");
          writeFileSync(liveBase, next + "\n");
        }
        expect(git("rev-parse", "HEAD")).toBe(head);
        const before = snapshot(f.work);
        prompt(f, JSON.parse(prepared.out).line);
        expect(snapshot(f.work)).toEqual(before);
        expectDrift(f, rb, "runbook", initial, terminalFixture(f));
        expectDrift(f, ft, "fast_track", initial, terminalFixture(f));
      } finally {
        f.cleanup();
      }
    }, 90_000);
  }
}
