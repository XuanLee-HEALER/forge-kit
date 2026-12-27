import { expect, test } from "bun:test";
import { readFileSync, realpathSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { auditFixture, message } from "../helpers/audit-cli";
import { kit, sandbox } from "../helpers/sandbox";

test("the portable CLI embeds the audit redirect parser without build paths or external WASM", () => {
  const build = sandbox();
  try {
    const dist = join(build.root, "dist");
    build.ok([process.execPath, "scripts/build.ts", dist, "--cli-only"], kit);
    expect(readdirSync(dist)).toEqual(["cli.js"]);
    const entry = join(dist, "cli.js");
    const bundle = readFileSync(entry, "utf8");
    for (const root of [kit, realpathSync(kit), build.root]) {
      expect(bundle.includes(root), "CLI contains an absolute build path").toBe(false);
    }
    expect(bundle.includes("main.wasm"), "CLI contains an external WASM lookup").toBe(false);

    const installed = sandbox(entry);
    try {
      installed.fresh();
      const audit = auditFixture(installed);
      const id = "runtime-query-bundle";
      audit.open(id, ["--session-id", id]);
      const before = "Fixture diagnosis.";
      const after = "Owner will verify recovery.";
      const content = [
        before,
        "",
        "forge rt query --expr 'fixture-private-query' <<'QUERY'",
        "fixture-private-first",
        "",
        "fixture-private-last",
        "QUERY",
        "",
        after,
      ].join("\n");
      audit.put(id, [message(1, "assistant", content)]);
      audit.json("archive", id);
      expect(audit.read(id, "trace.jsonl")).not.toContain("fixture-private-");
      expect(audit.trace(id).map((event) => event.text)).toContain(
        [before, "", "[runtime query arguments omitted]", "", after].join("\n"),
      );
    } finally {
      installed.cleanup();
    }
  } finally {
    build.cleanup();
  }
}, 30_000);
