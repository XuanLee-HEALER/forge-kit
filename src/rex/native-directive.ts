import type { PendingKind } from "../ledger/base/approval-facts";

export type NativeAction = "approve" | "revoke";
export interface NativeDirective {
  kind: PendingKind;
  id: string;
  action: NativeAction;
  line: string;
}

const forms: { kind: PendingKind; action: NativeAction; prefix: string; id: RegExp }[] = [
  { kind: "spec", action: "approve", prefix: "确认规格", id: /^[a-z0-9._-]{3,80}$/i },
  { kind: "runbook", action: "approve", prefix: "批准", id: /^rb-[a-z0-9-]{1,32}$/ },
  { kind: "runbook", action: "revoke", prefix: "撤销", id: /^rb-[a-z0-9-]{1,32}$/ },
  { kind: "fast_track", action: "approve", prefix: "快轨批准", id: /^ft-\d+-[a-f0-9]+$/ },
  { kind: "fast_track", action: "revoke", prefix: "快轨撤销", id: /^ft-\d+-[a-f0-9]+$/ },
  { kind: "review_waiver", action: "approve", prefix: "批准", id: /^rw-\d{4}-[a-f0-9]{4}$/ },
  { kind: "baseline_waiver", action: "approve", prefix: "批准", id: /^bw-\d{4}-[a-f0-9]{4}$/ },
  { kind: "break_glass", action: "approve", prefix: "进入应急模式", id: /^bg-\d{4}-[a-f0-9]{4}$/ },
  { kind: "break_glass", action: "revoke", prefix: "撤销应急模式", id: /^bg-\d{4}-[a-f0-9]{4}$/ },
];

/** Generate an exact supported prompt, rejecting aliases, invalid IDs and unsupported actions. */
export function nativeDirective(kind: unknown, id: unknown, action: unknown): NativeDirective {
  const form = forms.find(
    (candidate) =>
      candidate.kind === kind &&
      candidate.action === action &&
      typeof id === "string" &&
      !/[\r\n\v\f\u0085\u2028\u2029]/.test(id) &&
      candidate.id.test(id),
  );
  if (!form || typeof id !== "string") throw new Error("Invalid native approval action or identifier");
  return { kind: form.kind, id, action: form.action, line: form.prefix + " " + id };
}

/** Recognize byte-exact native submissions without changing the legacy alias parser. */
export function parseNativeDirective(line: string | undefined): NativeDirective | null {
  if (typeof line !== "string") return null;
  const parts = line.split(" ");
  if (parts.length !== 2 || /[\r\n\v\f\u0085\u2028\u2029]/.test(line)) return null;
  const form = forms.find((candidate) => candidate.prefix === parts[0] && candidate.id.test(parts[1]));
  return form ? { kind: form.kind, id: parts[1], action: form.action, line } : null;
}
