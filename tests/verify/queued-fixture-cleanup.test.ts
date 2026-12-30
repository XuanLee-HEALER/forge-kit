import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  closeSync,
  existsSync,
  openSync,
  readFileSync,
  realpathSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { parse, stringify } from "yaml";
import { bootstrap, sandbox } from "../helpers/sandbox";

test("R2 queued verification fixture survives competing automatic cleanup", async () => {
  const s = sandbox();
  const children: Bun.Subprocess[] = [];
  const release = join(s.root, "release-holder");
  const observed = join(s.root, "holder-started");
  const waitFor = async (label: string, condition: () => boolean) => {
    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline) {
      if (condition()) return;
      await Bun.sleep(25);
    }
    throw new Error("Timed out waiting for " + label);
  };
  try {
    s.fresh();
    s.env.FORGE_WORKBENCH_ROOT = realpathSync(s.work);
    const git = (cwd: string, ...args: string[]) => s.git(cwd, ...args).trim();
    git(s.work, "init", "-b", "main");
    git(s.work, "config", "user.name", "Verification fixture");
    git(s.work, "config", "user.email", "fixture@example.invalid");
    s.privateFile("revision.txt", "base");
    git(s.work, "add", "--", "revision.txt");
    git(s.work, "commit", "-m", "base");

    const ledger = (...args: string[]) => JSON.parse(s.ok([bootstrap, "ledger", ...args]));
    const checkout = (id: string) => {
      const base = git(s.work, "rev-parse", "HEAD");
      const dir = join(realpathSync(s.root), id);
      const branch = "feature-" + id;
      git(s.work, "worktree", "add", "-b", branch, dir, base);
      writeFileSync(join(dir, "revision.txt"), id);
      git(dir, "add", "--", "revision.txt");
      git(dir, "commit", "-m", id);
      const sha = git(dir, "rev-parse", "HEAD");
      ledger(
        "open",
        "--id",
        id,
        "--title",
        id,
        "--repo",
        ".",
        "--branch",
        branch,
        "--worktree",
        dir,
        "--base",
        base,
        "--head",
        sha,
        "--depth",
        "targeted",
        "--endpoint",
        "local",
      );
      s.privateFile(
        ".workbench/specs/" + id + "/scope.md",
        "Verify this candidate.\n\n## Assumptions & Missing Inputs\n- NONE\n",
      );
      ledger("freeze", id);
      return { id, dir, sha };
    };
    const holder = checkout("holder");
    const waiter = checkout("waiter");
    const competitor = checkout("competitor");

    const probe = `
      import { existsSync, readFileSync, writeFileSync } from "node:fs";
      const id = readFileSync("revision.txt", "utf8");
      if (id === "holder") {
        writeFileSync(${JSON.stringify(observed)}, "ready");
        while (!existsSync(${JSON.stringify(release)})) await Bun.sleep(25);
      }
      if (id === "waiter") {
        const content = readFileSync(process.env.FORGE_FIXTURE_INPUT, "utf8");
        if (content !== "fixture content") throw new Error("Wrong fixture contents");
        writeFileSync(${JSON.stringify(join(s.root, "fixture-read"))}, content);
      }
    `;
    const config = parse(s.read(".workbench/workbench.yaml"));
    s.privateFile(
      ".workbench/workbench.yaml",
      stringify({
        ...config,
        repos: ["."],
        extensions: {
          actions: { probe: { purpose: "verify", cwd: ".", argv: ["bun", "-e", probe], inputs: [] } },
          stages: { probe: { action: "probe" } },
          verification: { stages: ["probe"], max_concurrent: 1, timeout_ms: 60_000 },
          runs_cleanup: { triggers: ["before_verify"], warn_total_mb: 16, reclaimable_globs: ["**/cache"] },
        },
      }),
    );

    ledger("open", "--id", "terminal", "--title", "terminal", "--endpoint", "investigation");
    ledger("close", "terminal", "--no-archive");
    const input = s.privateFile(".workbench/runs/terminal/cache/input", "fixture content");
    const free = s.privateFile(".workbench/runs/terminal/disjoint/cache", "free");

    function launch(candidate: ReturnType<typeof checkout>, ...args: string[]) {
      const out = join(s.root, candidate.id + ".out");
      const err = join(s.root, candidate.id + ".err");
      const stdout = openSync(out, "w");
      const stderr = openSync(err, "w");
      let child: Bun.Subprocess;
      try {
        child = Bun.spawn(
          [
            bootstrap,
            "verify",
            "--task",
            candidate.id,
            "--repo",
            ".",
            "--cwd",
            candidate.dir,
            "--mode",
            "all",
            "--isolated",
            ...args,
          ],
          { cwd: s.work, env: s.env, stdout, stderr },
        );
      } finally {
        closeSync(stdout);
        closeSync(stderr);
      }
      children.push(child);
      return {
        queued: async () => {
          await waitFor(candidate.id + " queue diagnostic", () => {
            if (child.exitCode !== null || child.signalCode !== null)
              throw new Error(readFileSync(out, "utf8") + readFileSync(err, "utf8"));
            return /queue|waiting|排队|等待/i.test(readFileSync(err, "utf8"));
          });
        },
        finish: async () => {
          await waitFor(
            candidate.id + " verification exit",
            () => child.exitCode !== null || child.signalCode !== null,
          );
          expect(child.exitCode, readFileSync(out, "utf8") + readFileSync(err, "utf8")).toBe(0);
          expect(JSON.parse(readFileSync(out, "utf8"))).toMatchObject({ ok: true, head: candidate.sha });
          const status = ledger("status", "--task", candidate.id, "--json");
          expect(
            status.events
              .filter((event: { event_type: string }) => event.event_type === "EVIDENCE_CAPTURED")
              .map((event: { payload_json: string; sha: string }) => ({
                ...JSON.parse(event.payload_json),
                sha: event.sha,
              })),
          ).toContainEqual(
            expect.objectContaining({
              kind: "verify",
              status: "pass",
              sha: candidate.sha,
              ...(candidate.id === waiter.id && {
                meta: expect.objectContaining({
                  fixture_sha256: {
                    FORGE_FIXTURE_INPUT: createHash("sha256").update("fixture content").digest("hex"),
                  },
                }),
              }),
            }),
          );
        },
      };
    }
    const first = launch(holder);
    await waitFor("holder stage", () => existsSync(observed));
    const queued = launch(waiter, "--fixture-env", "FORGE_FIXTURE_INPUT=" + input);
    await queued.queued();
    expect(readFileSync(input, "utf8")).toBe("fixture content");
    expect(readFileSync(free, "utf8")).toBe("free");

    truncateSync(s.privateFile(".workbench/runs/terminal/filler", ""), 17 * 1024 ** 2);
    const competing = launch(competitor);
    await competing.queued();
    expect(existsSync(free)).toBe(false);
    expect(existsSync(join(s.root, "fixture-read"))).toBe(false);

    writeFileSync(release, "");
    await first.finish();
    await queued.finish();
    await competing.finish();
    expect(readFileSync(join(s.root, "fixture-read"), "utf8")).toBe("fixture content");
  } finally {
    writeFileSync(release, "");
    for (const child of children) {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    }
    await Promise.all(children.map((child) => child.exited));
    s.cleanup();
  }
}, 120_000);
