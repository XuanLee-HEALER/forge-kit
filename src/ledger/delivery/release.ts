import { lifecycleSession } from "../session";
import { autoAudit } from "../../audit/archive/files";
import { requireChildDelivery } from "../absorb/child-delivery";
import { canonicalJson, isRolloutEndpoint, sha256String, usesV05, type ReleaseObserver } from "../types";
import { stagePin } from "./ship-actions";
import { observeStage } from "../../verify/execution/stage-observation";
import { installedInstance } from "../../workbench/workflow-config";
import { canonicalRepoPath } from "../../workbench/config";
import { randomBytes } from "node:crypto";
import { childCloseSnapshot } from "../absorb/child-closure";
import { requireResolvedChildren } from "../absorb/children";
import {
  currentHandoff,
  deploymentStages,
  availableHandoffs,
  detail,
  aggregate,
  invalidate,
  observe,
  inspect,
  releasePrActions,
  checkedActions,
  productionActions,
  requireActionReceipts,
} from "./release-inspection";
import type { Ledger } from "../store";
import { appendEventInTx, withImmediateTx } from "../transactions";
import { nowIso, type RunbookTagAction, type TaskRecord } from "../types";

export function createRelease(
  ledger: Ledger,
  values: {
    title?: string;
    fromHandoffs?: boolean;
    tasks?: string;
    prs?: string;
    order?: string;
  },
) {
  return withImmediateTx(ledger.db, () => {
    const title = values.title?.trim();
    if (
      !title ||
      values.tasks === "" ||
      values.prs === "" ||
      [values.fromHandoffs, values.tasks, values.prs].filter(Boolean).length > 1
    )
      throw new Error("Expected --title and at most one of --from-handoffs, --tasks, --prs");
    const wanted = new Set(values.prs?.split(","));
    const selected = values.tasks
      ? [...new Set(values.tasks.split(","))].sort()
      : values.prs
        ? ledger.db
            .query<{ task_id: string }, []>(
              "SELECT task_id FROM tasks WHERE status='HANDED_OFF' ORDER BY task_id",
            )
            .all()
            .map((t) => t.task_id)
        : availableHandoffs(ledger);
    const snapshots = selected
      .map((id) => currentHandoff(ledger, id))
      .filter((s) => {
        if (!values.prs) return true;
        const keys = s.items.map((i) => i.repo + "#" + i.pr_number);
        return keys.some((k) => wanted.has(k));
      });
    const items = snapshots.flatMap((s) =>
      s.items.map((i) => ({
        ...i,
        task_id: s.task_id,
        ledger_tip: s.ledger_tip,
        hasSql: !!s.sql_files.length,
      })),
    );
    if (!items.length) throw new Error("No handoffs selected");
    const reserved = ledger.db.query<{ release_id: string }, [string, string]>(
      "SELECT r.release_id FROM releases r JOIN release_items i USING(release_id) WHERE i.task_id=? AND i.ledger_tip=? AND r.status IN ('DRAFT','VERIFIED','APPROVED') LIMIT 1",
    );
    for (const snapshot of snapshots) {
      const owner = reserved.get(snapshot.task_id, snapshot.ledger_tip);
      if (owner)
        throw new Error(
          "Handoff " + snapshot.task_id + " already belongs to active release " + owner.release_id,
        );
    }
    const keys = new Set(items.map((i) => i.repo + "#" + i.pr_number));
    if (keys.size !== items.length || [...wanted].some((k) => !keys.has(k)))
      throw new Error("Ambiguous or unknown PR selector");
    const order = values.order?.split(",") ?? [];
    if (order.some((r) => !items.some((i) => i.repo === r)) || new Set(order).size !== order.length)
      throw new Error("Invalid repository merge order");
    const rank = (r: string) => (order.includes(r) ? order.indexOf(r) : order.length);
    items.sort(
      (a, b) =>
        rank(a.repo) - rank(b.repo) ||
        (!order.length ? Number(b.hasSql) - Number(a.hasSql) : 0) ||
        a.repo.localeCompare(b.repo) ||
        a.pr_number - b.pr_number,
    );
    const { sql_files, rollback_plan } = aggregate(snapshots);
    const ts = nowIso();
    const slug = title
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "")
      .slice(0, 32);
    const id =
      "rel-" +
      ts.slice(5, 10).replace("-", "") +
      "-" +
      (slug ? slug + "-" : "") +
      randomBytes(3).toString("hex");
    ledger.db
      .query(
        "INSERT INTO releases(release_id,title,status,sql_files_json,rollback_plan,created_at,updated_at) VALUES(?,?,'DRAFT',?,?,?,?)",
      )
      .run(id, title, JSON.stringify(sql_files), rollback_plan, ts, ts);
    const insert = ledger.db.query(
      "INSERT INTO release_items(release_id,task_id,repo,branch,base_branch,pr_number,pr_url,expected_head_sha,ledger_tip,status,merge_order) VALUES(?,?,?,?,?,?,?,?,?,'PENDING',?)",
    );
    items.forEach((i, k) => {
      insert.run(
        id,
        i.task_id,
        i.repo,
        i.branch,
        i.base_branch,
        i.pr_number,
        i.pr_url,
        i.verified_head,
        i.ledger_tip,
        k + 1,
      );
    });
    return detail(ledger, id);
  });
}

function releaseObservers(ledger: Ledger, release: ReturnType<typeof detail>): ReleaseObserver[] {
  const observers: ReleaseObserver[] = [];
  for (const item of release.items) {
    const endpoint = ledger.getTask(item.task_id)!.endpoint;
    if (!isRolloutEndpoint(endpoint) || !usesV05(ledger, item.task_id)) continue;
    const cfg = installedInstance(ledger.workbenchRoot);
    const stages = deploymentStages(cfg, endpoint);
    if (endpoint === "prod" && !stages.length) continue;
    if (cfg?.delivery.value.endpoint !== endpoint)
      throw new Error("Release endpoint changed for " + item.task_id);
    if (!stages.length) throw new Error("Custom release endpoint requires a target observer: " + endpoint);
    const versions = [{ repo: item.repo, head: item.expected_head_sha }];
    for (const id of stages) {
      const stage = stagePin(ledger.workbenchRoot, id);
      const action_id = sha256String(
        canonicalJson([
          release.release_id,
          item.task_id,
          item.branch,
          item.ledger_tip,
          versions,
          endpoint,
          stage,
        ]),
      );
      observers.push({
        task_id: item.task_id,
        repo: item.repo,
        branch: item.branch,
        action_id,
        endpoint,
        stage,
        versions,
      });
    }
  }
  return observers;
}

function latestReceipt(
  ledger: Ledger,
  id: string,
  item: ReturnType<typeof detail>["items"][number],
  observed: boolean,
  endpoint: string,
  runbook: string,
) {
  return ledger.db
    .query<
      { seq: number; status: string; observations: string | null },
      [string, string, string, string, string, number, string, string]
    >(
      `SELECT seq, json_extract(payload_json,'$.status') AS status, json_extract(payload_json,'$.meta.observations') AS observations FROM events WHERE task_id=?
     AND canonical_repo(repo)=canonical_repo(?) AND branch=? AND sha=? AND event_type='EVIDENCE_CAPTURED'
     AND json_extract(payload_json,'$.release_id')=?
     AND (?=0 OR (json_extract(payload_json,'$.source')='tool' AND json_extract(payload_json,'$.meta.delivery_endpoint')=? AND json_extract(payload_json,'$.meta.observed_runbook')=?))
     AND json_extract(payload_json,'$.kind')='prod' AND json_type(payload_json,'$.meta.action_id') IS NULL AND json_extract(payload_json,'$.status') IN ('pass','fail') ORDER BY seq DESC LIMIT 1`,
    )
    .get(
      item.task_id,
      item.repo,
      item.branch,
      item.expected_head_sha,
      id,
      Number(observed),
      endpoint,
      runbook,
    );
}

export function observeRelease(ledger: Ledger, id: string) {
  function approved() {
    const release = detail(ledger, id);
    const rb = release.runbook_id && ledger.getRunbook(release.runbook_id);
    if (
      release.status !== "APPROVED" ||
      !rb ||
      !rb.approved_at ||
      !["APPROVED", "COMPLETED"].includes(rb.status)
    )
      throw new Error("Release observation needs its approved runbook");
    const pins = checkedActions(release, rb).release_observers ?? [];
    if (!pins.length || canonicalJson(pins) !== canonicalJson(releaseObservers(ledger, release)))
      throw new Error("Missing or changed release observer bindings");
    return { pins, items: release.items, runbook_id: rb.runbook_id };
  }
  const { pins, items, runbook_id } = approved();
  const reports = items.flatMap((item) => {
    const targets = pins.filter(
      (p) => p.task_id === item.task_id && p.repo === item.repo && p.branch === item.branch,
    );
    if (!targets.length) return [];
    const latest = () => latestReceipt(ledger, id, item, true, targets[0].endpoint, runbook_id);
    const before = latest();
    const states = targets.map((pin) => {
      try {
        const fact = observeStage(ledger.workbenchRoot, pin.stage, pin.action_id, pin.endpoint, pin.versions);
        return { action_id: pin.action_id, state: fact.state };
      } catch (error) {
        return { action_id: pin.action_id, state: "unconfirmed", error: String(error) };
      }
    });
    const status: "pass" | "fail" = states.every((row) => row.state === "completed") ? "pass" : "fail";
    return [{ item, targets, latest, before, states, status }];
  });
  withImmediateTx(ledger.db, () => {
    if (approved().runbook_id !== runbook_id) throw new Error("Release runbook changed during observation");
    for (const { item, targets, latest, before, states, status } of reports) {
      const prior = latest();
      const observations = states.map(({ action_id, state }) => ({ action_id, state }));
      if (
        prior?.status === status &&
        (status === "pass" || prior.observations === canonicalJson(observations))
      )
        continue;
      if (prior?.seq !== before?.seq) throw new Error("Another observation was recorded; observe again");
      ledger.recordEvidence({
        task_id: item.task_id,
        repo: item.repo,
        branch: item.branch,
        sha: item.expected_head_sha,
        kind: "prod",
        source: "tool",
        actor: "tool",
        status,
        summary:
          status === "pass" ? "Target confirmed release delivery" : "Target did not confirm release delivery",
        meta: {
          delivery_endpoint: targets[0].endpoint,
          observed_runbook: runbook_id,
          observation_ids: targets.map((p) => p.action_id),
          observations,
        },
      });
    }
  });
  const states = reports.flatMap((report) => report.states);
  const unconfirmed = states.find((row) => row.error) ?? states.find((row) => row.state !== "completed");
  if (unconfirmed)
    throw new Error(unconfirmed.error ?? "Target has not confirmed delivery for " + unconfirmed.action_id);
  return { ok: true, release_id: id, runbook_id, observations: pins.length };
}

export function releaseStatus(ledger: Ledger, id?: string) {
  if (!ledger.db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='releases'").get()) {
    if (id !== undefined) throw new Error("Unknown release: " + id);
    return [];
  }
  return ledger.db
    .transaction(() =>
      id !== undefined
        ? detail(ledger, id)
        : ledger.db.query("SELECT * FROM releases ORDER BY created_at,release_id").all(),
    )
    .deferred();
}

function editableRelease(ledger: Ledger, id: string) {
  const release = detail(ledger, id);
  if (["COMPLETED", "CANCELLED"].includes(release.status)) throw new Error("Release is " + release.status);
  return release;
}

function verifiedRelease(ledger: Ledger, id: string) {
  const release = editableRelease(ledger, id);
  if (!["VERIFIED", "APPROVED"].includes(release.status)) throw new Error("Verify the release first");
  return release;
}

export function checkReleaseArguments(ledger: Ledger, id: string, verified: boolean) {
  if (verified) verifiedRelease(ledger, id);
  else editableRelease(ledger, id);
}

export function cancelRelease(ledger: Ledger, id: string, extra: string[]) {
  return withImmediateTx(ledger.db, () => {
    const release = editableRelease(ledger, id);
    if (extra.length || release.status === "APPROVED")
      throw new Error("Expected a DRAFT or VERIFIED release to cancel");
    invalidate(ledger, release, "CANCELLED");
    return detail(ledger, id);
  });
}

export function verifyRelease(ledger: Ledger, id: string) {
  const observations = observe(ledger, detail(ledger, id));
  return withImmediateTx(ledger.db, () => {
    editableRelease(ledger, id);
    return inspect(ledger, id, observations);
  });
}

function withVerifiedRelease<T>(
  ledger: Ledger,
  id: string,
  handle: (release: ReturnType<typeof detail>, checked: ReturnType<typeof inspect>) => T,
) {
  const observations = observe(ledger, detail(ledger, id));
  return withImmediateTx(ledger.db, () => {
    const release = verifiedRelease(ledger, id);
    const checked = inspect(ledger, id, observations);
    if (!checked.ok) return checked;
    return handle(release, checked);
  });
}

export function releaseRunbook(ledger: Ledger, id: string, values: { tag?: string[]; kubectl?: string[] }) {
  return withVerifiedRelease(ledger, id, (release, checked) => {
    if (release.runbook_id && ledger.getRunbook(release.runbook_id)?.status !== "REVOKED")
      throw new Error("Release already linked to runbook " + release.runbook_id);
    const tags: RunbookTagAction[] = (values.tag ?? []).map((spec) => {
      const [repo, tag, sha, ...extra] = spec.split(":");
      if (!sha || extra.length) throw new Error("Expected repo:tag:sha");
      return { repo: canonicalRepoPath(ledger.workbenchRoot, repo), tag, sha };
    });
    requireChildDelivery(
      ledger,
      checked.items.map((item) => item.task_id),
      {
        production: !!(tags.length || values.kubectl?.length || checked.sql_files.length),
      },
    );
    const rb = ledger.createRunbook({
      title: release.title,
      actions: {
        tags,
        release_observers: releaseObservers(ledger, checked),
        kubectl_commands: values.kubectl ?? [],
        prs: releasePrActions(checked.items),
        sql_files: checked.sql_files,
      },
    });
    const actions = checkedActions({ ...checked, runbook_id: rb.runbook_id }, rb);
    ledger.db
      .query("UPDATE releases SET runbook_id=?,updated_at=? WHERE release_id=?")
      .run(rb.runbook_id, nowIso(), id);
    const human_merges = checked.items
      .filter((i) => i.status !== "MERGED")
      .map((i) => ({
        pr_url: i.pr_url,
        base_branch: i.base_branch,
        expected_head_sha: i.expected_head_sha,
      }));
    return {
      ...rb,
      actions,
      release_id: id,
      execution_actions: productionActions(actions),
      human_merges,
      ...(human_merges.length && {
        merge_instructions:
          "获批主会话核对发版单批准状态、会话、有效期和动作范围，按批次顺序逐项核对规范 PR URL、源分支、目标分支、固定 HEAD、必需检查及可用的 base 证据。" +
          "遇授权失效、漂移、检查未通过或证据不足时暂停相关项。已合并的项直接核验远端结果。" +
          "核对通过后可执行 gh pr merge <pr> --merge --match-head-commit <head>，使用该项绑定的 PR URL 和完整 HEAD。" +
          "提交后核验远端结果。托管平台拒绝或命令异常时先核实远端，无法确认成功再请操作者处理。" +
          "发布线程随后刷新各仓固定目标分支的 origin 跟踪引用，再运行 forge ledger release verify " +
          id +
          " 核验远端结果及固定 HEAD 可达性。核验通过后再执行依赖动作。",
      }),
    };
  });
}

function releasedChildSnapshot(ledger: Ledger, task: TaskRecord, items: ReturnType<typeof detail>["items"]) {
  const handoff = currentHandoff(ledger, task.task_id);
  const releaseItems = items.filter((item) => item.task_id === task.task_id);
  const rows = ledger.getTaskRepos(task.task_id);
  if (task.endpoint !== "fat" || rows.length !== handoff.items.length || rows.length !== releaseItems.length)
    throw new Error("Cannot bind release closure to all child attachments for " + task.task_id);
  const verified = rows.map((row) => {
    const sameAttachment = (item: { repo: string; branch: string }) =>
      canonicalRepoPath(ledger.workbenchRoot, item.repo) === row.repo && item.branch === row.branch;
    const matches = handoff.items.filter(sameAttachment);
    const releaseMatches = releaseItems.filter(sameAttachment);
    const pin = matches[0];
    const item = releaseMatches[0];
    if (
      matches.length !== 1 ||
      releaseMatches.length !== 1 ||
      pin.base_sha !== row.base_sha ||
      item.ledger_tip !== handoff.ledger_tip ||
      pin.verified_head !== item.expected_head_sha ||
      item.verified_head_sha !== pin.verified_head ||
      item.status !== "MERGED"
    )
      throw new Error("Cannot bind release closure to child attachment " + row.repo + ":" + row.branch);
    return { ...row, head_sha: pin.verified_head };
  });
  return childCloseSnapshot(ledger, task, verified);
}

export function completeRelease(ledger: Ledger, id: string, summary?: string) {
  const session_id = lifecycleSession();
  const result = withVerifiedRelease(ledger, id, (release, checked) => {
    const task_ids = [...new Set(checked.items.map((i) => i.task_id))];
    for (const task_id of task_ids) requireResolvedChildren(ledger, task_id);
    const prodItems = checked.items.filter((i) => isRolloutEndpoint(ledger.getTask(i.task_id)!.endpoint));
    if ((prodItems.length || checked.sql_files.length) && !release.runbook_id)
      throw new Error("Production release requires an approved and COMPLETED runbook");
    if (release.runbook_id) {
      const rb = ledger.getRunbook(release.runbook_id);
      if (rb?.status !== "COMPLETED" || !rb.approved_at)
        throw new Error("Linked runbook must be approved and COMPLETED");
      const approvedObservers = checkedActions(checked, rb).release_observers ?? [];
      if (canonicalJson(approvedObservers) !== canonicalJson(releaseObservers(ledger, checked)))
        throw new Error(
          "Release observer bindings changed; resume the handoff and approve the current deployment configuration",
        );
      requireActionReceipts(ledger, id, rb);
      for (const item of prodItems) {
        const endpoint = ledger.getTask(item.task_id)!.endpoint;
        const observed = approvedObservers.some(
          (pin) => pin.task_id === item.task_id && pin.repo === item.repo && pin.branch === item.branch,
        );
        const last = latestReceipt(ledger, id, item, observed, endpoint, rb.runbook_id);
        if (last?.status !== "pass")
          throw new Error(
            "Missing SHA-bound production delivery evidence for " + item.repo + "@" + item.expected_head_sha,
          );
      }
    }
    if (checked.items.some((i) => i.status !== "MERGED")) throw new Error("All release PRs must be merged");
    const childSnapshots = new Map(
      task_ids.flatMap((task_id) => {
        const task = ledger.getTask(task_id)!;
        return task.parent_task_id
          ? [[task_id, releasedChildSnapshot(ledger, task, checked.items)] as const]
          : [];
      }),
    );
    const ts = nowIso();
    for (const task_id of task_ids) {
      appendEventInTx(ledger.db, {
        task_id,
        ts,
        event_type: "TASK_CLOSED",
        actor: "agent",
        session_id,
        payload: {
          release_id: id,
          runbook_id: release.runbook_id,
          summary: summary ?? null,
          ...childSnapshots.get(task_id),
        },
      });
      ledger.db.query("UPDATE tasks SET status='CLOSED',closed_at=? WHERE task_id=?").run(ts, task_id);
    }
    ledger.db
      .query("UPDATE releases SET status='COMPLETED',completed_at=?,updated_at=? WHERE release_id=?")
      .run(ts, ts, id);
    return {
      ok: true,
      release_id: id,
      status: "COMPLETED",
      task_ids,
      sweepable: checked.items.map(({ repo, branch }) => ({ repo, branch })),
    };
  });
  if ("task_ids" in result) {
    for (const taskId of result.task_ids) autoAudit(ledger, taskId);
  }
  return result;
}
