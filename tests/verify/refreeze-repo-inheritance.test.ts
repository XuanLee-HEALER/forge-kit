import { expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { parse, stringify } from "yaml";
import { success } from "../helpers/lifecycle-fixture";
import { type PhaseTask, withPhaseFixture } from "../helpers/phase-checkpoint";

const roles = ["business", "comments", "quality", "simplify"];

function lastVerify(t: PhaseTask, repo: string) {
  return t.receipts().findLast((row) => row.repo === repo && row.receipt.kind === "verify")!;
}

function stage(event: ReturnType<typeof lastVerify>, id: string) {
  return event.receipt.meta.stages.find((row: { stage: string }) => row.stage === id);
}

test("T08 local refreeze retains eligible sibling stages, advances task evidence floor and requires final verification", () => {
  withPhaseFixture((f) => {
    const configPath = ".workbench/workbench.yaml";
    function edit(editConfig: (config: any) => void) {
      const config = parse(f.s.read(configPath));
      editConfig(config);
      f.s.privateFile(configPath, stringify(config));
    }
    edit(({ extensions }) => {
      extensions.stages.docs.always = true;
      extensions.stages.test.required_fixture_env = ["FORGE_FIXTURE_TEST"];
    });
    const fixture = join(f.s.root, "fixture.txt");
    writeFileSync(fixture, "original fixture");
    const flags = ["--fixture-env", "FORGE_FIXTURE_TEST=" + fixture];
    const repos = [f.primary, f.sibling];
    const t = f.open("multi-verify", repos);
    const readiness = () => JSON.parse(f.call("ledger", "readiness", t.id, "--json").out);
    for (const r of repos) {
      r.commit("first.txt");
      t.review(r);
      const before = f.trace().length;
      success(t.verify(r, ...flags));
      expect(f.trace().slice(before)).toEqual(["build", "test", "docs"]);
    }
    const originals = repos.map((r) => lastVerify(t, r.name));
    expect(readiness().ready).toBe(true);
    const initial = t.status().spec;
    for (const local of [true, false]) {
      const freeze = t.amend(true, ...(local ? ["--repo", f.primary.name] : []))!;
      const current = t.status().spec;
      expect(current.evidence_floor_seq).toEqual({
        lint: freeze,
        test: freeze,
        review: freeze,
        fat: initial.evidence_floor_seq.fat,
      });
      expect(readiness().ready).toBe(false);
      for (const [i, r] of repos.entries()) {
        const before = f.trace().length;
        success(t.verify(r, ...flags));
        expect(f.trace().slice(before)).toEqual(["docs"]);
        const next = lastVerify(t, r.name);
        const original = originals[i];
        expect(next.sha).toBe(original.sha);
        expect(next.receipt.meta.freeze_seq).toBe(freeze);
        for (const key of ["base_sha", "changed_files_sha256", "policy_sha256", "fixture_sha256"]) {
          expect(next.receipt.meta[key]).toEqual(original.receipt.meta[key]);
        }
        for (const id of ["build", "test"]) {
          expect(stage(next, id)).toMatchObject({
            reused: true,
            reused_from_sha: original.sha,
            reused_from_seq: original.seq,
            exit_code: 0,
          });
          expect(stage(next, id).incremental_execution_sha256).toBe(
            stage(original, id).incremental_execution_sha256,
          );
        }
        expect(stage(next, "docs").reused).not.toBe(true);
      }
      expect(readiness().ready).toBe(false);
      expect(f.call("ledger", "close", t.id).code).not.toBe(0);
      for (const r of local ? [f.primary] : repos) t.review(r);
      expect(readiness().ready).toBe(true);
    }

    // A newer actual failure disqualifies an older successful stage on the same HEAD.
    const codes = join(f.s.root, "codes.json");
    writeFileSync(codes, JSON.stringify([0, 19, 0]));
    const failed = t.verify(f.sibling, "--no-reuse", ...flags);
    expect(failed.code, failed.out + failed.err).toBe(1);
    const failure = lastVerify(t, f.sibling.name);
    expect(failure.receipt.status).toBe("fail");
    expect(stage(failure, "test").exit_code).toBe(19);
    expect(readiness().ready).toBe(false);
    writeFileSync(codes, JSON.stringify([0, 0, 0]));
    t.amend(true, "--repo", f.primary.name);
    success(t.verify(f.sibling, ...flags));
    expect(stage(lastVerify(t, f.sibling.name), "test").reused).not.toBe(true);

    // Different required fixture bytes and policy cannot reuse their prior execution proof.
    writeFileSync(fixture, "changed fixture");
    success(t.verify(f.sibling, ...flags));
    expect(stage(lastVerify(t, f.sibling.name), "test").reused).not.toBe(true);
    edit(({ extensions }) => {
      extensions.stages.build.flaky_retries = 1;
    });
    success(t.verify(f.sibling, ...flags));
    expect(stage(lastVerify(t, f.sibling.name), "build").reused).not.toBe(true);

    const nextHead = f.sibling.commit("new.txt");
    success(t.verify(f.sibling, ...flags));
    expect(lastVerify(t, f.sibling.name).sha).toBe(nextHead);
    expect(stage(lastVerify(t, f.sibling.name), "test").reused).not.toBe(true);
    t.review(f.sibling);
    t.review(f.primary);
    expect(readiness().ready).toBe(false);
    expect(f.call("ledger", "close", t.id).code).not.toBe(0);
    success(t.verify(f.primary, ...flags));
    expect(readiness().ready).toBe(true);
    success(f.call("ledger", "close", t.id, "--summary", "Fixture complete"));
  }, roles);
}, 120_000);
