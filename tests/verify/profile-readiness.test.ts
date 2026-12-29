import { expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { parse, stringify } from "yaml";
import { withPhaseFixture } from "../helpers/phase-checkpoint";
import { selectionTask } from "./change-selection-fixture";
import { incrementalFixture } from "./incremental-fixture";

const plans = {
  profiles: {
    alpha: { stages: ["probe"] },
    beta: { stages: ["probe"] },
    optional: { stages: ["probe"] },
  },
  required_profiles: ["alpha", "beta"],
};
const stages = [{ id: "probe" }];

for (const order of [
  ["default", "optional", "alpha", "beta"],
  ["alpha", "beta", "default"],
]) {
  test(`T08 independent full verification gates in order ${order.join(",")}`, () => {
    const f = incrementalFixture();
    try {
      const r = f.initial(stages, plans);
      f.review(r);
      const outstanding = new Set(["default", "alpha", "beta"]);
      for (const profile of order) {
        const args = profile === "default" ? [] : ["--profile", profile];
        const { receipt } = f.run(r, ["probe"], ...args);
        expect(receipt.meta.verification_profile).toBe(profile === "default" ? undefined : profile);
        outstanding.delete(profile);
        if (outstanding.size === 0) break;
        const readiness = f.readiness(r.name);
        expect(readiness.ready).toBe(false);
        for (const missing of outstanding) {
          expect(readiness.missing.join("\n")).toMatch(
            new RegExp(missing === "default" ? "default|verification" : missing, "i"),
          );
        }
        expect(f.call("ledger", "close", selectionTask).code).not.toBe(0);
        expect(f.ledger("status", "--task", selectionTask, "--json").task.status).toBe("OPEN");
      }
      // Change only an optional plan's policy to ensure it actually executes and fails.
      f.edit(({ extensions }) => {
        extensions.verification.profiles = {
          ...plans.profiles,
          optional: { stages: ["probe"], timeout_ms: 12345 },
        };
      });
      writeFileSync(f.control, JSON.stringify({ probe: { exit: 19 } }));
      const failure = f.verify(r, "--mode", "all", "--profile", "optional");
      expect(failure.code).not.toBe(0);
      expect(f.evidence().at(-1)).toMatchObject({
        status: "fail",
        meta: { verification_profile: "optional" },
      });
      expect(f.readiness(r.name)).toMatchObject({ ready: true, missing: [] });
      expect(f.ledger("close", selectionTask).task.status).toBe("CLOSED");
    } finally {
      f.s.cleanup();
    }
  }, 60_000);
}

test("T09 repository required profiles override global list, and targeted and expired plans cannot close", () => {
  const f = incrementalFixture();
  try {
    const r = f.initial(stages, { ...plans, repos: { app: { required_profiles: [] } } });
    f.review(r);
    f.run(r, ["probe"]);
    expect(f.readiness(r.name)).toMatchObject({ ready: true });
    f.edit(({ extensions }) => {
      extensions.verification.repos = { app: { required_profiles: ["beta"] } };
    });
    expect(f.readiness(r.name).missing.join("\n")).toContain("beta");
    expect(f.readiness(r.name).missing.join("\n")).not.toContain("alpha");
    expect(f.verify(r, "--mode", "all", "--profile", "beta", "--stage", "probe").code).not.toBe(0);
    expect(f.readiness(r.name).missing.join("\n")).toContain("beta");
    expect(f.call("ledger", "close", selectionTask).code).not.toBe(0);
    f.checkPass(f.verify(r, "--kind", "test", "--", "bun", "-e", "console.log(1)"));
    expect(f.readiness(r.name).missing.join("\n")).toContain("beta");
    f.checkPass(f.verify(r, "--mode", "all", "--profile", "beta"));
    expect(f.readiness(r.name)).toMatchObject({ ready: true });
    f.edit(({ extensions }) => {
      extensions.verification.profiles = {
        ...plans.profiles,
        beta: { stages: ["probe"], timeout_ms: 12345 },
      };
    });
    expect(f.readiness(r.name).missing.join("\n")).toContain("beta");
    expect(f.readiness(r.name).missing.join("\n")).not.toContain("alpha");
    expect(f.call("ledger", "close", selectionTask).code).not.toBe(0);
    f.run(r, ["probe"], "--profile", "beta");
    expect(f.readiness(r.name)).toMatchObject({ ready: true });
    expect(f.ledger("close", selectionTask).task.status).toBe("CLOSED");
  } finally {
    f.s.cleanup();
  }
}, 60_000);

test(
  "T09 a passing named phase receipt does not satisfy final full verification",
  () =>
    withPhaseFixture((f) => {
      const path = ".workbench/workbench.yaml";
      const config = parse(f.s.read(path));
      config.extensions.verification.profiles = { acceptance: { stages: ["build", "test", "docs"] } };
      config.extensions.verification.required_profiles = ["acceptance"];
      f.s.privateFile(path, stringify(config));
      const t = f.open();
      t.start("p1");
      f.primary.commit("candidate.txt");
      t.review();
      const result = t.verify(
        f.primary,
        "--profile",
        "acceptance",
        "--stage",
        "build",
        "--stage",
        "test",
        "--stage",
        "docs",
      );
      expect(result.code, result.err + result.out).toBe(0);
      expect(f.trace()).toEqual(["build", "test", "docs"]);
      expect(t.receipts().at(-1)?.receipt.meta).toMatchObject({
        verification_scope: "phase",
        verification_profile: "acceptance",
      });
      const readiness = f.call("ledger", "readiness", t.id, "--json");
      expect(JSON.parse(readiness.out).ready).toBe(false);
      expect(f.call("ledger", "close", t.id).code).not.toBe(0);
    }),
  90_000,
);
