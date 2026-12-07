import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkProdDb } from "../../src/guard/sql-http";

const protectedHost = "prod-db.example.invalid";
const credentialUri = '"postgres://$(.workbench/bin/forge dbcred dev)@dev-db.example.invalid/app"';
const literalUri = "'postgres://dev-db.example.invalid/other'";
let root: string;

beforeAll(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "forge-credential-database-slot-")));
  mkdirSync(join(root, ".workbench/bin"), { recursive: true });
  writeFileSync(join(root, ".workbench/bin/forge"), "#!/bin/sh\nexit 91\n", { mode: 0o700 });
});

afterAll(() => rmSync(root, { recursive: true, force: true }));

test("psql permits a literal positional username after an official dbname URI", () => {
  const command = `psql -d ${credentialUri} fixture_user -c "SELECT 1"`;
  expect(checkProdDb(command, [protectedHost], root)).toBeNull();
});

test.each([
  `-d ${credentialUri} ${literalUri}`,
  `-d ${literalUri} ${credentialUri}`,
  `${credentialUri} -d ${literalUri}`,
  `-d ${credentialUri} --dbname=${literalUri}`,
  `--dbname ${literalUri} --dbname ${credentialUri}`,
  `-d ${credentialUri} -d ${credentialUri}`,
])("psql rejects ambiguous database selectors using %s", (selectors) => {
  const command = `psql ${selectors} -c "SELECT 1"`;
  expect(checkProdDb(command, [protectedHost], root)).toMatch(/物理保险丝/);
});
