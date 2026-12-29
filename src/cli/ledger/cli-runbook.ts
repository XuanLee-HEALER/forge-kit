import { notifyRex } from "../../rex/notify";
import type { AfterMergeTagInput } from "../../ledger/delivery/runbook-ordinary";
import type { Ledger } from "../../ledger/store";
import type {
  RunbookPrAction,
  RunbookSqlFileAction,
  RunbookStatus,
  RunbookTagAction,
} from "../../ledger/base/types";

export function createRunbookCli(
  ledger: Ledger,
  values: {
    id?: string;
    task?: string[];
    repo?: string[];
    title?: string;
    tag?: string[];
    pr?: string[];
    sql?: string[];
    kubectl?: string[];
    exact?: boolean;
    stage?: string[];
    push?: string[];
  },
) {
  if (!values.title) throw new Error("Usage: forge ledger runbook create --title <text> ...");
  const tags: RunbookTagAction[] = [];
  const deferred: AfterMergeTagInput[] = [];
  for (const spec of values.tag ?? []) {
    const parts = spec.split(":");
    if (parts.length !== 3) {
      throw new Error(`Invalid --tag "${spec}" (expected <repo>:<tag>:<sha|after-merge>)`);
    }
    const [repo, tag, sha] = parts;
    if (sha === "after-merge") deferred.push({ repo, tag });
    else tags.push({ repo, tag, sha });
  }
  const prs: RunbookPrAction[] = (values.pr ?? []).map((spec) => {
    const idx = spec.lastIndexOf(":");
    if (idx <= 0) {
      throw new Error(`Invalid --pr "${spec}" (expected <repo>:<number>)`);
    }
    return { repo: spec.slice(0, idx), number: Number(spec.slice(idx + 1).replace(/^#/, "")) };
  });
  const sql_files: RunbookSqlFileAction[] = (values.sql ?? []).map((spec) => {
    const idx = spec.indexOf(":");
    if (idx <= 0) {
      throw new Error(`Invalid --sql "${spec}" (expected <host>:<path>)`);
    }
    return { host: spec.slice(0, idx), path: spec.slice(idx + 1), sha256: "" };
  });
  if (values.exact && values.task?.length !== 1) throw new Error("--exact requires exactly one --task <id>");
  if ((values.stage || values.push) && !values.exact)
    throw new Error("--stage and --push require --exact --task <id>");
  if (values.exact && values.kubectl?.length)
    throw new Error("Register exact Kubernetes operations via --stage <id>");
  const rec = ledger.createRunbook({
    runbook_id: values.id,
    task_ids: values.task,
    repos: values.repo,
    after_merge_tags: deferred,
    ...(values.exact && { exact_stages: values.stage ?? [], exact_push: values.push ?? [] }),
    title: values.title,
    actions: {
      tags,
      prs,
      sql_files,
      kubectl_commands: values.kubectl ?? [],
    },
  });
  console.log(
    JSON.stringify(
      {
        ...rec,
        actions: JSON.parse(rec.actions_json),
        approval_prompt_hint: `请用户确认后回复：批准 ${rec.runbook_id}`,
      },
      null,
      2,
    ),
  );
  notifyRex("blocked", "permission");
}

export function showRunbookCli(ledger: Ledger, id: string | undefined) {
  if (!id) throw new Error("Usage: forge ledger runbook show <runbook_id>");
  const rec = ledger.getRunbook(id);
  if (!rec) throw new Error(`Runbook not found: ${id}`);
  console.log(JSON.stringify({ ...rec, actions: JSON.parse(rec.actions_json) }, null, 2));
}

export function listRunbooksCli(ledger: Ledger, values: { status?: string }) {
  const list = ledger.listRunbooks(values.status as RunbookStatus | undefined);
  console.log(
    JSON.stringify(
      list.map((r) => ({ ...r, actions: JSON.parse(r.actions_json) })),
      null,
      2,
    ),
  );
}

export function completeRunbookCli(ledger: Ledger, id: string | undefined) {
  if (!id) throw new Error("Usage: forge ledger runbook complete <runbook_id>");
  console.log(JSON.stringify(ledger.completeRunbook(id), null, 2));
}

export function revokeRunbookCli(ledger: Ledger, id: string | undefined) {
  if (!id) throw new Error("Usage: forge ledger runbook revoke <runbook_id>");
  console.log(JSON.stringify(ledger.revokeRunbook(id), null, 2));
}
