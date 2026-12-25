import { expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { reviewSession } from "../helpers/review-session";
import { candidateCli, parentSession, parentFixture } from "../ledger/parent-fixture";

test("T05-1 triggered review circuit breaker reports permission waiting on a Rex TTY", () => {
  const f = parentFixture();
  const s = f.s;
  try {
    s.env.XDG_CONFIG_HOME = join(s.home, "config");
    s.env.XDG_DATA_HOME = join(s.home, "data");
    s.env.CODEX_HOME = join(s.home, ".codex");
    s.env.REX_BLOCK = "fixture-review-pane";
    writeFileSync(join(s.bin, "rex"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    const repo = f.repo("app");
    const branch = "feature/review-fixture";
    repo.git("switch", "-c", branch);
    const head = repo.commit(branch, "fixture-change");
    const task = "review-fixture";
    f.open(parentSession, task);
    f.ledger(
      parentSession,
      "attach",
      task,
      "--repo",
      repo.name,
      "--branch",
      branch,
      "--base",
      repo.base,
      "--head",
      head,
    );
    f.freeze(parentSession, task);
    s.env.FORGE_SESSION_ID = parentSession;
    s.env.REVIEW_JSON = join(s.root, "review-result.json");
    const report = s.privateFile(
      `.workbench/runs/${task}/blocked.md`,
      "Fixture review found a blocked condition.\n",
    );
    let triggered = false;
    for (let i = 0; i < 3; i++) {
      const result = s.run([
        "/usr/bin/script",
        "-q",
        "/dev/null",
        "/bin/sh",
        "-c",
        'exec "$@" > "$REVIEW_JSON"',
        "fixture",
        process.execPath,
        candidateCli,
        "ledger",
        "review-record",
        task,
        "--repo",
        repo.name,
        "--branch",
        branch,
        "--base",
        repo.base,
        "--head",
        head,
        "--role",
        "quality",
        "--status",
        "blocked",
        "--risk",
        "L3",
        "--report",
        report,
        "--summary",
        "Fixture blocked condition",
        "--session-id",
        reviewSession(`fixture-review-${i}`),
      ]);
      expect(result.code, result.out + result.err).toBe(0);
      const json = JSON.parse(readFileSync(s.env.REVIEW_JSON, "utf8"));
      if (json.circuit_breaker?.triggered) {
        triggered = true;
        expect(result.out + result.err).toContain("\x1b]7501;state=blocked:kind=permission:app=forge:msg=");
      }
    }
    expect(triggered).toBe(true);
  } finally {
    s.cleanup();
  }
}, 30_000);
