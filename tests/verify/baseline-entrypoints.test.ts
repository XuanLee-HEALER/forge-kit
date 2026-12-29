import { afterAll, beforeAll, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parse, stringify } from "yaml";
import { releaseCLI } from "../helpers/historical-kit";
import { refusal, success, withLifecycle } from "../helpers/lifecycle-fixture";
import { sandbox } from "../helpers/sandbox";

const bundle = sandbox();
let candidate: string;
beforeAll(() => {
  candidate = releaseCLI(bundle);
});
afterAll(() => bundle.cleanup());

type Fixture = Parameters<Parameters<typeof withLifecycle>[1]>[0];
type Task = ReturnType<Fixture["open"]>;
const rawResults = [
  { stage: "compile", exit_code: 0 },
  { stage: "baseline", exit_code: 19 },
];
function waiver(f: Fixture, t: Task) {
  const created = f.ledger(
    "waiver",
    "create",
    "--task",
    t.id,
    "--repo",
    t.repo.name,
    "--sha",
    t.repo.head(),
    "--stage",
    "baseline",
    "--reason",
    "Persistent failure in fixture baseline",
  );
  expect(created).toMatchObject({
    status: "PENDING",
    head: t.repo.head(),
    stage_id: "baseline",
    task_id: t.id,
    repo: t.repo.name,
  });
  expect(created.waiver_id).toMatch(/^bw-\d{4}-[0-9a-f]{4}$/);
  return created.waiver_id as string;
}
function waiverStatus(f: Fixture, t: Task, id: string, status: string) {
  expect(f.ledger("waiver", "list", "--task", t.id)).toEqual([
    expect.objectContaining({ waiver_id: id, head: t.repo.head(), status }),
  ]);
}
function readiness(f: Fixture, t: Task) {
  const result = f.call("ledger", "readiness", t.id, "--repo", t.repo.name, "--json");
  expect(result.out, result.err).not.toBe("");
  const view = JSON.parse(result.out);
  expect(result.code).toBe(view.ready ? 0 : 1);
  expect(view).toMatchObject({
    task_id: t.id,
    bindings: [{ repo: t.repo.name, branch: t.repo.branch, head: t.repo.head() }],
  });
  return view;
}
function rawFailure(t: Task) {
  const result = t.verify();
  refusal(result, /baseline/i);
  const output = JSON.parse(result.out);
  expect(output).toMatchObject({ ok: false, results: rawResults });
  return output;
}
function originalCompile(t: Task) {
  const original = t.evidence().find(({ receipt }) => receipt.kind === "verify")!;
  expect(original.receipt.meta.stages[0]).toMatchObject(rawResults[0]);
  expect(original.receipt.meta.stages[0].reused).not.toBe(true);
  return { reused: true, reused_from_seq: original.seq, reused_from_sha: t.repo.head() };
}

test(
  "ledger readiness distinguishes approved baseline continuation from complete verification",
  () =>
    withLifecycle(candidate, (f) => {
      f.configure({ failFast: true });
      const t = f.open(f.initRepo("service"), "public-readiness");
      t.review();
      rawFailure(t);
      const compile = originalCompile(t);
      const id = waiver(f, t);
      waiverStatus(f, t, id, "PENDING");
      const first = readiness(f, t);
      expect(first.ready).toBe(false);
      expect(JSON.stringify(first.missing)).toMatch(/verification|baseline|verify/i);

      f.approve(id);
      waiverStatus(f, t, id, "APPROVED");
      const directed = t.targeted();
      expect(directed.code, directed.out + directed.err).toBe(0);
      const beforeContinuation = readiness(f, t);
      expect(beforeContinuation.ready).toBe(false);
      expect(JSON.stringify(beforeContinuation.missing)).toMatch(/integration/i);
      expect(t.status().task.status).toBe("OPEN");

      const before = f.trace().length;
      const continued = JSON.parse(t.verify().out);
      expect(continued.results).toMatchObject([...rawResults, { stage: "integration", exit_code: 0 }]);
      expect(continued.results[0]).toMatchObject(compile);
      expect(JSON.stringify(continued.results[1])).toContain(id);
      expect(f.trace().slice(before)).toEqual(["baseline:19", "integration:0"]);
      const complete = readiness(f, t);
      expect(complete).toMatchObject({ ready: true, missing: [] });
      expect(JSON.stringify(complete.baseline_waivers)).toContain(id);
      expect(success(t.close()).task.status).toBe("CLOSED");
    }),
  30_000,
);

test(
  "revoking a waiver while baseline executes prevents the integration stage from starting",
  () =>
    withLifecycle(candidate, (f) => {
      f.configure({ failFast: true });
      const configFile = join(f.s.work, ".workbench/workbench.yaml");
      const config = parse(readFileSync(configFile, "utf8"));
      const flag = join(f.s.root, "revoke-waiver-id");
      const witnessed = join(f.s.root, "revoke-witness");
      const argv = config.extensions.actions.baseline.argv;
      argv[2] = `
    const idFile = Bun.file(${JSON.stringify(flag)});
    if (await idFile.exists()) {
      const id = await idFile.text();
      const revoked = Bun.spawnSync([${JSON.stringify(f.s.forge)}, "ledger", "waiver", "revoke", id],
        {cwd: ${JSON.stringify(f.s.work)}});
      if (revoked.exitCode !== 0) throw new Error(revoked.stderr.toString());
      await Bun.write(${JSON.stringify(witnessed)}, revoked.stdout);
    }
    ${argv[2]}
  `;
      writeFileSync(configFile, stringify(config));
      const t = f.open(f.initRepo("service"), "revoked-in-baseline");
      t.review();
      rawFailure(t);
      const compile = originalCompile(t);
      const id = waiver(f, t);
      f.approve(id);
      waiverStatus(f, t, id, "APPROVED");
      const directed = t.targeted();
      expect(directed.code, directed.out + directed.err).toBe(0);

      writeFileSync(flag, id);
      const before = f.trace().length;
      expect(rawFailure(t).results[0]).toMatchObject(compile);
      expect(readFileSync(witnessed, "utf8")).toContain(id);
      expect(f.trace().slice(before)).toEqual(["baseline:19"]);
      waiverStatus(f, t, id, "REVOKED");
      expect(readiness(f, t).ready).toBe(false);
      refusal(t.close(), /verify|baseline|verification/i);
      expect(t.status().task.status).toBe("OPEN");
    }),
  30_000,
);
