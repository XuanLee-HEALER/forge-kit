import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { evaluatePreToolUse } from "../../src/guard/guard";

const protectedHost = "prod-db.example.invalid";
const ordinaryHost = "dev-db.example.invalid";
const relativeForge = ".workbench/bin/forge";
const file = "migrations/001.sql";
let root: string;

function credentialUri(host = ordinaryHost, forge = relativeForge, flag = "") {
  return `"postgres://$(${forge} dbcred dev${flag})@${host}:5432/app?sslmode=disable"`;
}

function decision(command: string) {
  // The shell text is analyzed as hook input. The SQL client and credential helper are not executed.
  return evaluatePreToolUse(root, {
    hook_event_name: "PreToolUse",
    cwd: root,
    tool_name: "Bash",
    tool_input: { command },
  });
}

beforeAll(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "forge-non-production-uri-")));
  mkdirSync(join(root, ".workbench/bin"), { recursive: true });
  mkdirSync(join(root, "migrations"));
  writeFileSync(
    join(root, ".workbench/workbench.yaml"),
    `repos: ["."]\nguard:\n  prod_db_hosts: [${protectedHost}]\n`,
  );
  writeFileSync(join(root, relativeForge), "#!/bin/sh\nexit 91\n", { mode: 0o700 });
  writeFileSync(join(root, file), "UPDATE fixture SET verified = true;\n");
});

afterAll(() => rmSync(root, { recursive: true, force: true }));

test("official credential URI permits SQL with a fixed non-production destination", () => {
  const uri = credentialUri();
  const absolute = credentialUri(ordinaryHost, join(root, relativeForge));
  for (const command of [
    `usql ${uri} -f ${file}`,
    `usql ${uri} -c "SELECT 1"`,
    `psql ${uri} -f "${file}"`,
    `psql -d ${uri} -c "SELECT 1"`,
    `usql ${absolute} -f ${file}`,
    `usql ${credentialUri(ordinaryHost, relativeForge, " --ro")} -c "SELECT 1"`,
    `usql ${uri} < ${file}`,
    `usql ${uri.replace("postgres:", "mysql:")} -c "SELECT 1"`,
  ]) {
    expect(decision(command), command).toBeNull();
  }
});

test("official credential URI remains subject to the production fuse", () => {
  for (const host of [protectedHost, protectedHost.replace(/^p/, "%70")]) {
    const uri = credentialUri(host);
    expect(decision(`usql ${uri} -f ${file}`)).toContain("请先批准对应 Runbook");
    expect(decision(`psql ${uri} -c "UPDATE fixture SET verified = true"`)).toContain("包含写操作关键字");
  }
});

test("Guard denies expansions outside the official credential slot", () => {
  const uri = credentialUri();
  for (const command of [
    `usql "postgres://$(cat /tmp/credentials)@${ordinaryHost}/app" -f ${file}`,
    `psql "postgres://$(echo fixture:credential@${protectedHost})@${ordinaryHost}/app" -f ${file}`,
    `usql ${credentialUri(ordinaryHost, relativeForge, " --unknown")} -f ${file}`,
    `usql ${uri} -f "$SQL_FILE"`,
    `psql ${uri} -c "SELECT $VALUE"`,
    `psql ${uri} -c ${uri}`,
    `psql ${uri} -v "NAME=$VALUE" -f ${file}`,
    `usql ${uri} < "$SQL_FILE"`,
    `usql ${uri} -f ${file} > "$OUTPUT_FILE"`,
  ]) {
    expect(decision(command), command).toMatch(/物理保险丝|fail-closed/);
  }
});

test("Guard denies target and profile overrides with credential URIs", () => {
  const uri = credentialUri();
  for (const command of [
    ...["host", "hostaddr", "service"].map(
      (key) => `usql ${uri.replace(/"$/, `&${key}=target.example.invalid"`)} -f ${file}`,
    ),
    `usql ${uri.replace(/"$/, `&host=${protectedHost}"`)} -f ${file}`,
    `PGHOSTADDR=${protectedHost} psql ${uri} -f ${file}`,
    `PGHOSTADDR=target.example.invalid psql ${uri} -f ${file}`,
    `PGSERVICE=fixture psql ${uri} -f ${file}`,
    `PGSERVICEFILE=fixture.conf psql ${uri} -f ${file}`,
    `PSQLRC=fixture.conf psql ${uri} -f ${file}`,
    `USQLRC=fixture.conf usql ${uri} -f ${file}`,
    `PGHOST="$DB_HOST" psql ${uri} -f ${file}`,
    `psql -h other-db.example.invalid ${uri} -f ${file}`,
    `mysql ${uri.replace("postgres:", "mysql:")} -e "SELECT 1"`,
    `mysql --host=${ordinaryHost} ${uri.replace("postgres:", "mysql:")} -e "SELECT 1"`,
  ]) {
    expect(decision(command), command).toMatch(/物理保险丝/);
  }
});
