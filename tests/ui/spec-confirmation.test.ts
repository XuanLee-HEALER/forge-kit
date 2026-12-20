import { expect, test } from "bun:test";
import { join } from "node:path";
import { confirmSpecFromPrompt } from "../../src/ledger/spec/spec";
import type { TaskDetail } from "../../ui/src/contracts";
import { httpFixture, taskPath, writeFixtureFile } from "./http-fixture";
import { installProjectionSkills } from "./projection-fixture";

test("live and archived specifications retain the human receipt separately from the freeze", async () => {
  const f = httpFixture();
  try {
    const workspace = f.workspace("spec");
    installProjectionSkills(workspace.path);
    const ledger = workspace.ledger!;
    const id = "confirmed-task";
    ledger.openTask({ task_id: id, title: id, endpoint: "local", depth: "full" });
    const dir = join(workspace.path, ".workbench/specs", id);
    writeFixtureFile(join(dir, "ssot.md"), "# Requirements\n\n## Assumptions & Missing Inputs\n- NONE\n");
    const receipt = confirmSpecFromPrompt(ledger, id, "operator");
    const expected = {
      ssot_confirmed: true,
      ssot_confirmed_seq: receipt.seq,
      ssot_confirmed_sha256: JSON.parse(receipt.payload_json).doc_sha256,
    };
    f.registry();
    const server = f.start();
    const detail = () => f.json<TaskDetail>(server, taskPath("spec", id));
    const live = await detail();
    expect(live.spec).toMatchObject({ ...expected, state: "NONE", freeze_seq: null });
    expect(live.milestones).toContainEqual(
      expect.objectContaining({ event_type: "SPEC_CONFIRMED", seq: receipt.seq }),
    );
    for (const file of ["tech-spec.md", "test-spec.md"])
      writeFixtureFile(join(dir, file), "Derived document");
    const freeze = ledger.freezeSpec({ task_id: id });
    ledger.closeTask({ task_id: id, archive: false, forceIncomplete: true, forceReason: "fixture archive" });
    expect((await detail()).spec).toMatchObject({
      ...expected,
      state: "FROZEN",
      freeze_seq: freeze.event.seq,
    });
  } finally {
    await f.close();
  }
}, 30000);
