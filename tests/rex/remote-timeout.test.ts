import { expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { stringify } from "yaml";
import { snapshot } from "../helpers/ledger-snapshot";
import { mainSession } from "./approval-fixture";
import { rexFixture } from "./fixture";
import { deliveryFixture, item, pending, terminalFixture } from "./remote-fixture";

test("T01-1 slow remote PR is unverified and an independent local fast-track stays actionable", () => {
  const f = rexFixture();
  try {
    const { json, task, config, delay, ghLog } = deliveryFixture(f, "pr");
    const rb = json(
      "ledger",
      "runbook",
      "create",
      "--task",
      task,
      "--title",
      "Slow PR",
      "--pr",
      "service:1",
    ).runbook_id;
    const local = join(f.work, "local");
    mkdirSync(local);
    const git = (...args: string[]) => f.git(local, ...args).trim();
    git("init", "-b", "feature");
    git("config", "user.name", "Fixture");
    git("config", "user.email", "fixture@example.invalid");
    f.privateFile("local/value.js", "export const value = 1;\n");
    git("add", "value.js");
    git("commit", "-m", "Base");
    const base = git("rev-parse", "HEAD");
    f.privateFile("local/value.js", "export const value = 2;\n");
    git("commit", "-am", "Change");
    const head = git("rev-parse", "HEAD");
    config.repos.push("local");
    f.privateFile(".workbench/workbench.yaml", stringify(config));
    const independent = "independent-local";
    json(
      "ledger",
      "open",
      "--id",
      independent,
      "--title",
      "Independent",
      "--repo",
      "local",
      "--branch",
      "feature",
      "--base",
      base,
      "--head",
      head,
      "--endpoint",
      "pr",
      "--depth",
      "targeted",
    );
    f.privateFile(
      `.workbench/specs/${independent}/scope.md`,
      "Independent scope.\n\n## Assumptions & Missing Inputs\n- NONE\n",
    );
    json("ledger", "freeze", independent);
    const ft = json(
      "ledger",
      "fast-track",
      "prepare",
      independent,
      "--to",
      "pr",
      "--paths",
      "value.js",
    ).envelope_id;
    const remoteItem = item(f, rb);
    const localItem = item(f, ft);
    const prepare = terminalFixture(f);
    const before = snapshot(f.work);
    writeFileSync(delay, "slow");
    const result = pending(f);
    expect(result.pending.map((row: { id: string }) => row.id)).toContain(ft);
    expect(result.pending.map((row: { id: string }) => row.id)).not.toContain(rb);
    expect(result.unverified).toContainEqual(expect.objectContaining({ kind: "runbook", id: rb }));
    const text = f.call("rex", "pending", "--session", mainSession);
    expect(text.out + text.err).toMatch(/Incomplete verification/i);
    expect(text.code).toBe(0);
    const denied = prepare("runbook", rb, remoteItem.fingerprint);
    if (denied.code === 0) expect(JSON.parse(denied.out).status).not.toBe("prepared");
    writeFileSync(ghLog, "");
    const prepared = prepare("fast_track", ft, localItem.fingerprint);
    expect(prepared.code, prepared.err + prepared.out).toBe(0);
    expect(JSON.parse(prepared.out).status).toBe("prepared");
    expect(readFileSync(ghLog, "utf8")).toBe("");
    expect(snapshot(f.work)).toEqual(before);
  } finally {
    f.cleanup();
  }
}, 90_000);
