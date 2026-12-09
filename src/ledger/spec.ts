import { realpathSync } from "node:fs";
import { matchesGlob } from "../shared/path";
import { loadTaskTechStack } from "../workbench/instance";
import { scanLockedTests } from "./locked-tests";
import { readSpecAssumptions } from "./spec-assumptions";
import { checkRefreezeScope } from "./spec-amendment";
import { readFreezeDocuments } from "./spec-documents";
import { readFrozenPayload } from "./spec-state";
import { readTechStackSection, resolveTechStackChecks } from "./tech-stack";
import { appendEventInTx, withImmediateTx } from "./transactions";
import type { EventRecord, LedgerReader, SpecFrozenPayload, TaskSpecState } from "./types";

export { amendSpec, SPEC_AMEND_STALE_MAP } from "./spec-amendment";
export { activeSpecTaskIds, getSpecState, listActiveSpecLocks } from "./spec-state";

/** Validate and persist a frozen document and test snapshot in one immediate transaction. */
export function freezeSpec(
  ledger: LedgerReader,
  params: {
    task_id: string;
    spec_dir?: string;
    locked_test_globs?: string[];
    actor?: string;
    session_id?: string | null;
  },
): { event: EventRecord; spec: TaskSpecState } {
  const ev = withImmediateTx(ledger.db, () => {
    const task = ledger.getTask(params.task_id);
    if (!task) throw new Error(`Task not found: ${params.task_id}`);
    if (task.status !== "OPEN") {
      throw new Error(`Cannot freeze spec on ${task.status} task ${params.task_id}`);
    }

    const wbReal = realpathSync(ledger.workbenchRoot);
    const prevSpec = ledger.getSpecState(params.task_id);
    const documents = readFreezeDocuments(ledger, params, task, wbReal, prevSpec);
    const {
      relDir,
      lightweight,
      specsOnly,
      files,
      hashes,
      assumptionsDocument,
      assumptionsBytes,
      stackDocument,
      stackBytes,
    } = documents;

    const activeRepos = new Set(ledger.getTaskRepos(params.task_id).map((r) => r.repo));
    const ruleSets = loadTaskTechStack(ledger.workbenchRoot, [...activeRepos]);
    const rules = [...ruleSets.entries()]
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .flatMap(([repo, settings]) => settings.value.rules.map((rule) => ({ ...rule, repo })));
    const prior =
      prevSpec.freeze_seq === null
        ? null
        : ledger.db
            .query<{ payload_json: string }, [string, number]>(
              "SELECT payload_json FROM events WHERE task_id = ? AND seq = ?",
            )
            .get(params.task_id, prevSpec.freeze_seq);
    const priorFrozen = prior ? readFrozenPayload(ledger.workbenchRoot, prior.payload_json) : null;
    const stackSection = rules.length
      ? readTechStackSection(ledger.workbenchRoot, stackBytes, files[stackDocument], rules)
      : null;
    const lockedGlobs =
      params.locked_test_globs !== undefined
        ? [...new Set(params.locked_test_globs.map((g) => g.trim()).filter(Boolean))]
        : prevSpec.locked_test_globs;

    checkRefreezeScope(prevSpec, params, documents, stackSection, priorFrozen, lockedGlobs);

    if (prevSpec.drifted_locked_tests.length) {
      throw new Error(
        "冻结测试文件发生漂移 (" +
          prevSpec.drifted_locked_tests.join(", ") +
          ")，请恢复测试文件或执行 forge ledger amend " +
          params.task_id +
          " --scope test_spec --reason <原因> 后重新运行 forge ledger freeze " +
          params.task_id,
      );
    }
    const testsUnlocked = prevSpec.amend_scopes.some(
      (scope) => scope === "test_spec" || scope === "invariant",
    );
    const techStackChecks = stackSection
      ? resolveTechStackChecks(ledger, params.task_id, stackSection.declarations)
      : null;
    const snapshot = scanLockedTests(ledger, params.task_id, lockedGlobs, { amendedSnapshot: testsUnlocked });
    if (priorFrozen) {
      for (const [key, hash] of Object.entries(priorFrozen.locked_test_files ?? {})) {
        const slash = key.indexOf("/");
        if (
          activeRepos.has(key.slice(0, slash)) ||
          !lockedGlobs.some((g) => matchesGlob(key.slice(slash + 1), g))
        )
          continue;
        snapshot.files[key] = hash;
        for (const [target, source] of [
          [snapshot.blobs, priorFrozen.locked_test_blobs],
          [snapshot.modes, priorFrozen.locked_test_modes],
          [snapshot.tracked, priorFrozen.tracked_locked_tests],
        ] as const) {
          if (source?.[key] !== undefined) target[key] = source[key];
        }
      }
      for (const [repo, refs] of Object.entries(priorFrozen.locked_test_revisions ?? {}))
        if (!activeRepos.has(repo)) snapshot.revisions[repo] = refs;
      for (const [key, entries] of Object.entries(priorFrozen.locked_gitlinks ?? {})) {
        if (!activeRepos.has(JSON.parse(key)[0])) snapshot.gitlinks[key] = entries;
      }
    }
    for (const glob of lockedGlobs) {
      if (
        !/[*?]/.test(glob) &&
        !Object.keys(snapshot.files).some((key) => matchesGlob(key.slice(key.indexOf("/") + 1), glob))
      ) {
        throw new Error("Cannot freeze requested test path: " + glob);
      }
    }
    if (snapshot.drift.length)
      throw new Error("冻结测试文件与 Git HEAD 不一致或不是普通文件: " + snapshot.drift.join(", "));
    if (prevSpec.locked_test_globs.length && !testsUnlocked) {
      // Validate the actual snapshot we are about to persist, including additions under an already frozen glob.
      const activeRepos = ledger.getTaskRepos(params.task_id).map((r) => r.repo + "/");
      for (const key of new Set([
        ...Object.keys(prevSpec.locked_test_files),
        ...Object.keys(snapshot.files),
      ])) {
        if (!activeRepos.some((prefix) => key.startsWith(prefix))) continue;
        const rel = key.slice(key.indexOf("/") + 1);
        if (
          prevSpec.locked_test_globs.some((glob) => matchesGlob(rel, glob)) &&
          prevSpec.locked_test_files[key] !== snapshot.files[key]
        ) {
          throw new Error("冻结测试文件发生漂移: " + key);
        }
      }
    }
    const assumptions =
      assumptionsDocument && assumptionsBytes
        ? readSpecAssumptions(assumptionsBytes, files[assumptionsDocument])
        : null;
    const payload: SpecFrozenPayload = {
      ...(specsOnly && { specs_only: true }),
      ...(assumptions && { assumptions }),
      ...(techStackChecks && { tech_stack_checks: techStackChecks }),
      ...(lightweight && stackSection && { tech_stack_scope_outside_sha256: stackSection.outsideSha256 }),
      spec_dir: relDir,
      files,
      hashes,
      locked_test_globs: lockedGlobs,
      locked_test_files: snapshot.files,
      locked_test_modes: snapshot.modes,
      locked_test_blobs: snapshot.blobs,
      locked_gitlinks: snapshot.gitlinks,
      locked_test_revisions: snapshot.revisions,
      tracked_locked_tests: snapshot.tracked,
    };
    return appendEventInTx(ledger.db, {
      task_id: params.task_id,
      event_type: "SPEC_FROZEN",
      actor: params.actor ?? "agent",
      session_id: params.session_id,
      payload: payload as unknown as Record<string, unknown>,
    });
  });

  return { event: ev, spec: ledger.getSpecState(params.task_id) };
}
