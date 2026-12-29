import type { ApprovalCheck } from "../ledger/base/approval-facts";
import { breakGlassLockMessage, readBreakGlass } from "../ledger/break-glass";
import type { CodexHookInput } from "../hook-protocol/hook-io";
import { approveWaiverFromPrompt, listWaivers, waiverIdPattern } from "../ledger/review/baseline-waivers";
import {
  approveRiskWaiverFromPrompt,
  listRiskWaivers,
  riskWaiverIdPattern,
} from "../ledger/review/risk-waivers";
import { approveRunbookFromUserPrompt, revokeRunbook } from "../ledger/delivery/runbook";
import { humanFastTrack } from "../ledger/delivery/fast-track";
import { confirmSpecFromPrompt } from "../ledger/spec/spec";
import { Ledger } from "../ledger/store";
import { existsSync } from "node:fs";
import { ledgerDbPath, type RunbookActions, type SpecConfirmedPayload } from "../ledger/base/types";

function formatRunbookScopeSummary(actions: RunbookActions): string {
  const parts: string[] = [];
  if (actions.ordinary_scope) {
    parts.push(
      "本波仓：" +
        actions.ordinary_scope.repos
          .map(({ repo, branch, head }) => `${repo}:${branch}@${head.slice(0, 8)}`)
          .join("、"),
    );
  }
  for (const t of actions.tags ?? []) {
    parts.push(`tag(${t.repo}:${t.tag}@${t.sha.slice(0, 8)})`);
  }
  for (const t of actions.after_merge_tags ?? []) {
    const prs = t.prs.map((p) => `#${p.number}@${p.head.slice(0, 8)}`).join("+");
    parts.push(
      `tag(${t.repo}:${t.tag}:after-merge · ${t.resource} · main@${t.base_oid.slice(0, 8)} · ${prs})`,
    );
  }
  for (const p of actions.prs ?? []) {
    parts.push(`pr(${p.repo}#${p.number})`);
  }
  for (const s of actions.sql_files ?? []) {
    parts.push(`sql(${s.host}:${s.path.split("/").pop()})`);
  }
  for (const k of actions.kubectl_commands ?? []) {
    parts.push(`kubectl(${k})`);
  }
  return parts.join(", ");
}

/** Hand off only the version-bound actions and the target evidence present in this approval. */
function pinnedPrHandoff(id: string, actions: RunbookActions, releaseId?: string) {
  const pinned = actions.prs?.filter((pr) => pr.pin);
  if (!pinned?.length) return "";
  const base = pinned.some((pr) => pr.pin?.base_oid)
    ? "对登记了 base_oid 的项，比较实时 base OID 和登记值。"
    : "逐项核对可用的 base 证据。";
  return (
    `获批主会话先用 forge ledger runbook show ${id} 核对批准状态、会话、有效期和登记动作范围。` +
    (releaseId ? "按批次顺序逐项" : "逐项") +
    "核对规范 PR URL、源分支、目标分支、固定 HEAD 和必需检查。" +
    base +
    "如发现授权失效、漂移、检查未通过或证据不足，暂停相关项。已合并的项直接核验远端结果。" +
    "核对通过后可执行 gh pr merge <pr> --merge --match-head-commit <head>，使用绑定的 PR URL 和完整 HEAD。" +
    "提交后读取远端 PR 与目标引用，确认合并结果及获批 HEAD 在目标分支可达。" +
    "平台拒绝或命令异常时先核实远端，无法确认成功再请操作者处理。"
  );
}

/** Surface the exact review risk and operator decision before and after approval. */
function describeReviewDisposition(review: ReturnType<typeof listRiskWaivers>[number]) {
  return `${review.waiver_id} ${review.disposition} · ${review.risk} · review #${review.review_seq} · ${review.impact} · reason: ${review.reason} · revisit: ${review.revisit}`;
}

/** A mention may explain how to approve a pending request, but never authorizes it. */
function pendingApprovalHint(ledger: Ledger, id: string) {
  if (id.startsWith("ft-")) {
    const pending = ledger.db
      .query("SELECT 1 FROM fast_track_envelopes WHERE envelope_id=? AND status='PENDING'")
      .get(id);
    if (pending) return `未识别为快轨批准。请在主会话聊天框单独发送一行纯文本「快轨批准 ${id}」。`;
  } else {
    const hint = `未识别为豁免批准。请在主会话聊天框单独发送一行纯文本「批准 ${id}」。`;
    if (riskWaiverIdPattern.test(id)) {
      const review = listRiskWaivers(ledger, { id })[0];
      if (review?.status === "PENDING") return hint + "\n" + describeReviewDisposition(review);
    } else if (listWaivers(ledger, { id })[0]?.status === "PENDING") return hint;
  }
}

/** Explain the single-line format for eligible tasks mentioned in a mixed prompt. */
function specConfirmationHints(workbenchRoot: string, prompt: string): string[] {
  const mentions = prompt.matchAll(
    /(?<![a-z0-9_])(?:确认规格|批准规格|confirm spec|approve spec)\s+([a-z0-9._-]{3,80})(?![a-z0-9._-])/gi,
  );
  const ids = new Set(Array.from(mentions, (mention) => mention[1]));
  if (!ids.size || !existsSync(ledgerDbPath(workbenchRoot))) return [];

  const ledger = new Ledger(workbenchRoot, { busyTimeoutMs: 500, readonly: true });
  try {
    return [...ids].flatMap((id) => {
      const task = ledger.getTask(id);
      if (
        task?.status !== "OPEN" ||
        task.verification_depth === "targeted" ||
        ledger.getSpecState(id).freeze_seq !== null
      )
        return [];
      return [`规格确认未生效。编辑完成后，请在主会话聊天框单独发送一行纯文本「确认规格 ${id}」。`];
    });
  } finally {
    ledger.closeDb();
  }
}

/** Leave read-only hints available, while normal approval writes require an inactive emergency lock. */
function promptWriteLock(root: string): string | undefined {
  const record = readBreakGlass(root);
  return record?.status === "ACTIVE" ? breakGlassLockMessage(record) : undefined;
}

/** Only whole, single-line human directives in a root session can change approval state. */
export function handleUserPromptRunbookDirectives(
  workbenchRoot: string,
  input: CodexHookInput,
  check?: ApprovalCheck,
): string | undefined {
  // Only root-session human prompts may approve/revoke runbooks; ignore subagents.
  if (input.agent_id || input.agent_type) return undefined;
  const rawPrompt = input.prompt ?? "";
  const prompt = rawPrompt.trim();
  const sessionId = (input.session_id ?? "").trim();
  if (!prompt || !sessionId) return undefined;

  const singleLine = !/[\r\n\u2028\u2029]/.test(rawPrompt);
  const approvalSingleLine = singleLine && !/[\v\f\u0085]/.test(rawPrompt);
  const spec =
    approvalSingleLine &&
    /^(?:确认规格|批准规格|confirm spec|approve spec)[ \t]+([a-z0-9._-]{3,80})$/i.exec(prompt);
  if (spec) {
    const lock = promptWriteLock(workbenchRoot);
    if (lock) return lock;
    const ledger = new Ledger(workbenchRoot, { busyTimeoutMs: 500 });
    const id = spec[1];
    try {
      const receipt = confirmSpecFromPrompt(ledger, id, sessionId, check);
      const { doc_sha256 } = JSON.parse(receipt.payload_json) as SpecConfirmedPayload;
      return `已确认规格 ${id}（SSOT ${doc_sha256.slice(0, 8)}）。可派生 tech-spec.md 与 test-spec.md，独立评审后冻结。`;
    } catch (error) {
      return `规格确认 ${id} 未生效：${error instanceof Error ? error.message : String(error)}`;
    } finally {
      ledger.closeDb();
    }
  }

  const approval = singleLine && /^(?:批准|approve)[ \t]+(.+)$/i.exec(prompt);
  const requested = approval ? approval[1].split(/[ \t]*[,，][ \t]*|[ \t]+/) : [];
  if (
    approvalSingleLine &&
    requested.length &&
    requested.every((id) => waiverIdPattern.test(id) || riskWaiverIdPattern.test(id))
  ) {
    const lock = promptWriteLock(workbenchRoot);
    if (lock) return lock;
    const ledger = new Ledger(workbenchRoot, { busyTimeoutMs: 500 });
    try {
      const notes: string[] = [];
      for (const id of new Set(requested)) {
        const risk = riskWaiverIdPattern.test(id);
        try {
          if (risk) {
            const record = approveRiskWaiverFromPrompt(ledger, id, sessionId, check);
            notes.push(record.waiver_id + " " + record.status + "\n" + describeReviewDisposition(record));
          } else {
            const record = approveWaiverFromPrompt(ledger, id, sessionId, check);
            notes.push(record.waiver_id + " " + record.status);
          }
        } catch (error) {
          notes.push(id + (risk ? " risk" : " baseline") + " waiver approval refused: " + error);
        }
      }
      return notes.join("\n");
    } finally {
      ledger.closeDb();
    }
  }

  const fast =
    approvalSingleLine &&
    /^(快轨批准|快轨撤销|fast-track approve|fast-track revoke)[ \t]+(ft-\d+-[a-f0-9]+)$/.exec(prompt);
  if (fast) {
    const lock = promptWriteLock(workbenchRoot);
    if (lock) return lock;
    const ledger = new Ledger(workbenchRoot);
    try {
      const e = humanFastTrack(
        ledger,
        fast[2],
        sessionId,
        ["快轨批准", "fast-track approve"].includes(fast[1]),
        check,
      );
      return (
        e.envelope_id +
        " " +
        e.status +
        (e.status === "ACTIVE" ? " · 使用 forge ship run --envelope " + e.envelope_id + " 逐项兑现。" : "") +
        ("delivery" in e && "notice" in e && e.notice
          ? " " + e.notice + " " + JSON.stringify(e.delivery)
          : "")
      );
    } catch (error) {
      return "Fast-track directive refused: " + error;
    } finally {
      ledger.closeDb();
    }
  }
  const ids = prompt.match(/rb-[a-z0-9-]+/gi);
  const candidates = new Set(
    prompt.match(/(?<![\w-])(?:[br]w-\d{4}-[a-f0-9]{4}|ft-\d+-[a-f0-9]+)(?![\w-])/g),
  );
  const specHints = specConfirmationHints(workbenchRoot, prompt);
  if (!ids && !candidates.size) return specHints.length ? specHints.join("\n") : undefined;
  const approve = requested.length > 0 && requested.every((id) => /^rb-[a-z0-9-]{1,32}$/i.test(id));
  const revoke =
    singleLine &&
    prompt.match(
      /^(?:(?:请[ \t]*)?(?:撤销|取消|作废|撤回)[ \t]*|(?:please[ \t]+)?(?:revoke|cancel)(?=[ \t:：])[ \t]*)(?:(?:发版|执行|runbook|release)[ \t]*)?[:：]?[ \t]*(rb-[a-z0-9-]+(?:[ \t]+rb-[a-z0-9-]+)*)(?:，同时批准[ \t]+rb-[a-z0-9-]+)?[。.!！]?$/i,
    );
  const mentioned = [...new Set((ids ?? []).map((id) => id.toLowerCase()))];
  const revokeIds = revoke ? [...new Set(revoke[1].toLowerCase().split(/[ \t]+/))] : [];
  const approveIds = approve ? [...new Set(requested.map((id) => id.toLowerCase()))] : [];
  const deadline = Date.now() + 4500;
  const readonly = !approve && !revoke;
  if (readonly && !existsSync(ledgerDbPath(workbenchRoot))) return undefined;
  if (!readonly) {
    const lock = promptWriteLock(workbenchRoot);
    if (lock) return lock;
  }
  const ledger = new Ledger(workbenchRoot, { busyTimeoutMs: 500, readonly });
  const notes = specHints;
  try {
    for (const id of candidates) {
      const hint = pendingApprovalHint(ledger, id);
      if (hint) notes.push(hint);
    }
    if (
      ids &&
      !approve &&
      (/批准|approve/i.test(prompt) ||
        (!revoke && mentioned.some((id) => ledger.getRunbook(id)?.status === "PENDING")))
    ) {
      notes.push(
        "未识别为 Runbook 批准。请单独回复「批准 <runbook_id>」或「approve <runbook_id>」，同类单号可用空格、英文逗号或中文逗号分隔。",
      );
    }
    for (const id of revokeIds) {
      try {
        revokeRunbook(ledger, id, sessionId, check);
        notes.push(`[Forge Runbook] 已撤销发版单 ${id}，相关放行立即失效。`);
      } catch (err) {
        notes.push(`[Forge Runbook] 撤销 ${id} 失败：${err instanceof Error ? err.message : String(err)}`);
      }
    }
    for (const id of approveIds) {
      try {
        const { record, actions, releaseId } = approveRunbookFromUserPrompt(
          ledger,
          {
            runbook_id: id,
            session_id: sessionId,
          },
          deadline,
          check,
        );
        const binding = ledger.db
          .query<{ envelope_id: string }, [string]>(
            "SELECT envelope_id FROM exact_ship_envelopes WHERE runbook_id=?",
          )
          .get(id);
        if (binding) {
          notes.push(
            `已批准 ${id}（APPROVED）。按本次授权激活 ${binding.envelope_id}，然后运行 forge ship run --envelope ${binding.envelope_id}。逐项回执齐备后执行器自动完成 runbook。`,
          );
          continue;
        }
        if (Object.hasOwn(actions, "exact")) {
          notes.push(
            `已批准 ${id}（APPROVED）。请用 forge ledger fast-track prepare 为此精确 runbook 登记执行范围，再批准返回的授权编号。逐项回执齐备后执行器自动完成 runbook。`,
          );
          continue;
        }
        notes.push(
          `[Forge Runbook] 用户已在主会话批准发版单 ${record.runbook_id}（APPROVED，有效至 ${record.expires_at}，绑定当前 session）。` +
            `登记范围：${formatRunbookScopeSummary(actions)}。` +
            pinnedPrHandoff(record.runbook_id, actions, releaseId) +
            (actions.prs?.some((pr) => !pr.pin)
              ? "仅登记仓库和编号的 PR 由操作者在托管平台核对当前 HEAD、目标分支和必需检查。该登记项没有绑定提交 SHA。"
              : "") +
            (actions.after_merge_tags?.length
              ? "核对登记 PR 的实际合并结果和远端 main 后，在已核验的提交创建本地标签，再单独执行 git push origin refs/tags/<tag>。Guard 通过 proveTagRange 校验本地标签目标，证明不足时暂停。"
              : "") +
            (releaseId
              ? `发布线程随后刷新各仓固定目标分支的 origin 跟踪引用，再运行 forge ledger release verify ${releaseId} 核验远端结果。`
              : "") +
            `完成登记项后运行 forge ledger runbook complete ${record.runbook_id}。`,
        );
      } catch (err) {
        notes.push(`[Forge Runbook] 批准 ${id} 未生效：${err instanceof Error ? err.message : String(err)}`);
      }
    }
  } finally {
    ledger.closeDb();
  }
  return notes.length > 0 ? notes.join("\n") : undefined;
}
