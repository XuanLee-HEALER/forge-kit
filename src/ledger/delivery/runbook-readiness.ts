import { loadWorkbenchConfig } from "../../workbench/config";
import { currentTaskCheckout } from "../task-checkout/checkout";
import { requiredChecksPending } from "../delivery-plan/pr";
import type { TaskReader } from "../task-queries/queries";
import { checkReadiness, requiresProductionCi } from "../readiness/readiness";
import { checkDeliveryDefinition, type ExactPlan } from "../delivery-plan/ship-actions";
import { isRolloutEndpoint, type RunbookActions } from "../base/types";

export function hasProductionTag(root: string, tags: { tag: string }[] = []) {
  return (
    tags.length > 0 &&
    loadWorkbenchConfig(root).guard.prod_tag_patterns.some((pattern) =>
      tags.some(({ tag }) => new RegExp(pattern).test(tag)),
    )
  );
}

export function runbookTask(ledger: TaskReader, id: string, tags?: RunbookActions["tags"]) {
  const task = ledger.getTask(id);
  if (!task || task.status !== "OPEN") throw new Error("Runbook requires an OPEN task: " + id);
  if (task.endpoint !== "prod" && hasProductionTag(ledger.workbenchRoot, tags)) {
    throw new Error(
      "Production tags require endpoint prod; run forge ledger retarget " +
        Bun.$.escape(id) +
        " --endpoint prod --reason <text>",
    );
  }
  return task;
}

export function checkExactRunbookReadiness(
  ledger: TaskReader,
  id: string,
  actions: RunbookActions,
  exact: ExactPlan,
) {
  const task = runbookTask(ledger, id, actions.tags);
  checkDeliveryDefinition(ledger.workbenchRoot, exact);
  if (exact.endpoint !== task.endpoint) {
    // Production may include a PR plan. A PR task can use an explicitly
    // registered rollout under a separate exact authorization.
    const prForProduction = task.endpoint === "prod" && exact.endpoint === "pr";
    const configuredRolloutFromPr =
      task.endpoint === "pr" &&
      isRolloutEndpoint(exact.endpoint) &&
      exact.actions.some((action) => action.kind === "stage");
    if (!prForProduction && !configuredRolloutFromPr)
      throw new Error(
        "Runbook endpoint " + exact.endpoint + " does not match task endpoint " + task.endpoint,
      );
  }
  const repos = ledger.getTaskRepos(id);
  const namedRepos = new Set([...actions.tags, ...actions.prs].map((action) => action.repo));
  if (!repos.length) throw new Error("Runbook requires an attached checkout");
  if (exact.pins.length !== repos.length) throw new Error("Runbook attachments changed during preflight");
  for (const repo of namedRepos) {
    if (repos.filter((row) => row.repo === repo).length !== 1)
      throw new Error("Runbook requires one attached branch for " + repo);
  }

  const missing: string[] = [];
  const checkouts = [];
  const prodCi = requiresProductionCi(ledger.workbenchRoot, exact.endpoint);
  for (const row of repos) {
    const checkout = currentTaskCheckout(ledger.workbenchRoot, row);
    const { dir, head } = checkout;
    const pin = exact.pins.find((pin) => pin.repo === row.repo && pin.branch === row.branch);
    if (pin?.head !== head)
      throw new Error(
        "Runbook plan HEAD differs from the attached checkout for " + row.repo + ":" + row.branch,
      );
    if (
      actions.tags.some((tag) => tag.repo === row.repo && tag.sha !== head) ||
      actions.prs.some(
        (pr) => pr.repo === row.repo && pr.pin && (pr.pin.branch !== row.branch || pr.pin.head !== head),
      )
    )
      throw new Error(
        "Runbook action HEAD or branch differs from the attached checkout for " + row.repo + ":" + row.branch,
      );
    const mergeIndex = exact.actions.findIndex((action) => action.kind === "pr" && action.repo === row.repo);
    const hostedCi =
      exact.ci.some((action) => action.repo === row.repo) &&
      (mergeIndex < 0 || exact.actions.slice(0, mergeIndex).every((action) => action.kind === "pr"));
    const check = checkReadiness(
      ledger,
      {
        task_id: id,
        repo: row.repo,
        branch: row.branch,
        head_sha: head,
        checkoutDir: dir,
        checkEndpoint: false,
        requireDeploymentCi: prodCi && !hostedCi,
      },
      false,
    );
    missing.push(...check.missing.map((message) => row.repo + ":" + row.branch + ": " + message));
    checkouts.push(checkout);
  }
  if (missing.length) throw new Error("Runbook readiness has missing evidence:\n- " + missing.join("\n- "));
  return { endpoint: task.endpoint, depth: task.verification_depth, checkouts };
}

export function checkExactRunbookCi(
  actions: RunbookActions,
  snapshot: ReturnType<typeof checkExactRunbookReadiness>,
  exact: ExactPlan,
) {
  const missing: string[] = [];
  for (const checkout of snapshot.checkouts) {
    const { dir, repo } = checkout;
    const prs = actions.prs.filter((pr) => pr.repo === repo);
    for (const pr of prs) {
      try {
        const url = exact.ci.find((action) => action.repo === repo && action.number === pr.number)?.url;
        if (!url) throw new Error("PR is missing from the exact plan");
        if (requiredChecksPending(dir, url)) throw new Error("Required CI checks pending");
      } catch (error) {
        missing.push(repo + "#" + pr.number + ": " + (error as Error).message);
      }
    }
  }
  if (missing.length) throw new Error("Runbook PR preflight failed:\n- " + missing.join("\n- "));
}
