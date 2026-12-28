import { expect, test } from "bun:test";
import { existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { writeVerificationReport } from "../../src/verify/verification-output";
import { prepareFixture, type PrepareFixture, verifyFail, verifyPass } from "./prepare-fixture";

function targetedReceipts(f: PrepareFixture) {
  const { events } = f.ledger("status", "--task", f.id, "--json") as {
    events: { event_type: string; payload_json: string; sha: string }[];
  };
  return events.flatMap(({ event_type, payload_json, sha }) => {
    if (event_type !== "EVIDENCE_CAPTURED") return [];
    const payload = JSON.parse(payload_json);
    return payload.kind === "test" ? [{ ...payload, sha }] : [];
  });
}

for (const [environment, unavailable] of [
  ["worktree", "stage"],
  ["isolated", "parser"],
] as const) {
  test(`targeted isolated test runs pinned preparation in order with a missing full verification ${unavailable}`, () => {
    const f = prepareFixture({ "tools/marker": "prepare tools" });
    try {
      const program = "targeted-prepare-launcher";
      writeFileSync(join(f.dir, "tools", program), '#!/bin/sh\nexec "$@"\n', { mode: 0o755 });
      f.commit(f.dir, "track prepare launcher", "tools/" + program);
      const { head, freeze } = f.open();
      const first = f.probe(
        "first",
        'mkdirSync(join(checkout, "node_modules")); writeFileSync(artifact, "first");',
      );
      first.argv.unshift(program);
      f.s.env.PATH = ["tools", f.s.env.PATH].join(delimiter);
      const second = f.probe(
        "second",
        'writeFileSync(artifact, "second");',
        'readFileSync(artifact, "utf8")',
      );
      const check = f.probe("full", "", "null", "verify");
      const missing = `absent-targeted-full-${unavailable}`;
      if (unavailable === "stage") check.argv[0] = missing;
      expect(Bun.which(missing, { cwd: f.dir, PATH: f.s.env.PATH })).toBeNull();
      f.configure(
        { first, second, check, parser: { purpose: "parse", argv: [missing], cwd: "." } },
        { environment, prepare: ["first", "second"] },
        { check: { action: "check", ...(unavailable === "parser" && { failure_parser: "parser" }) } },
      );
      const ranIn = join(f.s.root, "targeted-cwd");
      const command = [
        process.execPath,
        "-e",
        'import { readFileSync, writeFileSync } from "node:fs"; ' +
          `writeFileSync(${JSON.stringify(ranIn)}, process.cwd()); ` +
          'if (readFileSync("node_modules/value.txt", "utf8") !== "second") process.exit(27);',
      ];
      const options = environment === "worktree" ? ["--isolated"] : [];
      const result = verifyPass(
        f.call("verify", "--task", f.id, "--kind", "test", ...options, "--", ...command),
      );
      expect(result).toMatchObject({
        ok: true,
        task_id: f.id,
        head,
        results: [{ kind: "test", command, exit_code: 0 }],
      });
      expect(result.results).toHaveLength(1);
      const reportPath = join(f.s.root, "prepare-report.json");
      writeVerificationReport(reportPath, result, { cwd: f.s.work, repo: "service" });
      const report = readFileSync(reportPath, "utf8");
      for (const path of [f.s.root, realpathSync(f.s.root)]) expect(report).not.toContain(path);
      expect(JSON.parse(report).results[0]).toMatchObject({
        kind: "test",
        command: ["[redacted path]", "-e", command[2].replace(ranIn, "[redacted path]")],
        exit_code: 0,
      });
      const checkout = readFileSync(ranIn, "utf8");
      expect(checkout).not.toBe(f.dir);
      expect(f.steps()).toEqual([
        expect.objectContaining({ id: "first", value: null, cwd: checkout, head, environment: "isolated" }),
        expect.objectContaining({
          id: "second",
          value: "first",
          cwd: checkout,
          head,
          environment: "isolated",
        }),
      ]);
      expect(targetedReceipts(f)).toEqual([
        expect.objectContaining({
          sha: head,
          kind: "test",
          status: "pass",
          meta: expect.objectContaining({ mode: "targeted", freeze_seq: freeze, command, exit_code: 0 }),
        }),
      ]);
      expect(f.receipts()).toEqual([]);
      expect(existsSync(checkout)).toBe(false);
      expect(existsSync(join(f.dir, "node_modules"))).toBe(false);
      f.expectCleaned();
    } finally {
      f.s.cleanup();
    }
  }, 20_000);
}

test("targeted isolated test rejects a prepare command selected from the original task worktree", () => {
  const f = prepareFixture();
  try {
    const { head } = f.open();
    const program = "targeted-prepare-impostor";
    const marker = join(f.s.root, "impostor-started");
    const tools = join(f.dir, "node_modules");
    f.file(f.dir, "node_modules/.marker", "");
    const impostor = join(tools, program);
    writeFileSync(impostor, `#!/bin/sh\nprintf started > ${JSON.stringify(marker)}\n`, { mode: 0o755 });
    f.s.env.PATH = [tools, f.s.env.PATH].join(delimiter);
    expect(Bun.which(program, { cwd: f.dir, PATH: f.s.env.PATH })).toBe(impostor);
    const check = f.probe("full", "", "null", "verify");
    check.argv[0] = "absent-targeted-full-stage";
    f.configure(
      { prepare: { purpose: "prepare", argv: [program], cwd: "." }, check },
      { environment: "isolated", prepare: ["prepare"] },
    );
    const ranTarget = join(f.s.root, "targeted-started");
    const command = [
      process.execPath,
      "-e",
      `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(ranTarget)}, "started");`,
    ];
    verifyFail(
      f.call("verify", "--task", f.id, "--kind", "test", "--", ...command),
      /targeted-prepare-impostor/,
    );
    expect(existsSync(marker)).toBe(false);
    expect(existsSync(ranTarget)).toBe(false);
    expect(f.steps()).toEqual([]);
    expect(targetedReceipts(f)).toEqual([
      expect.objectContaining({
        sha: head,
        status: "fail",
        meta: expect.objectContaining({ mode: "targeted", startup_failure: true }),
      }),
    ]);
    expect(f.receipts()).toEqual([]);
    f.expectCleaned();
  } finally {
    f.s.cleanup();
  }
}, 20_000);
