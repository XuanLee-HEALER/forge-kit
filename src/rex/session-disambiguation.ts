import { parseRexObject, runRex } from "./process-cli";
import { processStartSecond, sameProcess } from "./process-identity";
import { object, type SessionTarget } from "./session-target";

export interface ProgramStatusEvidence {
  target: SessionTarget;
  active: boolean;
}

/** Parse a timezone-qualified timestamp without truncating fractional seconds at the window edges. */
function timestampNanoseconds(value: unknown): bigint | null {
  if (typeof value !== "string") return null;
  const match =
    /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?(Z|([+-])(\d{2}):(\d{2}))$/.exec(value);
  if (!match || match[0] !== value) return null;
  const [year, month, day, hour, minute, second] = match.slice(1, 7).map(Number);
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  date.setUTCHours(hour, minute, second, 0);
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day ||
    date.getUTCHours() !== hour ||
    date.getUTCMinutes() !== minute ||
    date.getUTCSeconds() !== second
  )
    return null;
  let offset = 0;
  if (match[8] !== "Z") {
    const hours = Number(match[10]);
    const minutes = Number(match[11]);
    if (hours > 23 || minutes > 59) return null;
    offset = (match[9] === "-" ? -1 : 1) * (hours * 60 + minutes);
  }
  return BigInt(date.getTime() - offset * 60_000) * 1_000_000n + BigInt((match[7] ?? "").padEnd(9, "0"));
}

function nonemptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

/** Validate every record and report whether this pane has recent activity attributable to its foreground Codex. */
export function parseProgramStatus(reply: unknown, pid: number, sessionStartMs: number): boolean | null {
  const records = object(reply)?.records;
  if (!Array.isArray(records) || !Number.isSafeInteger(sessionStartMs)) return null;
  const start = BigInt(sessionStartMs) * 1_000_000n;
  let active = false;
  for (const value of records) {
    const record = object(value);
    const owner = object(record?.owner);
    if (
      !record ||
      typeof record.state !== "string" ||
      (record.app !== undefined && typeof record.app !== "string") ||
      (record.effective_app !== undefined && typeof record.effective_app !== "string") ||
      (record.owner != null && !owner) ||
      (owner &&
        (!nonemptyString(owner.name) ||
          typeof owner.pid !== "number" ||
          !Number.isSafeInteger(owner.pid) ||
          owner.pid <= 0))
    )
      return null;
    const updated = timestampNanoseconds(record.updated_at);
    if (updated === null) return null;
    const codex = record.app === "codex" || record.effective_app === "codex" || owner?.name === "codex";
    if (!codex && owner?.pid !== pid) continue;
    if (
      record.app !== "codex" ||
      record.effective_app !== "codex" ||
      owner?.name !== "codex" ||
      owner.pid !== pid
    )
      return null;
    if (record.state === "working" && updated >= start - 5_000_000_000n && updated <= start + 5_000_000_000n)
      active = true;
  }
  return active;
}

/** Collect complete status evidence before the registry lock, using only the remaining discovery budget. */
export function collectProgramStatus(
  targets: SessionTarget[],
  sessionStartMs: number,
  deadline: number,
): ProgramStatusEvidence[] | null {
  const evidence: ProgramStatusEvidence[] = [];
  for (const target of targets) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) return null;
    const reply = parseRexObject(
      runRex(["block", "call", "-s", target.selector, "-b", target.block, "program_status"], remaining),
    );
    const active = parseProgramStatus(reply, target.identity.pid, sessionStartMs);
    if (active === null || Date.now() >= deadline) return null;
    evidence.push({ target, active });
  }
  return evidence;
}

/** Select only from a complete, identity-matched snapshot; conflicts and unknown evidence stop inference. */
export function chooseSessionTarget(
  targets: SessionTarget[],
  evidence: ProgramStatusEvidence[],
  sessionStartMs: number,
  slug: string,
  historicalNames: ReadonlySet<string>,
): SessionTarget | null {
  if (targets.length < 2 || evidence.length !== targets.length) return null;
  const byBlock = new Map(evidence.map((status) => [status.target.block, status]));
  if (byBlock.size !== targets.length) return null;
  const active: SessionTarget[] = [];
  for (const target of targets) {
    const status = byBlock.get(target.block);
    if (
      !status ||
      typeof status.active !== "boolean" ||
      status.target.selector !== target.selector ||
      !sameProcess(status.target.identity, target.identity)
    )
      return null;
    byBlock.delete(target.block);
    if (status.active) active.push(target);
  }
  if (active.length > 0) return active.length === 1 ? active[0] : null;

  const unnamed: SessionTarget[] = [];
  const prefix = slug + "-";
  for (const target of targets) {
    const label = target.label;
    if (!nonemptyString(label) || !label.trim() || /\p{Cc}/u.test(label)) return null;
    const formatted = label.startsWith(prefix) && /^\d{4}-\d{2,}$/.test(label.slice(prefix.length));
    if (!formatted && !historicalNames.has(label)) unnamed.push(target);
  }
  if (unnamed.length === 1) return unnamed[0];

  const startSec = Math.floor(sessionStartMs / 1000);
  let selected: SessionTarget | null = null;
  for (const target of targets) {
    const processSec = processStartSecond(target.identity.started);
    if (processSec === null) return null;
    if (processSec < startSec - 120 || processSec > startSec) continue;
    if (selected) return null;
    selected = target;
  }
  return selected;
}
