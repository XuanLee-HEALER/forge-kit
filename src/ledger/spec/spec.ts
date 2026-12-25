import { specApprovalFacts, type ApprovalCheck } from "../base/approval-facts";
import { realpathSync } from "node:fs";
import { sha256Hex } from "../../shared/hash";
import { matchesGlob } from "../../shared/path";
import { loadTaskTechStack } from "../../workbench/instance";
import { postFreezeTests } from "./locked-test-membership";
import { scanLockedTests } from "./locked-tests";
import { assumptionsGateEnabled, readSpecAssumptions } from "./spec-assumptions";
import { checkRefreezeScope } from "./spec-amendment";
import { latestSpecConfirmation, specConfirmGateEnabled } from "./spec-confirmation";
import { readFreezeDocuments, readInitialSsot } from "./spec-documents";
import {
  effectiveTestBaseline,
  lockedTestCoverage,
  readFrozenPayload,
  nextReviewFloors,
  uniformReviewFloors,
} from "./spec-state";
import { readTechStackSection, resolveTechStackChecks } from "./tech-stack";
import { appendEventInTx, withImmediateTx } from "../base/transactions";
import type {
  EventRecord,
  LedgerReader,
  SpecConfirmedEvent,
  SpecConfirmedPayload,
  SpecFrozenPayload,
  TaskSpecState,
} from "../base/types";

/** Record the exact SSOT approved by an operator's root-session prompt before first freeze. */
export function confirmSpecFromPrompt(
  ledger: LedgerReader,
  taskId: string,
  sessionId: string,
  check?: ApprovalCheck,
): SpecConfirmedEvent {
  if (!sessionId.trim()) throw new Error("Spec confirmation requires a root session");
  return withImmediateTx(ledger.db, () => {
    const task = ledger.getTask(taskId);
    if (!task) throw new Error(`Task not found: ${taskId}`);
    if (
      task.status !== "OPEN" ||
      task.verification_depth === "targeted" ||
      ledger.getSpecState(taskId).freeze_seq !== null
    ) {
      throw new Error(`Spec confirmation requires an OPEN, unfrozen full task: ${taskId}`);
    }

    const { relDir, docPath, bytes } = readInitialSsot(ledger, taskId);
    if (assumptionsGateEnabled(ledger, taskId)) readSpecAssumptions(bytes, docPath);
    const docSha256 = sha256Hex(bytes);
    if (check) {
      const confirmation = latestSpecConfirmation(ledger, taskId)?.payload;
      if (
        confirmation?.doc_sha256 === docSha256 &&
        confirmation.doc_path === docPath &&
        confirmation.spec_dir === relDir
      )
        throw new Error("Native spec confirmation is no longer pending");
      check("spec", specApprovalFacts(task, docPath, relDir, docSha256), ledger.db);
    }
    const identity = {
      event_type: "SPEC_CONFIRMED",
      actor: "human",
      session_id: sessionId,
    } as const;
    const event = appendEventInTx(ledger.db, {
      ...identity,
      task_id: taskId,
      payload: {
        spec_dir: relDir,
        doc_key: "ssot",
        doc_path: docPath,
        doc_sha256: docSha256,
      } satisfies SpecConfirmedPayload,
    });
    return { ...event, ...identity };
  });
}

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

    const taskRepos = ledger.getTaskRepos(params.task_id);
    const activeRepos = new Set(taskRepos.map((r) => r.repo));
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
    const snapshot = scanLockedTests(ledger, params.task_id, lockedGlobs, {
      amendedSnapshot: testsUnlocked,
      priorLock: { globs: prevSpec.locked_test_globs, files: prevSpec.locked_test_files },
    });
    if (priorFrozen) {
      const priorRepos = Object.keys(priorFrozen.locked_test_revisions ?? {}).sort(
        (a, b) => b.length - a.length,
      );
      for (const [key, hash] of Object.entries(priorFrozen.locked_test_files ?? {})) {
        const owner = priorRepos.find((repo) => key.startsWith(repo + "/"));
        const slash = owner?.length ?? key.indexOf("/");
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
      for (const scope of lockedTestCoverage(ledger, params.task_id)) {
        if (!activeRepos.has(scope.repo) && !testsUnlocked) snapshot.coverage.push(scope);
      }
      for (const [repo, refs] of Object.entries(priorFrozen.locked_test_revisions ?? {}))
        if (!activeRepos.has(repo)) snapshot.revisions[repo] = refs;
      for (const [key, entries] of Object.entries(priorFrozen.locked_gitlinks ?? {})) {
        if (!activeRepos.has(JSON.parse(key)[0])) snapshot.gitlinks[key] = entries;
      }
    }
    const reposByPrefix = [...activeRepos].sort((a, b) => b.length - a.length);
    const ownerOf = (key: string) => reposByPrefix.find((repo) => key.startsWith(repo + "/"));
    for (const glob of lockedGlobs) {
      if (
        !/[*?]/.test(glob) &&
        !Object.keys(snapshot.files).some((key) =>
          matchesGlob(key.slice((ownerOf(key)?.length ?? key.indexOf("/")) + 1), glob),
        )
      ) {
        throw new Error("Cannot freeze requested test path: " + glob);
      }
    }
    if (snapshot.drift.length)
      throw new Error("冻结测试文件与 Git HEAD 不一致或不是普通文件: " + snapshot.drift.join(", "));
    if (prevSpec.locked_test_globs.length && !testsUnlocked) {
      // Compare the captured values again before replacing the old lock, then require a
      // committed object for every newly captured member of an already locked glob.
      const baseline = effectiveTestBaseline(ledger, params.task_id);
      const coverage = lockedTestCoverage(ledger, params.task_id);
      const attachments = new Map<string, number>();
      for (const { repo } of taskRepos) attachments.set(repo, (attachments.get(repo) ?? 0) + 1);
      const proofs = new Map<string, ((path: string) => boolean)[]>();
      for (const current of snapshot.coverage) {
        const prior = coverage.find(
          (scope) =>
            scope.repo === current.repo &&
            scope.branch === current.branch &&
            scope.checkout_sha256 === current.checkout_sha256,
        );
        const paths = proofs.get(current.repo) ?? [];
        paths.push(postFreezeTests(prior, prevSpec.locked_test_files, prevSpec.locked_test_globs));
        proofs.set(current.repo, paths);
      }
      for (const key of new Set([
        ...Object.keys(prevSpec.locked_test_files),
        ...Object.keys(snapshot.files),
      ])) {
        const repo = ownerOf(key);
        if (!repo) continue;
        const rel = key.slice(repo.length + 1);
        if (!prevSpec.locked_test_globs.some((glob) => matchesGlob(rel, glob))) continue;
        const oldHash = prevSpec.locked_test_files[key];
        if (oldHash === undefined) {
          const repoProofs = proofs.get(repo) ?? [];
          const provenNew =
            repoProofs.length === attachments.get(repo) && repoProofs.every((prove) => prove(rel));
          if (!provenNew) throw new Error("冻结测试文件发生漂移: " + key);
          continue;
        }
        const oldMode = baseline?.modes?.[key];
        const oldOid = baseline?.tracked[key];
        if (
          oldHash !== snapshot.files[key] ||
          (oldMode && oldMode !== snapshot.modes[key]) ||
          (oldOid && oldOid !== snapshot.tracked[key])
        ) {
          throw new Error("冻结测试文件发生漂移: " + key);
        }
      }
    }
    const assumptions =
      assumptionsDocument && assumptionsBytes
        ? readSpecAssumptions(assumptionsBytes, files[assumptionsDocument])
        : null;
    if (
      prevSpec.freeze_seq === null &&
      !lightweight &&
      task.verification_depth !== "targeted" &&
      specConfirmGateEnabled(ledger, params.task_id)
    ) {
      const confirmation = latestSpecConfirmation(ledger, params.task_id)?.payload;
      if (
        confirmation?.spec_dir !== relDir ||
        confirmation.doc_path !== files.ssot ||
        confirmation.doc_sha256 !== hashes.ssot
      ) {
        throw new Error(
          `当前 ${files.ssot} 需要操作者确认。请向操作者展示 SSOT 或本次改动，等待其在主会话聊天框单独发送一行「确认规格 ${params.task_id}」或「confirm spec ${params.task_id}」。`,
        );
      }
    }
    const last = ledger.db
      .query<{ seq: number }, [string]>("SELECT seq FROM events WHERE task_id=? ORDER BY seq DESC LIMIT 1")
      .get(params.task_id);
    const seq = (last?.seq ?? 0) + 1;
    const payload: SpecFrozenPayload = {
      review_floor_seq:
        prevSpec.freeze_seq === null
          ? uniformReviewFloors(seq)
          : nextReviewFloors(prevSpec.review_floor_seq, prevSpec.amend_scopes, seq),
      ...(documents.addendumBytes && { addendum_bytes: documents.addendumBytes.length }),
      ...(specsOnly && { specs_only: true }),
      ...(assumptions && { assumptions }),
      ...(techStackChecks && { tech_stack_checks: techStackChecks }),
      ...(lightweight && stackSection && { tech_stack_scope_outside_sha256: stackSection.outsideSha256 }),
      spec_dir: relDir,
      files,
      hashes,
      locked_test_globs: lockedGlobs,
      locked_test_coverage: snapshot.coverage,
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
