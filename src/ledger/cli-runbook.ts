import { parseArgs } from "node:util";
import type { AfterMergeTagInput } from "./runbook-ordinary";
import type { Ledger } from "./store";
import type { RunbookPrAction, RunbookSqlFileAction, RunbookStatus, RunbookTagAction } from "./types";

export const runbookUsage = `Usage: forge ledger runbook <create|show|list|complete|revoke>
  create --title <text> [--id rb-xxxx] [--task <id> ...] <actions>
    Ordinary runbook actions may repeat. Register at least one of:
      --pr <repo>:<number>  --tag <repo>:<tag>:<40-character SHA>
      --tag <repo>:<tag>:after-merge  --sql <host>:<path>  --kubectl "<command>"
    Repeat --task for a single approval covering multiple tasks and PRs. Each linked task must be OPEN.
    Each linked PR must target main and match its verified attached branch and HEAD with required CI satisfied.
    Production tags require endpoint prod for their associated tasks.
    An after-merge tag requires a linked open PR in the same repo. The runbook locks origin/main and each PR's change range.
    After merging, verify the live origin/main commit. Create the local tag at that commit with
    git tag <tag> <verified-commit>, then independently run git push origin refs/tags/<tag>.
    Restore missing Git objects and retry. If the change range drifted, register and approve a new runbook.

  create --exact --task <id> --title <text> [--id rb-xxxx] <actions>
    An exact plan requires exactly one --task. Only exact plans accept --stage and --push.
    Use --pr <repo>:<number> for each attached repo when merging to main and repeat --stage <id> in configured order.
    Use configured stages for Kubernetes. Production plans may also register fixed-SHA --tag and --sql actions.
    For the configured push endpoint, use --push <repo>:<branch> for each attachment, without PR, tag, SQL or stage actions.
  show     <runbook_id>
  list     [--status <PENDING|APPROVED|COMPLETED|REVOKED>]
  complete <runbook_id>
  revoke   <runbook_id>
The user approves in the main session with the standalone reply "批准 <runbook_id>" or "approve <runbook_id>".`;

export const runbookCommands = {
  runbook(ledger, rest) {
    const sub = rest[0];
    if (!sub || rest.includes("--help") || rest.includes("-h")) {
      console.log(runbookUsage);
      return;
    }
    if (sub === "create") {
      const { values } = parseArgs({
        args: rest.slice(1),
        options: {
          id: { type: "string" },
          task: { type: "string", multiple: true },
          title: { type: "string" },
          tag: { type: "string", multiple: true },
          pr: { type: "string", multiple: true },
          sql: { type: "string", multiple: true },
          kubectl: { type: "string", multiple: true },
          exact: { type: "boolean" },
          stage: { type: "string", multiple: true },
          push: { type: "string", multiple: true },
        },
      });
      if (!values.title) throw new Error("Usage: forge ledger runbook create --title <text> ...");
      const tags: RunbookTagAction[] = [];
      const deferred: AfterMergeTagInput[] = [];
      for (const spec of values.tag ?? []) {
        const parts = spec.split(":");
        if (parts.length !== 3) {
          throw new Error(`Invalid --tag "${spec}" (expected <repo>:<tag>:<sha|after-merge>)`);
        }
        const [repo, tag, sha] = parts;
        if (sha === "after-merge") deferred.push({repo, tag});
        else tags.push({repo, tag, sha});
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
      if (values.exact && values.task?.length !== 1) throw Error("--exact requires exactly one --task <id>");
      if ((values.stage || values.push) && !values.exact) throw Error("--stage and --push require --exact --task <id>");
      if (values.exact && values.kubectl?.length) throw Error("Register exact Kubernetes operations via --stage <id>");
      const rec = ledger.createRunbook({
        runbook_id: values.id,
        task_ids: values.task,
        after_merge_tags: deferred,
        ...(values.exact && {exact_stages: values.stage ?? [],exact_push:values.push ?? []}),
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
    } else if (sub === "show") {
      const id = rest[1];
      if (!id) throw new Error("Usage: forge ledger runbook show <runbook_id>");
      const rec = ledger.getRunbook(id);
      if (!rec) throw new Error(`Runbook not found: ${id}`);
      console.log(JSON.stringify({ ...rec, actions: JSON.parse(rec.actions_json) }, null, 2));
    } else if (sub === "list") {
      const { values } = parseArgs({
        args: rest.slice(1),
        options: { status: { type: "string" } },
      });
      const list = ledger.listRunbooks(values.status as RunbookStatus | undefined);
      console.log(
        JSON.stringify(
          list.map((r) => ({ ...r, actions: JSON.parse(r.actions_json) })),
          null,
          2,
        ),
      );
    } else if (sub === "complete") {
      const id = rest[1];
      if (!id) throw new Error("Usage: forge ledger runbook complete <runbook_id>");
      console.log(JSON.stringify(ledger.completeRunbook(id), null, 2));
    } else if (sub === "revoke") {
      const id = rest[1];
      if (!id) throw new Error("Usage: forge ledger runbook revoke <runbook_id>");
      console.log(JSON.stringify(ledger.revokeRunbook(id), null, 2));
    } else {
      throw new Error(`Unknown forge ledger runbook subcommand: ${sub}`);
    }
  },
} satisfies Record<string, (ledger: Ledger, rest: string[]) => void>;
