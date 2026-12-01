import { loadWorkbenchConfig } from "../config";
import { isOid } from "../git";
import { currentTaskCheckout } from "./checkout";
import { inspectPr, requiredChecksPending } from "./pr";
import type { TaskReader } from "./queries";
import { checkReadiness, requiresProductionCi } from "./readiness";
import { checkDeliveryDefinition, type ExactPlan } from "./ship-actions";
import { isRolloutEndpoint, type RunbookActions } from "./types";

export function hasProductionTag(root: string, tags: RunbookActions["tags"] = []) {
  return tags.length > 0 && loadWorkbenchConfig(root).guard.prod_tag_patterns
    .some(pattern => tags.some(({tag}) => new RegExp(pattern).test(tag)));
}

export function runbookTask(ledger: TaskReader, id: string, actions: RunbookActions) {
  const task = ledger.getTask(id);
  if (!task || task.status !== "OPEN") throw Error("Runbook requires an OPEN task: " + id);
  if (task.endpoint !== "prod" && hasProductionTag(ledger.workbenchRoot, actions.tags)) {
    throw Error("Production tags require endpoint prod; run forge ledger retarget " + Bun.$.escape(id) +
      " --endpoint prod --reason <text>");
  }
  return task;
}

export function checkRunbookReadiness(ledger: TaskReader, id: string, actions: RunbookActions, exact?: ExactPlan) {
  const task = runbookTask(ledger, id, actions);
  if (exact) checkDeliveryDefinition(ledger.workbenchRoot, exact);
  if (exact && exact.endpoint !== task.endpoint) {
    // Production may include a PR plan. A PR task can use an explicitly
    // registered rollout under a separate exact authorization.
    const prForProduction = task.endpoint === "prod" && exact.endpoint === "pr";
    const configuredRolloutFromPr = task.endpoint === "pr" && isRolloutEndpoint(exact.endpoint) &&
      exact.actions.some(action => action.kind === "stage");
    if (!prForProduction && !configuredRolloutFromPr)
      throw Error("Runbook endpoint " + exact.endpoint + " does not match task endpoint " + task.endpoint);
  }
  const attached = ledger.getTaskRepos(id);
  const namedRepos = new Set([...actions.tags, ...actions.prs].map(action => action.repo));
  const allRepos = !!exact || !namedRepos.size || !!actions.sql_files.length || !!actions.kubectl_commands.length;
  const repos = allRepos ? attached : attached.filter(row => namedRepos.has(row.repo));
  if (!repos.length) throw Error("Runbook requires an attached checkout");
  if (exact && exact.pins.length !== repos.length) throw Error("Runbook attachments changed during preflight");
  for (const repo of namedRepos) {
    if (attached.filter(row => row.repo === repo).length !== 1) throw Error("Runbook requires one attached branch for " + repo);
  }

  const missing: string[] = [];
  const checkouts = [];
  const prodCi = requiresProductionCi(ledger.workbenchRoot, exact?.endpoint ?? task.endpoint);
  for (const row of repos) {
    const checkout = currentTaskCheckout(ledger.workbenchRoot, row);
    const {dir, head} = checkout;
    const pin = exact?.pins.find(pin => pin.repo === row.repo && pin.branch === row.branch);
    if (exact && pin?.head !== head) throw Error("Runbook plan HEAD differs from the attached checkout for " + row.repo + ":" + row.branch);
    if (actions.tags.some(tag => tag.repo === row.repo && tag.sha !== head) ||
        actions.prs.some(pr => pr.repo === row.repo && pr.pin && (pr.pin.branch !== row.branch || pr.pin.head !== head)))
      throw Error("Runbook action HEAD or branch differs from the attached checkout for " + row.repo + ":" + row.branch);
    const pr = actions.prs.find(pr => pr.repo === row.repo);
    const mergeIndex = exact?.actions.findIndex(action => action.kind === "pr" && action.repo === row.repo) ?? -1;
    const hostedCi = exact ? exact.ci.some(action => action.repo === row.repo) &&
      (mergeIndex < 0 || exact.actions.slice(0, mergeIndex).every(action => action.kind === "pr")) : !!pr;
    const check = checkReadiness(ledger, {
      task_id: id, repo: row.repo, branch: row.branch, head_sha: head, checkoutDir: dir, checkEndpoint: false,
      requireDeploymentCi: prodCi && !hostedCi,
    }, false);
    missing.push(...check.missing.map(message => row.repo + ":" + row.branch + ": " + message));
    checkouts.push(checkout);
  }
  if (missing.length) throw Error("Runbook readiness has missing evidence:\n- " + missing.join("\n- "));
  return {endpoint: task.endpoint, depth: task.verification_depth, checkouts};
}

export function checkRunbookCi(
  actions: RunbookActions, snapshot: ReturnType<typeof checkRunbookReadiness>, exact?: ExactPlan,
) {
  const missing: string[] = [];
  for (const checkout of snapshot.checkouts) {
    const {dir, repo, branch, head} = checkout;
    const prs = actions.prs.filter(pr => pr.repo === repo);
    for (const pr of prs) {
      try {
        let url = exact?.ci.find(action => action.repo === repo && action.number === pr.number)?.url;
        if (!exact) {
          const data = inspectPr(dir, branch, String(pr.number), process.env, undefined, {bin: process.env.FORGE_GH_BIN, baseOid: true});
          if (data.headRefOid !== head || data.state !== "OPEN" || data.baseRefName !== "main" || !isOid(data.baseRefOid))
            throw Error("Expected open PR targeting main at the attached HEAD");
          url = data.url;
          pr.pin = { url: data.url, head, branch, base: data.baseRefName, base_oid: data.baseRefOid };
        }
        if (!url) throw Error("PR is missing from the exact plan");
        if (requiredChecksPending(dir, url, {allowEmptyForBranch: exact ? undefined : branch}))
          throw Error("Required CI checks pending");
      } catch (error) {
        missing.push(repo + "#" + pr.number + ": " + (error as Error).message);
      }
    }
  }
  if (missing.length) throw Error("Runbook PR preflight failed:\n- " + missing.join("\n- "));
}
