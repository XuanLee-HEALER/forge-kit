import { lifecycleSession } from "../../ledger/base/session";
import { installedInstance } from "../../workflow/workflow-config";
import type { Ledger } from "../../ledger/store";
import { retargetTask } from "../../ledger/task-lifecycle/tasks";
import type { DeliveryEndpoint, SpecAmendScope, VerificationDepth } from "../../ledger/base/types";
import { specStatus } from "./command-context";

export const taskCommands = {
  open(
    ledger: Ledger,
    values: {
      sessionId?: string;
      id?: string;
      parent?: string;
      title?: string;
      endpoint?: string;
      depth: string;
      repo?: string;
      branch?: string;
      worktree?: string;
      base?: string;
      head?: string;
      actor: string;
    },
  ) {
    if (!values.id || !values.title) {
      throw new Error("--id and --title are required");
    }
    const res = ledger.openTask({
      task_id: values.id,
      parent_task_id: values.parent,
      title: values.title,
      endpoint: values.endpoint ?? installedInstance(ledger.workbenchRoot)?.delivery.value.endpoint ?? "pr",
      depth: values.depth as VerificationDepth,
      repo: values.repo,
      branch: values.branch,
      worktree: values.worktree,
      base_sha: values.base,
      head_sha: values.head,
      actor: values.actor,
      session_id: lifecycleSession(values.sessionId),
    });
    console.log(JSON.stringify(res.task, null, 2));
  },

  attach(
    ledger: Ledger,
    task_id: string | undefined,
    values: {
      repo?: string;
      branch?: string;
      worktree?: string;
      base?: string;
      head?: string;
      actor: string;
    },
  ) {
    if (!task_id || !values.repo || !values.branch) {
      throw new Error("Usage: forge ledger attach <task_id> --repo <r> --branch <b>");
    }
    const ev = ledger.attachRepo({
      task_id,
      repo: values.repo,
      branch: values.branch,
      worktree: values.worktree,
      base_sha: values.base,
      head_sha: values.head,
      actor: values.actor,
    });
    console.log(JSON.stringify(ev, null, 2));
  },

  detach(
    ledger: Ledger,
    task_id: string | undefined,
    values: {
      repo?: string;
      branch?: string;
      reason?: string;
      actor: string;
    },
  ) {
    if (!task_id || !values.repo || !values.branch) {
      throw new Error("Usage: forge ledger detach <task_id> --repo <r> --branch <b> [--reason <text>]");
    }
    const ev = ledger.detachRepo({
      task_id,
      repo: values.repo,
      branch: values.branch,
      reason: values.reason,
      actor: values.actor,
    });
    console.log(JSON.stringify(ev, null, 2));
  },

  reopen(
    ledger: Ledger,
    task_id: string | undefined,
    values: {
      sessionId?: string;
      endpoint?: string;
      depth?: string;
      reason?: string;
      actor: string;
    },
  ) {
    if (!task_id) {
      throw new Error(
        "Usage: forge ledger reopen <task_id> [--endpoint <ep>] [--depth <d>] [--reason <text>]",
      );
    }
    const res = ledger.reopenTask({
      task_id,
      endpoint: values.endpoint as DeliveryEndpoint | undefined,
      depth: values.depth as VerificationDepth | undefined,
      reason: values.reason,
      actor: values.actor,
      session_id: lifecycleSession(values.sessionId),
    });
    console.log(JSON.stringify(res, null, 2));
  },

  "set-endpoint"(
    ledger: Ledger,
    task_id: string | undefined,
    values: {
      endpoint?: string;
      reason?: string;
      actor: string;
    },
  ) {
    if (!task_id || values.endpoint === undefined) {
      throw new Error("Usage: forge ledger set-endpoint <task_id> --endpoint <ep> [--reason <text>]");
    }
    const res = ledger.updateEndpoint({
      task_id,
      endpoint: values.endpoint as DeliveryEndpoint,
      reason: values.reason,
      actor: values.actor,
    });
    console.log(JSON.stringify(res, null, 2));
  },

  retarget(
    ledger: Ledger,
    task_id: string | undefined,
    values: {
      endpoint?: string;
      depth?: string;
      reason?: string;
      actor?: string;
      sessionId?: string;
    },
  ) {
    if (!task_id || !values.endpoint || !values.reason)
      throw new Error(
        "Usage: forge ledger retarget <task_id> --endpoint <local|pr|fat|prod> [--depth <targeted|full>] --reason <text>",
      );
    console.log(
      JSON.stringify(
        retargetTask(ledger, {
          task_id,
          endpoint: values.endpoint,
          depth: values.depth,
          reason: values.reason,
          actor: values.actor,
          session_id: lifecycleSession(values.sessionId),
        }),
        null,
        2,
      ),
    );
  },

  freeze(
    ledger: Ledger,
    task_id: string | undefined,
    values: {
      specDir?: string;
      lockTests?: string[];
      actor: string;
    },
  ) {
    if (!task_id) {
      throw new Error("Usage: forge ledger freeze <task_id> [--spec-dir <dir>] [--lock-tests <glob>]...");
    }
    const res = ledger.freezeSpec({
      task_id,
      spec_dir: values.specDir,
      locked_test_globs: values.lockTests,
      session_id: lifecycleSession(),
      actor: values.actor,
    });
    console.log(JSON.stringify(res, null, 2));
  },

  amend(
    ledger: Ledger,
    task_id: string | undefined,
    values: { scope?: string; reason?: string; repo?: string[]; specDir?: string; actor: string },
  ) {
    if (!task_id || !values.scope || !values.reason) {
      throw new Error(
        "Usage: forge ledger amend <task_id> --scope <requirement|invariant|tech_spec|test_spec|addendum> --reason <text> [--repo <repo>]... [--spec-dir <dir>]",
      );
    }
    const res = ledger.amendSpec({
      task_id,
      scope: values.scope as SpecAmendScope,
      repos: values.repo,
      spec_dir: values.specDir,
      session_id: lifecycleSession(),
      reason: values.reason,
      actor: values.actor,
    });
    console.log(JSON.stringify(res, null, 2));
  },

  "spec-status"(ledger: Ledger, task_id: string | undefined) {
    if (!task_id) throw new Error("Usage: forge ledger spec-status <task_id>");
    const task = ledger.getTask(task_id);
    if (!task) throw new Error(`Task not found: ${task_id}`);
    console.log(JSON.stringify(specStatus(ledger.getSpecState(task_id)), null, 2));
  },
};
