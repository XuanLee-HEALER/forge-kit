import { expect, test } from "bun:test";
import { realpathSync } from "node:fs";
import { join } from "node:path";
import { parse, stringify } from "yaml";
import { success, withAsyncLifecycle } from "../helpers/lifecycle-fixture";
import { reviewSession } from "../helpers/review-session";
import { bootstrap } from "../helpers/sandbox";
import type { workflow } from "../../src/ui/projections/workflow";
import { browserBuild, taskHref } from "./browser-fixture";
import { httpFixture, taskPath, fixtureTime } from "./http-fixture";

type Workflow = ReturnType<typeof workflow> & { freshness: { stale: boolean; refreshing: boolean } };

test("T06 effective review dispositions and revoked approvals agree with workflow and closure", async () => {
  const build = browserBuild();
  const http = httpFixture();
  try {
    await build.prepare();
    await withAsyncLifecycle(bootstrap, async (f) => {
      f.configure({ passes: true });
      const configPath = ".workbench/workbench.yaml";
      const config = parse(f.s.read(configPath));
      config.extensions.review = { required_roles: { targeted: ["quality", "business"] } };
      f.s.privateFile(configPath, stringify(config));
      const t = f.open(f.initRepo("service"), "waiver-workflow");
      const reason = "Accept supervised fixture risk";
      const revisit = "Revisit before the next fixture rollout";
      const review = (role: string, status: "blocked" | "pass", summary: string) =>
        f.ledger(
          "review-record",
          t.id,
          "--repo",
          t.repo.name,
          "--branch",
          t.repo.branch,
          "--base",
          t.repo.base,
          "--head",
          t.repo.head(),
          "--role",
          role,
          "--status",
          status,
          "--summary",
          summary,
          "--report",
          f.s.privateFile(`.workbench/runs/${t.id}/${role}-${status}.md`, summary),
          "--session-id",
          reviewSession("fixture-reviewer"),
          ...(status === "blocked" ? ["--risk", "L3"] : []),
        );
      const create = (role: string) => {
        const blocked = review(role, "blocked", `Fixture ${role} finding`);
        const waiver = f.ledger(
          "waiver",
          "create",
          "--task",
          t.id,
          "--repo",
          t.repo.name,
          "--review",
          String(blocked.seq),
          "--reason",
          reason,
          "--revisit",
          revisit,
        );
        expect(waiver.status).toBe("PENDING");
        f.approve(waiver.waiver_id);
        const approved = t
          .events()
          .find(
            (event) =>
              event.event_type === "RISK_WAIVER_APPROVED" &&
              JSON.parse(event.payload_json).waiver_id === waiver.waiver_id,
          )!;
        expect(approved).toBeDefined();
        return {
          waiver_id: waiver.waiver_id as string,
          role,
          review_seq: blocked.seq as number,
          reason,
          revisit,
          risk: "L3",
          disposition: "risk_waiver",
          approval_seq: approved.seq,
          effective: true,
          status: "APPROVED",
        };
      };
      const effective = create("quality");
      const revoked = create("business");
      f.ledger("waiver", "revoke", revoked.waiver_id);
      review("business", "pass", `Independently checked finding #${revoked.review_seq}`);
      success(t.verify());

      http.registry([
        {
          id: "facts",
          name: "facts",
          root: realpathSync(f.s.work),
          registered_at: fixtureTime,
          last_seen_at: fixtureTime,
        },
      ]);
      const server = http.start({ staticRoot: realpathSync(join(build.dist, "ui")) });
      const read = async (status: string) => {
        const deadline = performance.now() + 12_000;
        do {
          const result = await http.json<Workflow>(server, taskPath("facts", t.id) + "/workflow");
          if (!result.freshness.stale && !result.freshness.refreshing && result.task.status === status)
            return result;
          await Bun.sleep(25);
        } while (performance.now() < deadline);
        throw new Error("Workflow did not converge");
      };
      const browser = await build.launch();
      try {
        const page = await browser.newPage();
        page.setDefaultTimeout(12_000);
        const origin = `http://127.0.0.1:${server.port}`;
        const render = async (data: Workflow) => {
          const rounds = data.review.flatMap((group) => group.rounds);
          const blocked = rounds.find((round) => round.seq === effective.review_seq)!;
          expect(blocked).toMatchObject({
            status: "fail",
            report_status: "blocked",
            review_waivers: [effective],
          });
          const invalid = rounds.find((round) => round.seq === revoked.review_seq)!;
          expect(invalid).toMatchObject({ status: "fail", report_status: "blocked" });
          expect(invalid.review_waivers ?? []).toEqual([]);
          const section = page.locator("#workflow-review");
          await page.goto(origin + taskHref("facts", t.id));
          const visible = section.locator(".pipeline-round").filter({ hasText: "Fixture quality finding" });
          const card = visible.locator(".pipeline-waiver");
          await card.getByText(effective.waiver_id, { exact: true }).waitFor();
          for (const value of [
            blocked.role,
            blocked.report_status,
            blocked.head_sha,
            effective.reason,
            effective.revisit,
            effective.risk,
            effective.disposition,
            effective.approval_seq,
            effective.status,
          ])
            expect(await visible.innerText()).toContain(String(value));
          expect(await card.innerText()).toContain("豁免");
          const expired = section.locator(".pipeline-round").filter({ hasText: "Fixture business finding" });
          await expired.getByText(/阻断/).waitFor();
          expect(await expired.locator(".pipeline-waiver").count()).toBe(0);
          expect(await section.getByText(revoked.waiver_id, { exact: true }).count()).toBe(0);
        };
        const active = await read("OPEN");
        await render(active);
        success(t.close());
        const closed = await read("CLOSED");
        expect(closed.closure?.status).toBe("available");
        expect(closed.review).toEqual(active.review);
        await render(closed);
      } finally {
        await browser.close();
      }
    });
  } finally {
    await http.close();
    build.cleanup();
  }
}, 90_000);
