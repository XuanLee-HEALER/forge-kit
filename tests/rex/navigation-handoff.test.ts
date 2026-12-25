import { expect, test } from "bun:test";
import { chmodSync } from "node:fs";
import { join } from "node:path";
import { approvalFixture, prompt } from "./approval-fixture";
import { rexFixture } from "./fixture";
import { snapshot } from "../helpers/ledger-snapshot";

test("T04-2 legitimately handed-off top-level tasks remain selectable as parents", () => {
  const base = rexFixture();
  try {
    const f = approvalFixture(base);
    prompt(f, `批准 ${f.rw}`);
    prompt(f, `批准 ${f.bw}`);
    f.git("remote", "add", "origin", "https://github.com/fixture/service.git");
    const gh = f.privateFile(
      "../bin/gh",
      `#!/usr/bin/env bun
      const [group, command] = process.argv.slice(2);
      if (group!=="pr") process.exit(1);
      if (command==="view") console.log(JSON.stringify({url:"https://github.com/fixture/service/pull/1",state:"OPEN",baseRefName:"main",headRefName:"feature",headRefOid:${JSON.stringify(f.head)},isCrossRepository:false,headRepository:{name:"service"},headRepositoryOwner:{login:"fixture"}}));
      else if (command==="checks") console.log(JSON.stringify([{name:"fixture-check",bucket:"pass"}]));
      else process.exit(1);
    `,
    );
    chmodSync(gh, 0o755);
    f.ok("verify", "--task", f.task, "--cwd", join(f.work, "service"));
    f.ok("ledger", "pr-sync", f.task, "--repo", "service", "--branch", "feature", "--pr", "1");
    f.ok("ledger", "handoff", f.task);
    const before = snapshot(f.work);
    const nav = JSON.parse(f.ok("rex", "navigation", "--json"));
    expect(nav.parents).toContainEqual(
      expect.objectContaining({ task_id: f.task, status: "HANDED_OFF", title: "Delivery" }),
    );
    expect(nav.parents).toContainEqual(expect.objectContaining({ task_id: f.existingSpec, status: "OPEN" }));
    expect(snapshot(f.work)).toEqual(before);
  } finally {
    base.cleanup();
  }
}, 90_000);
