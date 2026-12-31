import { expect, test } from "bun:test";
import { realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isolateHome } from "../helpers/hermetic";
import { withAsyncReviewDelivery } from "../helpers/review-delivery";
import { success } from "../helpers/lifecycle-fixture";
import { browserBuild, taskHref } from "./browser-fixture";
import { fixtureTime, httpFixture, taskPath } from "./http-fixture";

isolateHome();

test("A10 Observatory shows checked advancement provenance alongside actual verification", async () => {
  await withAsyncReviewDelivery(async (f) => {
    const h1 = f.change("first candidate");
    f.verify();
    f.native(f.base, h1);
    const h2 = f.change("second candidate");
    f.native(h1, h2);
    const reason = "The observed verification is independent of this prose";
    const [proof] = success(
      f.s.run([
        f.s.forge,
        "ledger",
        "advance",
        f.task,
        "--from",
        h1,
        "--kind",
        "verify",
        "--reason",
        reason,
        "--json",
      ]),
    );
    const http = httpFixture();
    const build = browserBuild();
    try {
      await build.prepare();
      const instance = "evidence-fixture";
      http.registry([
        {
          id: instance,
          name: instance,
          root: realpathSync(f.s.work),
          registered_at: fixtureTime,
          last_seen_at: fixtureTime,
        },
      ]);
      const server = http.start({ staticRoot: realpathSync(join(build.dist, "ui")) });
      const get = () =>
        http.json<{
          evidence_advancements: Array<{ witness: string; valid: boolean; invalid_reason?: string }>;
          verification: Array<{ seq: number }>;
          closure?: { status: string };
        }>(server, taskPath(instance, f.task));
      const initial = await get();
      expect(initial.evidence_advancements).toEqual([
        expect.objectContaining({
          witness: "current",
          seq: proof.seq,
          carried_from_sha: h1,
          sha: h2,
          kind: "verify",
          reason,
          root_receipt_seq: proof.root_receipt_seq,
          diff_files: ["revision.txt"],
          diff_stat: { files: 1, added: 1, deleted: 1, binary: 0 },
          valid: true,
          accepted: true,
        }),
      ]);
      expect(initial.verification).toContainEqual(
        expect.objectContaining({ seq: proof.root_receipt_seq, head_sha: h1, status: "pass" }),
      );
      expect(initial.verification).not.toContainEqual(expect.objectContaining({ seq: proof.seq }));

      const browser = await build.launch();
      try {
        const page = await browser.newPage();
        page.setDefaultTimeout(5_000);
        const navigation = await page.goto(`http://127.0.0.1:${server.port}${taskHref(instance, f.task)}`);
        expect(navigation?.status()).toBe(200);
        const openEvidence = () => page.getByText("完整任务证据", { exact: true }).click();
        await openEvidence();
        const item = page.locator("details.gate-binding").filter({ hasText: `#${proof.seq} verify` });
        await item
          .getByText("当前检查 · 有效，已采信", { exact: true })
          .waitFor()
          .catch(async (err) => {
            throw new Error(await page.locator("body").innerText(), { cause: err });
          });
        await item.locator("summary").click();
        for (const token of [h1, h2, reason, "revision.txt", String(proof.root_receipt_seq)]) {
          expect(await item.innerText()).toContain(token);
        }

        writeFileSync(f.failureFlag, "");
        try {
          const failed = f.runVerify();
          expect(failed.code, failed.out + failed.err).toBe(1);
          expect(JSON.parse(failed.out).ok).toBe(false);
        } finally {
          rmSync(f.failureFlag);
        }
        const latest = await get();
        expect(latest.evidence_advancements).toEqual([
          expect.objectContaining({
            witness: "current",
            seq: proof.seq,
            valid: false,
            accepted: false,
            invalid_reason: expect.stringMatching(/fail/i),
          }),
        ]);
        expect(latest.verification).toContainEqual(expect.objectContaining({ head_sha: h2, status: "fail" }));
        await page.reload();
        await openEvidence();
        await item.getByText("当前检查 · 已失效", { exact: true }).waitFor();
        await item.locator("summary").click();
        expect(await item.innerText()).toContain(latest.evidence_advancements[0].invalid_reason!);
        f.verify();
        f.deliver(f.authorize());
        const archived = await get();
        expect(archived.closure).toMatchObject({ status: "available" });
        expect(archived.evidence_advancements).toEqual([
          { ...latest.evidence_advancements[0], witness: "close" },
        ]);
        expect(archived.verification).toContainEqual(
          expect.objectContaining({ head_sha: h2, status: "pass" }),
        );
        await page.reload();
        await openEvidence();
        await item.getByText("关账见证 · 已失效", { exact: true }).waitFor();
      } finally {
        await browser.close();
      }
    } finally {
      await http.close();
      build.cleanup();
    }
  });
}, 60_000);
