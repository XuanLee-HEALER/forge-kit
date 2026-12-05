import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { bootstrap, sandbox } from "../helpers/sandbox";

test("leaf help identifies required inputs and incompatible filters", () => {
  const fixture = sandbox();
  try {
    for (const action of ["evaluate", "run"]) {
      const usage = fixture.ok([bootstrap, "ship", action, "--help"]).split("\n")[0];
      expect(usage).toContain("--envelope <id>");
      expect(usage).not.toContain("[--envelope");
    }
    expect(fixture.ok([bootstrap, "apply", "check", "--help"])).toContain("mutually exclusive");
    const freeze = fixture.ok([bootstrap, "ledger", "freeze", "--help"]);
    expect(freeze.split("\n").find((line) => line.startsWith("Usage:"))).toMatch(/<task[-_]id>/);
    const review = fixture.ok([bootstrap, "ledger", "review-record", "--help"]);
    for (const marker of [
      "--role",
      "business",
      "quality",
      "simplify",
      "comments",
      "--base",
      "--head",
      "--status",
      "pass",
      "blocked",
      "incomplete",
      "--summary",
      "--report",
    ])
      expect(review).toContain(marker);
  } finally {
    fixture.cleanup();
  }
});

test("apply treats a command name following scan flags as its directory", () => {
  const fixture = sandbox();
  try {
    fixture.fresh();
    const scan = fixture.run([bootstrap, "apply", "--json", "status"]);
    expect(scan.code).toBe(1);
    expect(scan.out).toBe("");
    expect(scan.err).toContain("status");
  } finally {
    fixture.cleanup();
  }
});

test("runtime and doctor preserve their structured diagnostics for historical option order", () => {
  const fixture = sandbox();
  try {
    const rt = fixture.run([bootstrap, "rt", "--json", "logs", "--env"]);
    expect(rt.code).toBe(1);
    expect(JSON.parse(rt.out)).toMatchObject({ primitive: null, ok: false, error: "parameter" });
    const doctor = fixture.run([bootstrap, "doctor", "missing-target", "--json", "--verbose"]);
    expect(doctor.code).toBe(1);
    expect(doctor.err).toBe("");
    expect(JSON.parse(doctor.out)).toMatchObject({
      ok: false,
      root: expect.stringContaining("missing-target"),
    });
  } finally {
    fixture.cleanup();
  }
});

test("mutating commands take their destination before options", () => {
  const fixture = sandbox();
  try {
    const instructions = fixture.privateFile("AGENTS.md", "local instructions");
    for (const cmd of ["init", "add-repo"]) {
      const result = fixture.run([bootstrap, cmd, "--force", fixture.work]);
      expect(result.code).toBe(1);
      expect(result.err).toContain("Unexpected argument");
      expect(readFileSync(instructions, "utf8")).toBe("local instructions");
    }
    fixture.ok([bootstrap, "init", fixture.work, "--force"]);
    expect(fixture.run([bootstrap, "sync", fixture.work, "--json"]).code).toBe(0);
  } finally {
    fixture.cleanup();
  }
});
