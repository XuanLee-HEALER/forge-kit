import { expect, test } from "bun:test";
import { existsSync, readFileSync, readdirSync, renameSync, rmSync } from "node:fs";
import { tokenFields } from "../../src/ledger/cost-facts/usage";
import { auditFixture, timestamp } from "../helpers/audit-cli";
import { withLegacyLedger } from "../helpers/legacy-ledger";
import { snapshot } from "../helpers/ledger-snapshot";
import { child, childSession, parent, parentSession, withAbsorbFixture } from "../ledger/absorb-fixture";
import { withParentFixture } from "../ledger/parent-fixture";
import {
  childRework,
  costArchive,
  databaseVersion,
  exclusiveChild,
  exclusiveParent,
  expectUnchangedSelfCost,
  ledgerPath,
  measured,
  modelConfig,
  parentRework,
  pricing,
  setCreation,
  shared,
} from "./cost-rollup-fixture";

const timeout = 60_000;
const combinedUsage = measured(115, 35, 25);
const taskWarnings = /audit summary|rollout|coverage/i;

test(
  "C01 task costs stay independent while shared increments and rework enter the total once",
  async () => {
    await withAbsorbFixture((f) => {
      f.task(parentSession, parent);
      const app = f.repo("app");
      const baseline = app.startParent();
      f.attach("parent", app, app.base, baseline);
      f.freeze(parentSession, parent);
      f.task(childSession, child, "--parent", parent);
      const repos = [app, f.repo("docs")];
      for (const repo of repos) {
        const base = repo === app ? baseline : repo.base;
        repo.startChild(base);
        const head = repo.childCommit("adjustment.txt", "Reviewed fixture improvement");
        f.attach("child", repo, base, head);
      }
      f.freeze(childSession, child);
      for (const repo of repos) {
        f.review("child", repo, repo === app ? baseline : repo.base, repo.childHead());
        f.verify("child", repo);
      }
      f.closeChild();

      const audit = auditFixture(f.s);
      f.s.privateFile(modelConfig, f.s.read(modelConfig) + pricing);
      const parentArchive = costArchive(audit, parent, [exclusiveParent, shared], { end: 25 });
      const childArchive = costArchive(audit, child, [shared, exclusiveChild], {
        start: 15,
        rework: childRework,
      });
      const cost = () => f.ledger(parentSession, "cost", "--task", parent, "--json");
      const report = cost();
      expect(report).toEqual(f.ledger(parentSession, "cost", parent, "--json"));
      expectUnchangedSelfCost(report, parentArchive);
      expectUnchangedSelfCost(f.ledger(childSession, "cost", child, "--json"), childArchive);
      expect(report.estimated_cost).toBeCloseTo(0.000215, 12);
      expect(report.rollup.parent).toMatchObject({
        task_id: parent,
        title: parent,
        status: "OPEN",
        audit_status: "complete",
        billing_usage_incomplete: false,
        usage: measured(85, 15, 15),
        rework: parentRework,
      });
      expect(report.rollup.parent.estimated_cost_usd).toBeCloseTo(0.000215, 12);
      expect(report.rollup.children).toMatchObject([
        {
          task_id: child,
          title: child,
          status: "CLOSED",
          audit_status: "complete",
          billing_usage_incomplete: false,
          usage: measured(45, 25, 15),
          rework: childRework,
          warnings: [],
          absorption_status: {
            absorbed: [],
            discarded: [],
            pending: ["app", "docs"],
            pending_close: false,
          },
        },
      ]);
      expect(report.rollup.children[0].estimated_cost_usd).toBeCloseTo(0.000125, 12);

      const { total } = report.rollup;
      expect(total).toMatchObject({
        usage: combinedUsage,
        child_count: 1,
        covered_child_count: 1,
        billing_usage_incomplete: false,
        by_role: { main: measured(85, 15, 15), executor: measured(30, 20, 10) },
        by_stage: { impl: measured(85, 15, 15), verify: measured(30, 20, 10) },
        by_model: { "model-a": measured(85, 15, 15), "model-b": measured(30, 20, 10) },
        rework: Object.fromEntries(Object.keys(parentRework).map((field) => [field, 10])),
      });
      for (const buckets of [total.by_role, total.by_stage, total.by_model]) {
        for (const field of tokenFields) {
          const sum = Object.values(buckets as Record<string, Record<string, number | null>>).reduce(
            (value, bucket) => value + (bucket[field] ?? 0),
            0,
          );
          expect(sum, field).toBe(combinedUsage[field]);
        }
      }
      expect(total.estimated_cost_usd).toBeCloseTo(0.000295, 12);

      const global = f.ledger(parentSession, "cost", "--json");
      expect(global.usage).toEqual(combinedUsage);
      expect(global.estimated_cost).toBeCloseTo(0.000295, 12);
      expect(global).not.toHaveProperty("rollup");
      expect(global.coverage).toMatchObject({ matched_tasks: 2, readable_summaries: 2 });

      const human = f.call(parentSession, "ledger", "cost", "--task", parent);
      expect(human.code, human.err).toBe(0);
      expect(human.out).toContain("Task " + parent);
      expect(human.out).toContain(child);
      expect(human.out).toContain("Rollup Total Cost");
      expect(human.out).toMatch(/estimated_cost\s+0\.000215/);
      expect(human.out).toMatch(/coverage/i);
      expect(human.out).toMatch(/warning.*shared session/i);

      app.merge();
      f.absorb("--repo", "app");
      expect(cost().rollup.children[0].absorption_status).toMatchObject({
        absorbed: ["app"],
        discarded: [],
        pending: ["docs"],
      });
      f.absorb("--discard", "--reason", "A separate change already addresses this scope");
      const disposed = cost().rollup;
      expect(disposed.children[0].absorption_status).toMatchObject({
        absorbed: ["app"],
        discarded: ["docs"],
        pending: [],
      });
      expect(disposed.children[0].estimated_cost_usd).toBeCloseTo(0.000125, 12);
      expect(disposed.total).toEqual(total);
    });
  },
  timeout,
);

test(
  "C02 task windows preserve ordered relationships and read historical summaries without inferring a parent",
  async () => {
    await withParentFixture((f) => {
      const audit = auditFixture(f.s);
      f.open(parentSession, "window-parent");
      f.open(parentSession, "standalone");
      f.s.privateFile(modelConfig, f.s.read(modelConfig) + pricing);
      const standalone = costArchive(audit, "standalone", [exclusiveParent]);
      const standaloneReport = f.ledger(parentSession, "cost", "standalone", "--json");
      expectUnchangedSelfCost(standaloneReport, standalone);
      expect(standaloneReport.rollup.children).toEqual([]);
      expect(standaloneReport.rollup.total).toMatchObject({
        usage: standalone.usage,
        rework: standalone.rework,
        estimated_cost_usd: standaloneReport.estimated_cost,
        child_count: 0,
        covered_child_count: 0,
        billing_usage_incomplete: false,
      });
      withLegacyLedger(f.s.work, () => {
        const path = ledgerPath(audit);
        expect(databaseVersion(path)).toEqual({ user_version: 6 });
        const historical = f.ledger(parentSession, "cost", "--task", "standalone", "--json");
        expectUnchangedSelfCost(historical, standalone);
        expect(historical.estimated_cost).toEqual(standaloneReport.estimated_cost);
        expect(historical).not.toHaveProperty("rollup");
        expect(databaseVersion(path)).toEqual({ user_version: 6 });
      });

      for (const id of ["z-in-window", "a-in-window", "old-child"]) {
        f.open(childSession, id, "local", "--parent", "window-parent");
        setCreation(audit, id, id === "old-child" ? "2020-01-01T00:00:00.000Z" : timestamp(5));
      }
      f.ledger(
        childSession,
        "close",
        "a-in-window",
        "--no-archive",
        "--force-incomplete",
        "--reason",
        "Fixture closes without repository scope",
      );
      costArchive(audit, "window-parent", [exclusiveParent]);
      costArchive(audit, "a-in-window", [exclusiveChild]);
      // An explicitly measured zero remains a covered archive.
      costArchive(audit, "z-in-window", [
        { ...exclusiveChild, session_id: "zero-session", usage: measured(0, 0, 0) },
      ]);
      setCreation(audit, "window-parent", timestamp(0));

      const report = f.ledger(parentSession, "cost", "window-parent", "--days", "1", "--json");
      expect(report.rollup.children).toMatchObject([
        { task_id: "old-child", audit_status: "excluded" },
        {
          task_id: "a-in-window",
          status: "CLOSED",
          audit_status: "complete",
          absorption_status: { absorbed: [], discarded: [], pending: [], pending_close: true },
        },
        { task_id: "z-in-window", audit_status: "complete", usage: measured(0, 0, 0) },
      ]);
      expect(report.rollup.total).toMatchObject({
        usage: measured(100, 30, 20),
        child_count: 3,
        covered_child_count: 2,
        billing_usage_incomplete: false,
      });
      expect(report.rollup.total.estimated_cost_usd).toBeCloseTo(0.00025, 12);
      expect(f.ledger(parentSession, "cost", "--task", "a-in-window", "--json")).not.toHaveProperty("rollup");
      expect(f.ledger(parentSession, "cost", "--days", "1", "--json").coverage).toMatchObject({
        matched_tasks: 4,
        readable_summaries: 4,
      });
      expect(f.call(parentSession, "cost", "--days", "0", "--json").code).toBe(1);
    });
    await withParentFixture((f) => {
      const audit = auditFixture(f.s);
      f.s.privateFile(modelConfig, f.s.read(modelConfig) + pricing);
      const standalone = costArchive(audit, "archive-only", [exclusiveParent]);
      const path = ledgerPath(audit);
      expect(existsSync(path)).toBe(false);
      const archiveOnly = f.ledger(parentSession, "cost", "archive-only", "--json");
      expectUnchangedSelfCost(archiveOnly, standalone);
      expect(archiveOnly.estimated_cost).toBeCloseTo(0.00017, 12);
      expect(archiveOnly).not.toHaveProperty("rollup");
      expect(existsSync(path)).toBe(false);
    });
  },
  timeout,
);

test(
  "C03 billing distinguishes unreadable archives, partial usage and missing pricing",
  async () => {
    await withParentFixture((f) => {
      const audit = auditFixture(f.s);
      f.open(parentSession, parent);
      f.open(childSession, child, "local", "--parent", parent);
      const originalModels = f.s.read(modelConfig);
      f.s.privateFile(modelConfig, originalModels + pricing);
      const cost = () => f.ledger(parentSession, "cost", "--task", parent, "--json");
      const parentPath = audit.path(parent, "summary.json");
      const childPath = audit.path(child, "summary.json");
      const archiveChild = () => costArchive(audit, child, [exclusiveChild], { rework: childRework });
      const unknown = { usage: null, estimated_cost_usd: null, rework: null, billing_usage_incomplete: true };
      const totalWith = (usage: unknown, rework: unknown, covered_child_count: number) => ({
        usage,
        rework,
        child_count: 1,
        covered_child_count,
        billing_usage_incomplete: true,
        estimated_cost_usd: null,
      });

      archiveChild();
      let report = cost().rollup;
      expect(report.parent).toMatchObject({ ...unknown, audit_status: "live" });
      expect(report.total).toMatchObject(totalWith(exclusiveChild.usage, childRework, 1));
      expect(JSON.stringify(report)).toMatch(taskWarnings);

      const parentArchive = costArchive(audit, parent, [exclusiveParent]);
      rmSync(childPath);
      report = cost().rollup;
      expect(report.children[0]).toMatchObject({ ...unknown, audit_status: "live" });
      expect(report.children[0].warnings.join(" ")).toMatch(taskWarnings);
      expect(report.total).toMatchObject(totalWith(parentArchive.usage, parentRework, 0));

      f.ledger(
        childSession,
        "close",
        child,
        "--no-archive",
        "--force-incomplete",
        "--reason",
        "Fixture closes without repository scope",
      );
      report = cost().rollup;
      expect(report.children[0]).toMatchObject({ ...unknown, audit_status: "missing" });
      expect(report.children[0].warnings.join(" ")).toMatch(taskWarnings);
      expect(report.total).toMatchObject(totalWith(parentArchive.usage, parentRework, 0));

      f.s.privateFile(".workbench/audit/" + child + "/summary.json", "{ invalid archive");
      report = cost().rollup;
      expect(report.children[0]).toMatchObject({ ...unknown, audit_status: "damaged" });
      expect(report.children[0].warnings.join(" ")).toMatch(/damaged|unreadable/i);
      expect(report.total).toMatchObject(totalWith(parentArchive.usage, parentRework, 0));

      renameSync(parentPath, parentPath + ".saved");
      report = cost().rollup;
      expect(report.total).toMatchObject(totalWith(null, null, 0));
      renameSync(parentPath + ".saved", parentPath);

      costArchive(audit, child, [], {
        archiveStatus: "no_rollout",
        billingIncomplete: true,
        warnings: ["No matching rollout sessions were available."],
        rework: childRework,
      });
      report = cost().rollup;
      expect(report.children[0]).toMatchObject({
        audit_status: "no_rollout",
        usage: null,
        billing_usage_incomplete: true,
        estimated_cost_usd: null,
      });
      expect(report.children[0].warnings.join(" ")).toMatch(/rollout/i);
      expect(report.total).toMatchObject({
        usage: parentArchive.usage,
        covered_child_count: 1,
        billing_usage_incomplete: true,
        estimated_cost_usd: null,
      });

      const partial = exclusiveChild.usage;
      costArchive(
        audit,
        child,
        [{ ...exclusiveChild, usage: { ...partial, output_tokens: null, total_tokens: null } }],
        {
          archiveStatus: "partial",
          billingIncomplete: true,
          warnings: ["Token coverage is incomplete for output tokens."],
          rework: childRework,
        },
      );
      report = cost().rollup;
      expect(report.children[0]).toMatchObject({
        audit_status: "partial",
        usage: { input_tokens: 30, cached_input_tokens: 20, output_tokens: null },
        billing_usage_incomplete: true,
        estimated_cost_usd: null,
      });
      expect(report.children[0].warnings.join(" ")).toMatch(/incomplete/i);
      expect(report.total).toMatchObject({
        usage: { input_tokens: 100, cached_input_tokens: 30, output_tokens: 10 },
        covered_child_count: 1,
        billing_usage_incomplete: true,
        estimated_cost_usd: null,
      });

      archiveChild();
      f.s.privateFile(modelConfig, originalModels);
      const readOnlyState = () => ({
        ledger: snapshot(f.s.work),
        dbBytes: readFileSync(ledgerPath(audit)),
        version: databaseVersion(ledgerPath(audit)),
        parentArchive: readFileSync(parentPath),
        childArchive: readFileSync(childPath),
        audits: readdirSync(audit.path(""), { recursive: true }).sort(),
        ledgerFiles: readdirSync(f.s.work + "/.workbench/ledger").sort(),
      });
      const before = readOnlyState();
      report = cost().rollup;
      expect(report.total).toMatchObject({
        usage: measured(100, 30, 20),
        covered_child_count: 1,
        billing_usage_incomplete: false,
        estimated_cost_usd: null,
      });
      expect(JSON.stringify(report)).toMatch(/pric/i);
      expect(readOnlyState()).toEqual(before);

      f.s.privateFile(modelConfig, originalModels + pricing);
      const restored = readOnlyState();
      expect(cost().rollup.total.estimated_cost_usd).toBeCloseTo(0.00025, 12);
      expect(readOnlyState()).toEqual(restored);
    });
  },
  timeout,
);

test(
  "C04 rollup and global accounting agree on unkeyed, conflicting and reattributed overlap",
  async () => {
    await withParentFixture((f) => {
      const audit = auditFixture(f.s);
      f.open(parentSession, parent);
      f.open(childSession, child, "local", "--parent", parent);
      f.s.privateFile(modelConfig, f.s.read(modelConfig) + pricing);
      const parentArchive = costArchive(audit, parent, [exclusiveParent, shared], { end: 25 });
      const cases = [
        {
          entry: { ...shared, key: null },
          warning: /stable identity|increment identit/i,
          disputedUsage: true,
        },
        {
          entry: { ...shared, usage: measured(15, 5, 6) },
          warning: /conflicting measurements/i,
          disputedUsage: true,
        },
        {
          entry: { ...shared, role: "executor" },
          warning: /conflicting role attribution/i,
          lostBucket: "by_role",
        },
        {
          entry: { ...shared, stage: "verify" },
          warning: /conflicting stage attribution/i,
          lostBucket: "by_stage",
        },
      ] as const;

      for (const scenario of cases) {
        const childArchive = costArchive(audit, child, [scenario.entry, exclusiveChild], { start: 15 });
        const report = f.ledger(parentSession, "cost", "--task", parent, "--json");
        const global = f.ledger(parentSession, "cost", "--json");
        const total = report.rollup.total;
        expectUnchangedSelfCost(report, parentArchive);
        expect(report.estimated_cost).toBeCloseTo(0.000215, 12);
        expect(report.rollup.children[0].usage).toEqual(childArchive.usage);
        expect(report.rollup.children[0].estimated_cost_usd).toBeCloseTo(
          childArchive.usage.output_tokens === 16 ? 0.000129 : 0.000125,
          12,
        );
        expect(global.warnings.join(" ")).toMatch(scenario.warning);
        expect(JSON.stringify(report.rollup)).toMatch(scenario.warning);
        if ("disputedUsage" in scenario) {
          expect(global.usage).toBeNull();
          expect(global.estimated_cost).toBeNull();
          expect(total).toMatchObject({
            usage: null,
            estimated_cost_usd: null,
            billing_usage_incomplete: true,
          });
        } else {
          expect(global.usage).toEqual(combinedUsage);
          expect(total.usage).toEqual(combinedUsage);
          expect(global.estimated_cost).toBeCloseTo(0.000295, 12);
          expect(total.estimated_cost_usd).toBeCloseTo(0.000295, 12);
          expect(total.billing_usage_incomplete).toBe(false);
          expect(global[scenario.lostBucket]).toBeNull();
          expect(total[scenario.lostBucket]).toBeNull();
          const unaffected = scenario.lostBucket === "by_stage" ? "by_role" : "by_stage";
          expect(total[unaffected]).toEqual(global[unaffected]);
          expect(total.by_model).toMatchObject({
            "model-a": measured(85, 15, 15),
            "model-b": measured(30, 20, 10),
          });
        }
      }
    });
  },
  timeout,
);
