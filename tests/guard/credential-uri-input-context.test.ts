import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkProdDb } from "../../src/guard/sql-http";

test("the credential URI exception requires static invocation settings and file sources", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "forge-credential-input-")));
  const protectedHost = "prod-db.example.invalid";
  const uri = '"postgres://$(.workbench/bin/forge dbcred dev)@dev-db.example.invalid/app"';
  try {
    mkdirSync(join(root, ".workbench/bin"), { recursive: true });
    writeFileSync(join(root, ".workbench/bin/forge"), "#!/bin/sh\nexit 91\n", { mode: 0o700 });
    for (const command of [
      `PGHOSTADDR=${protectedHost} usql ${uri} -f migration.sql`,
      `PGSERVICEFILE=fixture.conf usql ${uri} -f migration.sql`,
      `FIXTURE="$VALUE" usql ${uri} -f migration.sql`,
      `env FIXTURE="$VALUE" usql ${uri} -f migration.sql`,
      `cat "$SQL_FILE" | usql ${uri}`,
    ]) {
      expect(checkProdDb(command, [protectedHost], root), command).toMatch(/物理保险丝/);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
