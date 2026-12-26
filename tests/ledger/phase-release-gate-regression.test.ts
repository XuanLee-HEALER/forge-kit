import { expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parse, stringify } from "yaml";
import {
  cmd,
  feature,
  ledger,
  merge,
  rejects,
  root,
  useReleaseFixture,
  verifyFeature,
} from "../helpers/release";

useReleaseFixture();

test("B2 phase release cannot close a handed-off task after the required verification policy changes", () => {
  const f = feature("api", 1);
  cmd("phase", "start", f.task, "--id", "p1", "--title", "Release phase", "--json");
  verifyFeature(f);
  cmd("pr-sync", f.task, "--repo", f.repo, "--branch", f.branch, "--pr", String(f.n));
  cmd("handoff", f.task);
  const id = cmd("release", "create", "--tasks", f.task, "--title", "Phase release").release_id;
  expect(cmd("release", "verify", id).status).toBe("VERIFIED");
  merge(f);

  const path = join(root, ".workbench/workbench.yaml");
  const original = readFileSync(path, "utf8");
  const config = parse(original);
  config.extensions.actions.additional = { purpose: "verify", argv: [process.execPath, "--version"] };
  config.extensions.stages.additional = { action: "additional" };
  config.extensions.verification.stages.push("additional");
  writeFileSync(path, stringify(config));
  const prior = ledger.getTaskEvents(f.task);
  expect(rejects("release", "complete", id)).toMatch(/final full verification/i);
  expect(ledger.getTask(f.task)?.status).toBe("HANDED_OFF");
  expect(ledger.getTaskEvents(f.task)).toEqual(prior);
  expect(cmd("release", "status", id).status).not.toBe("COMPLETED");

  // Restoring the original policy makes the pinned full receipt admissible again.
  writeFileSync(path, original);
  expect(cmd("release", "verify", id).status).toBe("VERIFIED");
  expect(cmd("release", "complete", id).status).toBe("COMPLETED");
  expect(ledger.getTask(f.task)?.status).toBe("CLOSED");
}, 60_000);
