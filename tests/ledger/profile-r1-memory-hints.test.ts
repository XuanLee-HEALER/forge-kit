import { expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { parse, stringify } from "yaml";
import { renderMemory } from "../../src/ledger/memory/memory";
import { withPhaseFixture } from "../helpers/phase-checkpoint";
import { incrementalFixture } from "../verify/incremental-fixture";

test("R1 B-3 and Q3-5 final and named phase evidence retain independent scopes in memory", () => {
  withPhaseFixture((f) => {
    const path = ".workbench/workbench.yaml";
    const config = parse(f.s.read(path));
    config.extensions.verification.profiles = { acceptance: { stages: ["build"] } };
    config.extensions.verification.required_profiles = ["acceptance"];
    f.s.privateFile(path, stringify(config));
    const t = f.open();
    t.start("p1");
    f.primary.commit("candidate.txt");
    t.review();
    const initial = t.verify(f.primary, "--mode", "all");
    expect(initial.code, initial.out + initial.err).toBe(0);

    const missing = t.memory();
    expect(missing.repos[0].final_full_verification.status).toBe("required");
    expect(JSON.stringify(missing.repos[0].final_full_verification)).toContain("acceptance");
    const text = f.s.ok([f.s.forge, "ledger", "memory", t.id]);
    expect(text).toMatch(/Final full verification required/i);
    expect(text).toContain("acceptance");
    const compact = renderMemory(missing, 512);
    expect(compact).toMatch(/Final full verification required/i);
    expect(compact).toContain("acceptance");

    const full = t.verify(f.primary, "--mode", "all", "--profile", "acceptance");
    expect(full.code, full.out + full.err).toBe(0);
    expect(t.memory().repos[0].final_full_verification.status).toBe("pass");
    const targeted = t.verify(f.primary, "--profile", "acceptance", "--stage", "build");
    expect(targeted.code, targeted.out + targeted.err).toBe(0);
    const scoped = t.memory().repos[0];
    expect(scoped.verification_profiles).toHaveLength(2);
    expect(scoped.verification_profiles).toContainEqual(
      expect.objectContaining({ verification_profile: "acceptance", depth: "full", freshness: "fresh" }),
    );
    expect(scoped.verification_profiles).toContainEqual(
      expect.objectContaining({
        verification_profile: "acceptance",
        verification_scope: "phase",
        phase_id: "p1",
        depth: "targeted",
        freshness: "fresh",
      }),
    );
    expect(scoped.final_full_verification.status).toBe("pass");
    const view = f.s.ok([f.s.forge, "ledger", "memory", t.id]);
    expect(view).toMatch(/acceptance.*(?:phase|targeted)/i);
    expect(view).toMatch(/acceptance.*full/i);
    t.phaseJson("pivot", "--reason", "New phase", "--to", "p2", "--title", "Second phase");
    expect(t.memory().repos[0].verification_profiles).toContainEqual(
      expect.objectContaining({
        verification_profile: "acceptance",
        verification_scope: "phase",
        freshness: "stale",
      }),
    );
    // Change only the named plan's timeout so this attempt cannot reuse the earlier pass.
    config.extensions.verification.profiles.acceptance.timeout_ms = 12345;
    f.s.privateFile(path, stringify(config));
    writeFileSync(join(f.s.root, "codes.json"), JSON.stringify([19, 0, 0]));
    const failed = t.verify(f.primary, "--mode", "all", "--profile", "acceptance");
    expect(failed.code).not.toBe(0);
    expect(t.memory().repos[0].final_full_verification).toMatchObject({
      status: "required",
      missing_profile: "acceptance",
    });
    writeFileSync(join(f.s.root, "codes.json"), JSON.stringify([0, 0, 0]));
    const recovered = t.verify(f.primary, "--mode", "all", "--profile", "acceptance");
    expect(recovered.code, recovered.out + recovered.err).toBe(0);
    expect(t.memory().repos[0].final_full_verification.status).toBe("pass");
  });
}, 90_000);

test("R1 Q3-6 readiness advises the missing mandatory profile using its own environment and preparation", () => {
  const f = incrementalFixture();
  try {
    const r = f.initial([{ id: "check" }], {
      environment: "worktree",
      profiles: { acceptance: { stages: ["check"], environment: "isolated", prepare: [] } },
      required_profiles: ["acceptance"],
    });
    f.review(r);
    f.run(r, ["check"]);
    const pending = f.readiness(r.name);
    expect(pending.ready).toBe(false);
    expect(pending.missing.join("\n")).toContain("acceptance");
    expect(pending.verification_hints).toEqual([
      expect.objectContaining({
        verification_profile: "acceptance",
        configured_environment: "isolated",
        prepare_configured: false,
        prepare_actions: [],
        recommendation: "configure_prepare_or_confirm_worktree",
      }),
    ]);
    f.run(r, ["check"], "--profile", "acceptance");
    expect(f.readiness(r.name)).toMatchObject({ ready: true, verification_hints: [] });
  } finally {
    f.s.cleanup();
  }
}, 30_000);
