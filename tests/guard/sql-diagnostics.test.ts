import { afterEach, beforeEach, expect, test } from "bun:test";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { evaluatePreToolUse } from "../../src/guard/guard";
import { Ledger } from "../../src/ledger/ledger";
import { handleLedgerHook } from "../../src/hooks/ledger-hook";

const shortHost = "db.prod.invalid";
const longHost = "reports-db.prod.invalid";
const approvals = [
  ["short", shortHost],
  ["long", longHost],
] as const;
let root: string;
let sql: string;

function registerHosts(first: string, second: string) {
  writeFileSync(
    join(root, ".workbench/workbench.yaml"),
    `repos: ["."]\nledger: {enabled: true}\nguard:\n  prod_db_hosts: [${first}, ${second}]\n`,
  );
}

function decision(command: string, sessionId: string) {
  return evaluatePreToolUse(root, {
    hook_event_name: "PreToolUse",
    session_id: sessionId,
    cwd: root,
    tool_name: "Bash",
    tool_input: { command },
  });
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "forge-sql-diagnostics-"));
  sql = join(root, "migration.sql");
  mkdirSync(join(root, ".workbench"));
  registerHosts(shortHost, longHost);
  writeFileSync(sql, "ALTER TABLE fixture ADD COLUMN verified int;\n");
  const ledger = new Ledger(root);
  try {
    for (const [session, host] of approvals) {
      ledger.createRunbook({
        runbook_id: `rb-${session}`,
        title: "Fixture migration",
        actions: { sql_files: [{ host, path: sql, sha256: "" }] },
      });
    }
  } finally {
    ledger.closeDb();
  }
  for (const [session] of approvals) {
    handleLedgerHook(root, {
      hook_event_name: "UserPromptSubmit",
      session_id: session,
      prompt: `批准 rb-${session}`,
    });
  }
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

test("SQL mismatch diagnostics follow the connection host when protected names overlap", () => {
  for (const [session, host] of approvals) {
    expect(decision(`psql 'postgresql://${host}/app?connect_timeout=5' -f '${sql}'`, session)).toBeNull();
  }
  const cases = [
    [`psql -h ${longHost} -f '${sql}' --echo-all`, longHost, "long", "short"],
    [`psql 'postgresql://${longHost}:5432/app?connect_timeout=0' -f '${sql}'`, longHost, "long", "short"],
    [
      `usql 'mysql://${shortHost}:3306/app?application_name=${longHost}&connect_timeout=0' < '${sql}'`,
      shortHost,
      "short",
      "long",
    ],
    [
      `psql 'postgres://${longHost}:fixture-userinfo@${shortHost}/${longHost}?connect_timeout=0' -f '${sql}'`,
      shortHost,
      "short",
      "long",
    ],
  ] as const;
  for (const [first, second] of [
    [shortHost, longHost],
    [longHost, shortHost],
  ]) {
    registerHosts(first, second);
    for (const [command, host, matchingSession, otherSession] of cases) {
      const mismatch = decision(command, matchingSession);
      expect(mismatch, command).toMatch(/已批准.*Runbook.*不匹配/);
      expect(mismatch, command).toContain(`prod 数据库 (${host})`);
      const unapproved = decision(command, otherSession);
      expect(unapproved, command).toContain(`prod 数据库 (${host})`);
      expect(unapproved, command).toContain("请先批准对应 Runbook");
      expect(unapproved, command).not.toMatch(/已批准.*Runbook.*不匹配/);
    }
  }

  const otherAuthority = `psql 'postgresql://${longHost}@dev-db.invalid/${shortHost}' -f '${sql}'`;
  for (const [session] of approvals) {
    const conservativeDenial = decision(otherAuthority, session);
    expect(conservativeDenial).toContain("请先批准对应 Runbook");
    expect(conservativeDenial).not.toMatch(/已批准.*Runbook.*不匹配/);
  }
});

test("a raw tab inside connect_timeout is rejected on an otherwise approved SQL migration", () => {
  const command = (timeout: string) =>
    `psql 'postgresql://${shortHost}/app?connect_timeout=${timeout}' -f '${sql}'`;
  expect(decision(command("15"), "short")).toBeNull();
  expect(decision(command("1\t5"), "short")).toMatch(/已批准.*Runbook.*不匹配/);
});

test("an installed dbcred substitution preserves the fixed URI host for SQL diagnostics", () => {
  mkdirSync(join(root, ".workbench/bin"));
  writeFileSync(join(root, ".workbench/bin/forge"), "#!/bin/sh\nexit 91\n", { mode: 0o700 });
  const otherPath = join(root, "other.sql");
  copyFileSync(sql, otherPath);
  const command = (timeout: string, path = sql) =>
    `usql "postgres://$(.workbench/bin/forge dbcred fixture)@${longHost}:5432/app?connect_timeout=${timeout}" -f "${path}"`;
  expect(decision(command("5"), "long")).toBeNull();
  for (const drift of [command("0"), command("5", otherPath)]) {
    const mismatch = decision(drift, "long");
    expect(mismatch).toContain(`prod 数据库 (${longHost})`);
    expect(mismatch).toMatch(/已批准.*Runbook.*不匹配/);
    expect(decision(drift, "short")).toContain("请先批准对应 Runbook");
  }
});

test("usql accepts the credential URI only in its positional connection argument", () => {
  mkdirSync(join(root, ".workbench/bin"));
  writeFileSync(join(root, ".workbench/bin/forge"), "#!/bin/sh\nexit 91\n", { mode: 0o700 });
  const uri = '"postgres://$(.workbench/bin/forge dbcred fixture)@dev-db.example.invalid/app"';
  expect(decision(`usql ${uri} -c "SELECT 1"`, "short")).toBeNull();
  for (const selector of [`-d ${uri}`, `--dbname ${uri}`, `--dbname=${uri}`]) {
    const command = `usql ${selector} -c "SELECT 1"`;
    expect(decision(command, "short"), command).toMatch(/物理保险丝/);
  }
});
