import { sha256Hex } from "../../shared/hash";
import { realpathSync } from "node:fs";
import { canonicalRepoPath } from "../../workbench/config";
import { type readFreezeDocuments, resolveSpecDirectory } from "./spec-documents";
import { getSpecState, unrecordedReviewAliases, VALID_SPEC_AMEND_SCOPES } from "./spec-state";
import { withSpecReadScope } from "./spec-read-scope";
import type { readTechStackSection } from "./tech-stack";
import { appendEventInTx, withImmediateTx } from "../base/transactions";
import {
  usesV05,
  type EventRecord,
  type LedgerReader,
  type SpecAmendedPayload,
  type SpecAmendScope,
  type SpecFrozenPayload,
  type TaskSpecState,
} from "../base/types";

/** Evidence invalidated by each amendment scope in the current workflow. */
export const SPEC_AMEND_STALE_MAP: Record<SpecAmendScope, string[]> = {
  requirement: ["ssot", "tech_spec", "test_spec", "lint", "test", "review"],
  invariant: ["tech_spec", "test_spec", "lint", "test", "review"],
  tech_spec: ["lint", "test", "review"],
  test_spec: ["test"],
  addendum: ["lint", "test"],
};

/** Enforce the recorded amendment scopes before a new snapshot can replace a frozen one. */
export function checkRefreezeScope(
  prevSpec: TaskSpecState,
  params: { task_id: string; locked_test_globs?: string[] },
  { relDir, lightweight, files, hashes, addendumBytes }: ReturnType<typeof readFreezeDocuments>,
  stackSection: ReturnType<typeof readTechStackSection> | null,
  priorFrozen: Partial<SpecFrozenPayload> | null,
  lockedGlobs: string[],
) {
  const addendumScope = prevSpec.amend_scopes.includes("addendum");
  if (prevSpec.files?.addendum) {
    const length = priorFrozen?.addendum_bytes;
    if (
      !addendumBytes ||
      length === undefined ||
      addendumBytes.length < length ||
      sha256Hex(addendumBytes.subarray(0, length)) !== prevSpec.hashes?.addendum
    ) {
      throw new Error("Cannot re-freeze: addendum.md must preserve all previously frozen bytes");
    }
    const appended = addendumBytes.subarray(length).toString("utf8");
    if (
      appended &&
      (!addendumScope ||
        !/^\s*(?:#{1,6}\s+|[-*+]\s+|\d+\.\s+)\S/.test(appended) ||
        !(/[\r\n]/.test(appended.slice(0, 1)) || addendumBytes[length - 1] === 10))
    ) {
      throw new Error("addendum.md additions require addendum scope and a new Markdown entry");
    }
  } else if (addendumBytes && !/^\s*(?:#{1,6}\s+|[-*+]\s+|\d+\.\s+)\S/.test(addendumBytes.toString("utf8"))) {
    throw new Error("addendum.md must contain a Markdown entry");
  }
  if (prevSpec.state === "FROZEN") {
    if (prevSpec.spec_dir && relDir !== prevSpec.spec_dir) {
      throw new Error(
        `Cannot change spec_dir from ${prevSpec.spec_dir} to ${relDir} while spec is FROZEN; run \`forge ledger amend ${params.task_id} --scope requirement --reason "..."\` first`,
      );
    }
    const changedDocs: string[] = [];
    for (const key of Object.keys(files)) {
      if (prevSpec.hashes && hashes[key] !== prevSpec.hashes[key]) {
        changedDocs.push(files[key]);
      }
    }
    if (changedDocs.length > 0) {
      throw new Error(
        `Cannot re-freeze drifted spec document(s) (${changedDocs.join(", ")}) without an explicit amendment; restore files or run \`forge ledger amend ${params.task_id} --scope ... --reason "..."\` first`,
      );
    }
    if (params.locked_test_globs !== undefined) {
      const dropped = prevSpec.locked_test_globs.filter((g) => !lockedGlobs.includes(g));
      if (dropped.length > 0) {
        throw new Error(
          `Cannot remove locked test glob(s) (${dropped.join(", ")}) while spec is FROZEN; run \`forge ledger amend ${params.task_id} --scope test_spec --reason "..."\` first`,
        );
      }
    }
  } else if (prevSpec.state === "AMENDED") {
    const scopes = new Set<SpecAmendScope>(prevSpec.amend_scopes);
    const allowSsot = scopes.has("requirement") || scopes.has("invariant");
    const allowTech = allowSsot || scopes.has("tech_spec") || addendumScope;
    const allowTest = allowSsot || scopes.has("test_spec") || addendumScope;
    if (!allowSsot && prevSpec.spec_dir && relDir !== prevSpec.spec_dir) {
      throw new Error(
        `Cannot change spec_dir from ${prevSpec.spec_dir} to ${relDir} outside requirement/invariant amend scope`,
      );
    }
    const unauthorizedDocs: string[] = [];
    const scopeDoc = lightweight ? "scope" : "ssot";
    const allowScopeTechEdit =
      lightweight &&
      scopes.has("tech_spec") &&
      stackSection !== null &&
      stackSection.outsideSha256 === priorFrozen?.tech_stack_scope_outside_sha256;
    if (
      !allowSsot &&
      !allowScopeTechEdit &&
      prevSpec.hashes &&
      hashes[scopeDoc] !== prevSpec.hashes[scopeDoc]
    ) {
      unauthorizedDocs.push(files[scopeDoc]);
    }
    if (!allowTech && prevSpec.hashes && hashes.tech_spec !== prevSpec.hashes.tech_spec) {
      unauthorizedDocs.push(files.tech_spec);
    }
    if (!allowTest && prevSpec.hashes && hashes.test_spec !== prevSpec.hashes.test_spec) {
      unauthorizedDocs.push(files.test_spec);
    }
    if (unauthorizedDocs.length > 0) {
      throw new Error(
        `Cannot re-freeze: out-of-scope spec document(s) changed (${unauthorizedDocs.join(", ")}) outside amend scope(s) [${[...scopes].join(", ")}]; restore them or add an authorizing \`forge ledger amend\``,
      );
    }
    if (!scopes.has("test_spec") && !scopes.has("invariant") && params.locked_test_globs !== undefined) {
      const dropped = prevSpec.locked_test_globs.filter((g) => !lockedGlobs.includes(g));
      if (dropped.length > 0) {
        throw new Error(
          `Cannot remove locked test glob(s) (${dropped.join(", ")}) outside test_spec/invariant amend scope`,
        );
      }
    }
  }
}

/** Record an authorized amendment for an open task and return its updated spec state. */
export function amendSpec(
  ledger: LedgerReader,
  params: {
    task_id: string;
    scope: SpecAmendScope;
    reason: string;
    repos?: string[];
    spec_dir?: string;
    actor?: string;
    session_id?: string | null;
  },
): { event: EventRecord; spec: TaskSpecState } {
  if (!VALID_SPEC_AMEND_SCOPES.has(params.scope)) {
    throw new Error(
      `Invalid amend scope: ${params.scope}. Must be one of: requirement, invariant, tech_spec, test_spec, addendum`,
    );
  }
  if (!params.reason?.trim()) {
    throw new Error("forge ledger amend requires a non-empty --reason");
  }

  const prepare = () => {
    const task = ledger.getTask(params.task_id);
    if (!task) throw new Error(`Task not found: ${params.task_id}`);
    if (task.status !== "OPEN") {
      throw new Error(`Cannot amend spec on ${task.status} task ${params.task_id}`);
    }
    const cur = getSpecState(ledger, params.task_id, { metadataOnly: true });
    if (cur.state === "NONE") {
      throw new Error(
        `Task ${params.task_id} has no frozen spec yet; run forge ledger freeze ${params.task_id} first`,
      );
    }

    if (params.scope === "addendum" && cur.files?.scope)
      throw new Error("addendum scope requires a full specification");
    let repos: string[] | undefined;
    let aliases: SpecAmendedPayload["review_repo_aliases"];
    if (params.repos !== undefined) {
      if (!Array.isArray(params.repos) || params.repos.length === 0)
        throw new Error("forge ledger amend requires at least one repository when --repo is supplied");
      const attached = new Set(ledger.getTaskRepos(params.task_id).map((item) => item.repo));
      const selected = new Set<string>();
      for (const repo of params.repos) {
        if (typeof repo !== "string" || !repo.trim() || repo.includes("\0"))
          throw new Error("Invalid amendment repository");
        const canonical = canonicalRepoPath(ledger.workbenchRoot, repo);
        if (!attached.has(canonical))
          throw new Error("Amendment repository is not attached to task: " + repo);
        selected.add(canonical);
      }
      repos = [...selected].sort();
      aliases = unrecordedReviewAliases(ledger, params.task_id, selected);
    }
    let specDir: string | undefined;
    if (params.spec_dir !== undefined) {
      if (!cur.files?.ssot || (params.scope !== "requirement" && params.scope !== "invariant"))
        throw new Error(
          "--spec-dir requires a frozen full specification and requirement/invariant amendment",
        );
      if (typeof params.spec_dir !== "string" || !params.spec_dir.trim() || params.spec_dir.includes("\0"))
        throw new Error("Invalid amendment specification directory");
      specDir = resolveSpecDirectory(realpathSync(ledger.workbenchRoot), params.spec_dir).relDir;
    }
    return {
      scope: params.scope,
      reason: params.reason.trim(),
      ...(repos !== undefined && { repos }),
      ...(aliases?.length && { review_repo_aliases: aliases }),
      ...(specDir !== undefined && { spec_dir: specDir }),
      stale_stages: usesV05(ledger, params.task_id)
        ? [...SPEC_AMEND_STALE_MAP[params.scope]]
        : [...SPEC_AMEND_STALE_MAP[params.scope], "fat"],
    } satisfies SpecAmendedPayload;
  };
  const ev = withImmediateTx(ledger.db, () => {
    const payload = withSpecReadScope(prepare);
    return appendEventInTx(ledger.db, {
      task_id: params.task_id,
      event_type: "SPEC_AMENDED",
      actor: params.actor ?? "agent",
      session_id: params.session_id,
      payload: payload as unknown as Record<string, unknown>,
    });
  });

  return { event: ev, spec: ledger.getSpecState(params.task_id) };
}
