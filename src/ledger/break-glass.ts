import type { ApprovalCheck } from "./base/approval-facts";
import type { Database } from "bun:sqlite";
import { randomBytes } from "node:crypto";
import { statSync } from "node:fs";
import type { CodexHookInput } from "../hook-protocol/hook-io";
import { redactSecrets } from "../shared/redact";
import { Ledger } from "./store";
import { withImmediateTx } from "./base/transactions";
import { ledgerDbPath } from "./base/types";

export interface BreakGlassRecord {
  break_glass_id: string;
  reason: string;
  status: "PREPARED" | "ACTIVE" | "CLOSED" | "REVOKED";
  session_id: string | null;
  ttl_minutes: number;
  prepared_at: string;
  activated_at: string | null;
  expires_at: string | null;
  exited_at: string | null;
  exit_summary: string | null;
}

type HookIdentity = Pick<CodexHookInput, "session_id" | "agent_id" | "agent_type">;
interface CommandReceipt {
  id: number;
  break_glass_id: string;
  session_id: string;
  tool_use_id: string | null;
  command: string;
  cwd: string;
  ts: string;
  returned_at: string | null;
  exit_code: number | null;
}

/** Only a nonempty, literal root hook identity can claim or use an emergency session. */
export function breakGlassSession(input?: HookIdentity): string | null {
  const id = input?.session_id;
  return typeof id === "string" &&
    id &&
    !/[\s\x00-\x1f\x7f]/u.test(id) &&
    !input?.agent_id &&
    !input?.agent_type
    ? id
    : null;
}

function hasBreakGlass(db: Database): boolean {
  return Boolean(db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='break_glass'").get());
}

function unsettled(db: Database): BreakGlassRecord | null {
  return db
    .query<BreakGlassRecord, []>("SELECT * FROM break_glass WHERE status IN ('PREPARED','ACTIVE')")
    .get();
}

/** Read the unsettled mode, retaining an expired ACTIVE record until explicit exit. */
export function readBreakGlass(root: string): BreakGlassRecord | null {
  return readMode(root, null, unsettled);
}

/** Read from an already-open ledger connection, including pre-migration read-only connections. */
export function readBreakGlassFromDb(db: Database): BreakGlassRecord | null {
  return hasBreakGlass(db) ? unsettled(db) : null;
}

function readMode<T>(root: string, empty: T, read: (db: Database) => T): T {
  if (!statSync(ledgerDbPath(root), { throwIfNoEntry: false })) return empty;
  const ledger = new Ledger(root, { readonly: true, busyTimeoutMs: 300 });
  try {
    return hasBreakGlass(ledger.db) ? read(ledger.db) : empty;
  } finally {
    ledger.closeDb();
  }
}

function writeMode<T>(root: string, write: (db: Database) => T): T {
  const ledger = new Ledger(root, { busyTimeoutMs: 500 });
  try {
    return withImmediateTx(ledger.db, () => write(ledger.db));
  } finally {
    ledger.closeDb();
  }
}

/** Return history with persisted, redacted shell receipts in submission order. */
export function listBreakGlass(root: string): (BreakGlassRecord & { commands: CommandReceipt[] })[] {
  return readMode(root, [], (db) => {
    const commands = new Map<string, CommandReceipt[]>();
    for (const receipt of db
      .query<CommandReceipt, []>("SELECT * FROM break_glass_commands ORDER BY id")
      .all()) {
      const group = commands.get(receipt.break_glass_id);
      if (group) group.push(receipt);
      else commands.set(receipt.break_glass_id, [receipt]);
    }
    return db
      .query<BreakGlassRecord, []>("SELECT * FROM break_glass ORDER BY rowid DESC")
      .all()
      .map((record) => ({ ...record, commands: commands.get(record.break_glass_id) ?? [] }));
  });
}

function requiredText(value: string, flag: string): string {
  if (!value.trim()) throw new Error(`${flag} must be nonempty`);
  return redactSecrets(value.trim());
}

/** Reserve the single unsettled slot without granting authority or applying the reverse lock. */
export function prepareBreakGlass(root: string, rawReason: string, ttl = 15): BreakGlassRecord {
  const reason = requiredText(rawReason, "--reason");
  if (!Number.isInteger(ttl) || ttl < 1 || ttl > 60) throw new Error("--ttl must be an integer from 1 to 60");
  return writeMode(root, (db) => {
    const current = unsettled(db);
    if (current) throw new Error(`应急单 ${current.break_glass_id} 尚未结账。`);
    const now = new Date(Date.now());
    const date = now.toISOString();
    const prefix = "bg-" + date.slice(5, 10).replace("-", "") + "-";
    const insert = db.query<BreakGlassRecord, [string, string, number, string]>(
      "INSERT INTO break_glass(break_glass_id,reason,status,ttl_minutes,prepared_at) VALUES(?,?,'PREPARED',?,?) ON CONFLICT(break_glass_id) DO NOTHING RETURNING *",
    );
    for (let attempt = 0; attempt < 10; attempt++) {
      const row = insert.get(prefix + randomBytes(2).toString("hex"), reason, ttl, date);
      if (row) return row;
    }
    throw new Error("Could not allocate a break-glass ID");
  });
}

/** Check whether a record still grants emergency authority to a new request. */
export function canUseBreakGlass(
  record: BreakGlassRecord,
  session: string | null,
  now = Date.now(),
): boolean {
  return (
    record.status === "ACTIVE" &&
    Boolean(session) &&
    record.session_id === session &&
    !breakGlassExpired(record, now)
  );
}

/** An expired ACTIVE record continues holding the preparation slot and global lock. */
export function breakGlassExpired(record: BreakGlassRecord, now = Date.now()): boolean {
  return record.status === "ACTIVE" && (!record.expires_at || !(now < Date.parse(record.expires_at)));
}

/** Explain the global lock and the only command that settles an ACTIVE record. */
export function breakGlassLockMessage(record: BreakGlassRecord, now = Date.now()): string {
  const validity = breakGlassExpired(record, now) ? "到期待结账" : "有效";
  return `应急模式 ${record.break_glass_id} · ${validity}（有效期至 ${record.expires_at}）。全局锁阻止常规研发推进。结账命令 forge guard break-glass exit ${record.break_glass_id} --summary <text>`;
}

/** Restore emergency rules independently of the ledger memory budget. */
export function renderBreakGlassContext(root: string, input?: HookIdentity): string {
  const record = readBreakGlass(root);
  if (record?.status !== "ACTIVE") return "";
  const now = Date.now();
  const permission = canUseBreakGlass(record, breakGlassSession(input), now) ? "具备应急豁免" : "无应急豁免";
  return `${breakGlassLockMessage(record, now)}。当前会话${permission}。保持单轨线性执行，禁止委派。`;
}

/** Apply only complete human prompt directives from a root session. */
export function handleBreakGlassPrompt(
  root: string,
  input: CodexHookInput,
  check?: ApprovalCheck,
): string | undefined {
  const prompt = input.prompt;
  if (
    input.hook_event_name !== "UserPromptSubmit" ||
    typeof prompt !== "string" ||
    /[\r\n\v\f\u0085\u2028\u2029]/u.test(prompt)
  )
    return;
  const match = /^(进入应急模式|enter break-glass|撤销应急模式)[ \t]+(bg-[0-9]{4}-[0-9a-f]{4})$/i.exec(
    prompt.trim(),
  );
  const session = breakGlassSession(input);
  if (!match || !session) return;
  const [, directive, id] = match;
  const revoke = directive === "撤销应急模式";
  if (readBreakGlass(root)?.break_glass_id !== id) return `应急单 ${id} 不是待激活单。`;
  return writeMode(root, (db) => {
    const row = unsettled(db);
    if (row?.break_glass_id !== id || row.status !== "PREPARED") return `应急单 ${id} 不是待激活单。`;
    check?.("break_glass", row, db);
    if (revoke) {
      db.query("UPDATE break_glass SET status='REVOKED' WHERE break_glass_id=? AND status='PREPARED'").run(
        id,
      );
      return `已撤销应急单 ${id}。`;
    }
    const now = Date.now();
    const current = db
      .query<BreakGlassRecord, [string, string, string, string]>(
        "UPDATE break_glass SET status='ACTIVE', session_id=?, activated_at=?, expires_at=? WHERE break_glass_id=? AND status='PREPARED' RETURNING *",
      )
      .get(session, new Date(now).toISOString(), new Date(now + row.ttl_minutes * 60_000).toISOString(), id)!;
    return `${breakGlassLockMessage(current, now)}。当前主会话单轨线性执行，禁止委派。`;
  });
}

/** Close the specified ACTIVE record even when its emergency privilege has expired. */
export function exitBreakGlass(root: string, id: string, rawSummary: string): BreakGlassRecord {
  const summary = requiredText(rawSummary, "--summary");
  if (!/^bg-[0-9]{4}-[0-9a-f]{4}$/.test(id)) throw new Error("应急单号须为 bg-MMDD-xxxx。");
  if (readBreakGlass(root)?.status !== "ACTIVE") throw new Error(`应急单 ${id} 不是 ACTIVE。`);
  return writeMode(root, (db) => {
    const row = db
      .query<BreakGlassRecord, [string, string, string]>(
        "UPDATE break_glass SET status='CLOSED', exited_at=?, exit_summary=? WHERE break_glass_id=? AND status='ACTIVE' RETURNING *",
      )
      .get(new Date(Date.now()).toISOString(), summary, id);
    if (!row) throw new Error(`应急单 ${id} 不是 ACTIVE。`);
    return row;
  });
}

interface ShellReceiptInput {
  session: string;
  toolId: string | null;
  command: string;
  cwd: string;
}

function shellReceiptInput(input: CodexHookInput, command: string, cwd: string): ShellReceiptInput | null {
  const session = breakGlassSession(input);
  if (!session) return null;
  const toolId = typeof input.tool_use_id === "string" && input.tool_use_id.trim() ? input.tool_use_id : null;
  return { session, toolId, command: redactSecrets(command), cwd: redactSecrets(cwd) };
}

function byToolId(db: Database, input: ShellReceiptInput): CommandReceipt | null {
  return input.toolId
    ? db
        .query<CommandReceipt, [string, string]>(
          "SELECT * FROM break_glass_commands WHERE session_id=? AND tool_use_id=?",
        )
        .get(input.session, input.toolId)
    : null;
}

/** Find matching pending events across unsettled and closed records, including late replies. */
function pendingCommands(db: Database, input: ShellReceiptInput): CommandReceipt[] {
  return db
    .query<CommandReceipt, [string, string, string]>(
      `SELECT * FROM break_glass_commands WHERE session_id=? AND returned_at IS NULL
       AND command=? AND cwd=?
       ${input.toolId ? "AND tool_use_id IS NULL" : ""} ORDER BY id LIMIT 2`,
    )
    .all(input.session, input.command, input.cwd);
}

function insertReceipt(
  db: Database,
  id: string,
  input: ShellReceiptInput,
  ts: string,
  returnedAt: string | null,
  exitCode: number | null,
) {
  db.query(
    "INSERT INTO break_glass_commands(break_glass_id,session_id,tool_use_id,command,cwd,ts,returned_at,exit_code) VALUES(?,?,?,?,?,?,?,?)",
  ).run(id, input.session, input.toolId, input.command, input.cwd, ts, returnedAt, exitCode);
}

/** Bind an allowed shell request to its ACTIVE authorization before returning to the tool. */
export function beginBreakGlassCommand(
  root: string,
  record: BreakGlassRecord,
  input: CodexHookInput,
  command: string,
  cwd: string,
  privileged: boolean,
): void {
  const entry = shellReceiptInput(input, command, cwd);
  if (!entry || record.session_id !== entry.session) return;
  writeMode(root, (db) => {
    const current = unsettled(db);
    const now = Date.now();
    if (
      current?.status !== "ACTIVE" ||
      current.break_glass_id !== record.break_glass_id ||
      current.session_id !== entry.session ||
      (privileged && !canUseBreakGlass(current, entry.session, now))
    )
      throw new Error("应急单状态已变化，重新发起命令前请查询状态。");
    const existing = byToolId(db, entry);
    if (existing) {
      if (
        existing.break_glass_id === current.break_glass_id &&
        existing.command === entry.command &&
        existing.cwd === entry.cwd &&
        !existing.returned_at
      )
        return;
      throw new Error("应急命令事件 ID 与已有轨迹冲突。");
    }
    insertReceipt(db, current.break_glass_id, entry, new Date(now).toISOString(), null, null);
  });
}

/** Return true for emergency shell events so their results cannot become ordinary development evidence. */
export function finishBreakGlassCommand(
  root: string,
  input: CodexHookInput,
  command: string,
  cwd: string,
  exitCode: number | null,
): boolean {
  const entry = shellReceiptInput(input, command, cwd);
  // A missing or non-file database contains no emergency binding for the passive hook.
  if (!entry || !statSync(ledgerDbPath(root), { throwIfNoEntry: false })?.isFile()) return false;
  const canMatch = (db: Database) => {
    if (byToolId(db, entry) || pendingCommands(db, entry).length) return true;
    const current = unsettled(db);
    return current?.status === "ACTIVE" && current.session_id === entry.session;
  };
  if (!readMode(root, false, canMatch)) return false;

  return writeMode(root, (db) => {
    const exact = byToolId(db, entry);
    const pending = exact ? [exact] : pendingCommands(db, entry);
    const receipt = pending[0];
    const current = unsettled(db);
    const now = new Date(Date.now()).toISOString();
    if (receipt) {
      if (
        (entry.toolId && !exact) ||
        pending.length !== 1 ||
        receipt.command !== entry.command ||
        receipt.cwd !== entry.cwd
      )
        throw new Error("无法唯一确认应急命令返回所对应的轨迹。");
      db.query(
        "UPDATE break_glass_commands SET returned_at=?,exit_code=? WHERE id=? AND returned_at IS NULL",
      ).run(now, exitCode, receipt.id);
      return true;
    }
    if (current?.status !== "ACTIVE" || current.session_id !== entry.session) return false;
    insertReceipt(db, current.break_glass_id, entry, now, now, exitCode);
    return true;
  });
}
