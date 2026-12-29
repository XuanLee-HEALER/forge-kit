import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { chmodSync, existsSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parse, stringify } from "yaml";
import { appendEventInTx } from "../../src/ledger/base/transactions";
import { ledgerDbPath } from "../../src/ledger/base/types";
import type { TaskDetail } from "../../ui/src/contracts";
import { httpFixture, taskPath } from "../ui/http-fixture";
import { bootstrap, kit } from "../helpers/sandbox";
import { blocked, create, fixture, full, listed, targeted, timeout } from "../helpers/verification-waiver";
import { ready, showsWaiver } from "../helpers/evidence-fixture";
import { success, withAsyncLifecycle, withLifecycle } from "../helpers/lifecycle-fixture";

const configPath = ".workbench/workbench.yaml";

for (const change of ["environment", "stage", "policy", "historical policy"] as const) {
  test(
    `T08 rejects ${change} drift without approving or rewriting the pending waiver`,
    () =>
      withLifecycle(bootstrap, (f) => {
        const control = fixture(f);
        const task = f.open(f.initRepo("service"), "policy-approval", "push");
        task.review();
        expect(task.repo.git("status", "--porcelain")).toBe("");
        control.output("Baseline failure\n");
        full(task);
        const original = success(create(f, task));
        const recorded = original.policy_sha256 as string;
        expect(recorded).toMatch(/^[a-f0-9]{64}$/);
        const { waiver_id: id } = original;
        let expected: RegExp;
        let pending = id;
        if (change === "environment") {
          control.configure({ environment: "isolated" });
          expected = /environment.*recorded=worktree.*current=isolated/i;
        } else if (change === "stage") {
          const config = parse(f.s.read(configPath));
          config.extensions.verification.repos = { service: { stages: ["compile", "integration"] } };
          f.s.privateFile(configPath, stringify(config));
          expected = /stage.*stage_id=baseline.*repo=service/i;
        } else if (change === "policy") {
          control.configure({ policy: true });
          full(task);
          const current = task.evidence().at(-1)!.receipt.meta.policy_sha256;
          expect(current).toMatch(/^[a-f0-9]{64}$/);
          expect(current).not.toBe(recorded);
          expected = new RegExp(`policy.*recorded=${recorded}\\b.*current=${current}\\b`, "i");
        } else {
          pending = "bw-0101-1234";
          const historical = "0123456789abcdef".repeat(4);
          const event = task.events().find((row) => row.event_type === "BASELINE_WAIVER_CREATED")!;
          const db = new Database(ledgerDbPath(f.s.work));
          try {
            // Import one pending record with an old digest through the normal event hash chain.
            db.transaction(() =>
              appendEventInTx(db, {
                task_id: task.id,
                event_type: "BASELINE_WAIVER_CREATED",
                actor: "agent",
                repo: task.repo.name,
                branch: task.repo.branch,
                sha: task.repo.head(),
                payload: { ...JSON.parse(event.payload_json), waiver_id: pending, policy_sha256: historical },
              }),
            )();
          } finally {
            db.close();
          }
          expected = new RegExp(`policy.*recorded=${historical}\\b.*current=${recorded}\\b`, "i");
        }

        const previous = listed(f, task);
        const events = task.events();
        const denied = f
          .approve(pending)
          .map((hook) => hook.text)
          .join("\n");
        expect(denied).toContain(pending);
        expect(denied).toMatch(/refused/i);
        expect(denied).toMatch(expected);
        expect(listed(f, task)).toEqual(previous);
        expect(task.events()).toEqual(events);

        if (change === "environment" || change === "stage") control.configure();
        if (change === "policy" || change === "historical policy") {
          full(task);
          pending = success(create(f, task)).waiver_id;
          expect(previous.map((row) => row.waiver_id)).not.toContain(pending);
        }
        expect(
          f
            .approve(pending)
            .map((hook) => hook.text)
            .join("\n"),
        ).toContain(pending + " APPROVED");
        expect(listed(f, task)).toEqual(
          expect.arrayContaining(previous.filter((row) => row.waiver_id !== pending)),
        );
        const approved = task.events().filter((row) => row.event_type === "BASELINE_WAIVER_APPROVED");
        expect(approved.map((row) => JSON.parse(row.payload_json).waiver_id)).toEqual([pending]);
        blocked(f, task);
        targeted(task);
        blocked(f, task);
        full(task, { waiver: pending });
        showsWaiver(ready(f, task), pending, "baseline");
      }),
    timeout,
  );
}

test(
  "T08 accepts a real explicitly isolated waiver under a worktree policy",
  () =>
    withLifecycle(bootstrap, (f) => {
      const control = fixture(f);
      const config = parse(f.s.read(configPath));
      config.extensions.verification.fail_fast = true;
      f.s.privateFile(configPath, stringify(config));
      const task = f.open(f.initRepo("service"), "explicit-isolation", "push");
      control.output("Baseline failure\n");
      const verify = f.call("verify", "--task", task.id, "--repo", task.repo.name, "--isolated");
      expect(verify.code, verify.out + verify.err).toBe(1);
      expect(JSON.parse(verify.out).results.at(-1)).toMatchObject({ stage: "baseline", exit_code: 19 });
      const waiver = success(create(f, task));
      expect(waiver.environment).toBe("isolated");
      expect(
        f
          .approve(waiver.waiver_id)
          .map((hook) => hook.text)
          .join("\n"),
      ).toContain(waiver.waiver_id + " APPROVED");
    }),
  timeout,
);

test(
  "T01 hook, CLI readiness and Observatory use the same policy despite host program differences",
  () =>
    withAsyncLifecycle(bootstrap, async (f) => {
      const control = fixture(f);
      const marker = join(f.s.root, "program-invocations");
      const install = (file: string, identity: string, exit: number) => {
        const path = f.s.privateFile(
          file,
          "#!/bin/sh\nprintf '%s\\n' " + identity + ' >> "' + marker + '"\nexit ' + exit + "\n",
        );
        chmodSync(path, 0o755);
        return path;
      };
      const program = "fixture-verify-baseline";
      const left = join(f.s.work, "../tools-left");
      const right = join(f.s.work, "../tools-right");
      install("../tools-left/" + program, "left", 19);
      install("../tools-right/" + program, "right", 99);
      install("../tools-left/fixture-runtime", "runtime", 0);
      const absolute = install("../fixture-absolute", "absolute", 0);
      control.configure({ command: [program] });
      const config = parse(f.s.read(configPath));
      config.extensions.actions.compile.argv = [absolute];
      config.extensions.actions.deliver = { purpose: "deliver", argv: ["fixture-runtime", "write"] };
      config.extensions.actions.observe = { purpose: "observe", argv: ["fixture-runtime", "read"] };
      config.extensions.runtime = { status: { action: "observe" } };
      config.extensions.stages.rollout = { action: "deliver", observe: "observe" };
      f.s.privateFile(configPath, stringify(config));
      const fallback = f.s.env.PATH;
      const pathA = [left, right, fallback].join(":");
      const pathB = [right, fallback].join(":");
      const reversed = [right, left, fallback].join(":");
      for (const [path, selected] of [
        [pathA, left],
        [pathB, right],
        [reversed, right],
        [fallback, null],
      ] as const) {
        f.s.env.PATH = path;
        const lookup = f.s.run(["/bin/sh", "-c", "command -v fixture-verify-baseline"]);
        if (selected) expect(lookup.out.trim()).toBe(join(selected, program));
        else expect(lookup.code).toBe(1);
      }
      expect(existsSync(marker)).toBe(false);

      f.s.env.PATH = pathA;
      const task = f.open(f.initRepo("service"), "cross-process-policy", "local");
      const head = task.repo.head();
      expect(task.repo.git("status", "--porcelain")).toBe("");
      task.review();
      full(task);
      const origin = task.evidence().at(-1)!;
      const policy = origin.receipt.meta.policy_sha256;
      expect(origin.receipt.meta.stages[0]).toMatchObject({ stage: "compile", exit_code: 0 });
      expect(policy).toMatch(/^[a-f0-9]{64}$/);
      const waiver = success(create(f, task));
      expect(waiver.policy_sha256).toBe(policy);
      expect(readFileSync(marker, "utf8")).toBe("absolute\nleft\n");

      f.s.env.PATH = pathB;
      expect(
        f
          .approve(waiver.waiver_id)
          .map((hook) => hook.text)
          .join("\n"),
      ).toContain(waiver.waiver_id + " APPROVED");
      blocked(f, task);
      expect(readFileSync(marker, "utf8")).toBe("absolute\nleft\n");
      f.s.env.PATH = pathA;
      const targetedReceipt = targeted(task);
      full(task, { waiver: waiver.waiver_id });
      const verified = task.evidence().at(-1)!;
      expect(verified.receipt.meta.policy_sha256).toBe(policy);
      const invocations = readFileSync(marker, "utf8");
      expect(invocations).toBe("absolute\nleft\nleft\n");
      expect(verified.receipt.meta.stages[0]).toMatchObject({
        stage: "compile",
        exit_code: 0,
        reused: true,
        reused_from_seq: origin.seq,
        reused_from_sha: origin.sha,
      });

      const http = httpFixture();
      let daemon: ReturnType<typeof Bun.spawn<"ignore", "pipe", "inherit">> | undefined;
      try {
        http.registry([
          {
            id: "policy-fixture",
            name: "Policy fixture",
            root: realpathSync(f.s.work),
            registered_at: "2026-01-01T00:00:00.000Z",
            last_seen_at: "2026-01-01T00:00:00.000Z",
          },
        ]);
        // The daemon never receives the stage tool or the runtime action in PATH.
        daemon = Bun.spawn(
          [
            process.execPath,
            "-e",
            `import { startUiServer } from ${JSON.stringify(join(kit, "src/ui/http/server.ts"))};
           const server = startUiServer(${JSON.stringify(http.options)});
           console.log(server.port);`,
          ],
          {
            cwd: f.s.work,
            env: { ...f.s.env, PATH: fallback, GIT_CONFIG_GLOBAL: "/dev/null" },
            stdin: "ignore",
            stdout: "pipe",
            stderr: "inherit",
          },
        );
        const reader = daemon.stdout.getReader();
        let portLine = "";
        while (!portLine.includes("\n")) {
          const chunk = await reader.read();
          if (chunk.done) throw new Error("Observatory exited before reporting its port");
          portLine += new TextDecoder().decode(chunk.value);
        }
        reader.releaseLock();
        const request = async () => {
          const response = await fetch(
            `http://127.0.0.1:${Number(portLine.trim())}${taskPath("policy-fixture", task.id)}`,
            { signal: AbortSignal.timeout(8000) },
          );
          const body = await response.text();
          expect(response.status, body).toBe(200);
          return JSON.parse(body) as TaskDetail;
        };
        for (const absoluteState of ["original", "replaced", "missing"] as const) {
          if (absoluteState === "replaced") writeFileSync(absolute, "#!/bin/sh\nexit 88\n");
          if (absoluteState === "missing") rmSync(absolute);
          const detail = await request();
          expect(
            detail.evidence_summary.verify,
            JSON.stringify({ readiness: detail.readiness, stages: detail.stages }),
          ).toMatchObject({
            state: "fresh",
            latest_pass: {
              sha: head,
              branch: task.repo.branch,
              freeze_seq: verified.receipt.meta.freeze_seq,
            },
          });
          expect(detail.readiness?.attachments[0]).toMatchObject({
            repo: task.repo.name,
            head_sha: head,
            result: {
              ready: true,
              baseline_waivers: [
                expect.objectContaining({
                  waiver_id: waiver.waiver_id,
                  verification_seq: verified.seq,
                  targeted_seq: targetedReceipt.seq,
                }),
              ],
            },
          });
          for (const path of [pathA, pathB, reversed, fallback]) {
            f.s.env.PATH = path;
            showsWaiver(ready(f, task), waiver.waiver_id, "baseline");
            expect(listed(f, task)).toContainEqual(
              expect.objectContaining({
                waiver_id: waiver.waiver_id,
                status: "APPROVED",
                policy_sha256: policy,
              }),
            );
          }
          expect(readFileSync(marker, "utf8")).toBe(invocations);
          expect(task.evidence().at(-1)).toEqual(verified);
        }
      } finally {
        daemon?.kill();
        if (daemon) await daemon.exited;
        await http.close();
      }
    }),
  timeout,
);
