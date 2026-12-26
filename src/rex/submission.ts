import { canonicalJson, sha256String } from "../ledger/base/types";
import { findWorkbenchRoot } from "../workbench/config";
import {
  BindingBusy,
  cancelBinding,
  prepareBinding,
  type BoundSession,
  sameTarget,
  validTarget,
} from "./binding-store";
import { nativeDirective, type NativeDirective } from "./native-directive";
import { pwdPath } from "./paths";
import { readPending } from "./pending";
import { parseRexObject, runRex } from "./process";
import { liveCodex, processInTerminal } from "./process-identity";
import { readSessions } from "./sessions";

interface Identity extends BoundSession {
  window_id: string;
  rex_session_id: string;
  observations_sha256: string;
}

type JsonObject = Record<string, unknown>;
function object(value: unknown): JsonObject | null {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as JsonObject) : null;
}

function safeId(value: unknown): value is string {
  return (
    typeof value === "string" && value.length >= 1 && value.length <= 200 && !/[^a-zA-Z0-9_:-]/.test(value)
  );
}

function requireObject(raw: string): JsonObject {
  try {
    const result = object(JSON.parse(raw));
    if (result) return result;
  } catch {
    // Malformed transport data may contain terminal command details.
  }
  throw new Error("Invalid Rex observations");
}

function requireIdentity(raw: string): Identity {
  const result = requireObject(raw) as unknown as Identity;
  if (
    !validTarget(result) ||
    !safeId(result.window_id) ||
    !safeId(result.rex_session_id) ||
    typeof result.observations_sha256 !== "string" ||
    !/^[a-f0-9]{64}$/.test(result.observations_sha256)
  )
    throw new Error("Invalid native approval identity");
  return result;
}

function terminalPid(process: JsonObject, which: "child" | "foreground"): number | null {
  const direct = process[which + "_pid"];
  const nested = object(process[which])?.pid;
  if (direct !== undefined && nested !== undefined && direct !== nested) return null;
  const value = direct !== undefined ? direct : nested;
  return typeof value === "number" && Number.isSafeInteger(value) && value > 1 ? value : null;
}

/** Ignore transport-only null object fields without changing array positions. */
function normalizeObservation(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(normalizeObservation);
  const record = object(value);
  if (!record) return value;
  return Object.fromEntries(
    Object.entries(record)
      .filter(([, field]) => field !== null)
      .map(([key, field]) => [key, normalizeObservation(field)]),
  );
}

function blockWindow(block: string, rexSession: string): string {
  const reply = parseRexObject(runRex(["-s", rexSession, "block", "list", "--json"], 2000));
  if (!Array.isArray(reply?.blocks)) throw new Error("Rex block list unavailable");
  const targets = reply.blocks.map(object).filter((row) => row?.block_id === block);
  const window = targets[0]?.window_id;
  if (targets.length !== 1 || !safeId(window)) throw new Error("Rex block ownership unclear");
  return window;
}

/** Independently match trusted Action observations to the live terminal and foreground Codex process. */
export function identifySubmission(block: string, raw: string): Identity {
  const observations = requireObject(raw);
  const rexSession = observations.rex_session_id;
  if (
    !safeId(block) ||
    !safeId(rexSession) ||
    typeof observations.origin !== "string" ||
    !["key", "palette", "api"].includes(observations.origin) ||
    (observations.server !== undefined && observations.server !== null && observations.server !== "")
  )
    throw new Error("Unknown or nonlocal Rex approval target");
  if (process.env.REX_BLOCK && process.env.REX_BLOCK !== block)
    throw new Error("Rex block identity differs from the current terminal");

  const window = blockWindow(block, rexSession);
  const methods = ["process", "pwd", "input_mode"] as const;
  const verified: Record<string, JsonObject> = {};
  for (const method of methods) {
    const reply = parseRexObject(runRex(["block", "call", "-s", rexSession, "-b", block, method], 2000));
    if (
      !reply ||
      !object(observations[method]) ||
      canonicalJson(normalizeObservation(reply)) !== canonicalJson(normalizeObservation(observations[method]))
    )
      throw new Error("Rex target observations changed or are unavailable");
    verified[method] = reply;
  }
  const cwd = pwdPath(verified.pwd, verified.process);
  if (pwdPath(object(observations.pwd)!, object(observations.process)!) !== cwd)
    throw new Error("Unknown Rex terminal directory");
  const root = findWorkbenchRoot(cwd, true);
  if (findWorkbenchRoot(process.cwd(), true) !== root)
    throw new Error("Rex terminal and CLI workbench differ");
  const child = terminalPid(verified.process, "child");
  const foreground = terminalPid(verified.process, "foreground");
  if (
    !child ||
    !foreground ||
    terminalPid(object(observations.process)!, "child") !== child ||
    terminalPid(object(observations.process)!, "foreground") !== foreground ||
    !Object.keys(object(normalizeObservation(verified.input_mode)) ?? {}).length
  )
    throw new Error("Rex terminal process or input mode cannot be verified");

  const candidates = readSessions().filter(
    (record) =>
      record.block_id === block &&
      record.workbench_root === root &&
      record.process &&
      liveCodex(record.process),
  );
  const record = candidates[0];
  const proc = record?.process;
  if (
    candidates.length !== 1 ||
    !proc ||
    proc.pid !== foreground ||
    !processInTerminal(proc, child) ||
    blockWindow(block, rexSession) !== window
  )
    throw new Error("No unique live root Codex session in the target Rex terminal");
  return {
    name: record.name,
    session_id: record.session_id,
    workbench_root: root,
    block_id: block,
    process: proc,
    window_id: window,
    rex_session_id: rexSession,
    observations_sha256: sha256String(canonicalJson(normalizeObservation(observations))),
  };
}

function revalidateIdentity(expected: Identity, observations: string): void {
  const actual = identifySubmission(expected.block_id, observations);
  if (
    !sameTarget(expected, actual) ||
    expected.window_id !== actual.window_id ||
    expected.rex_session_id !== actual.rex_session_id ||
    expected.observations_sha256 !== actual.observations_sha256
  )
    throw new Error("Rex approval target changed");
}

function requirePending(target: Identity, directive: NativeDirective, fingerprint: string): void {
  const pending = readPending(target.workbench_root, target.session_id, directive);
  if (pending.unverified?.length) throw new Error("Approval verification unavailable");
  const items = directive.action === "approve" ? pending.pending : pending.revocable;
  if (
    pending.workbench_root !== target.workbench_root ||
    !items.some(
      (item) =>
        item.kind === directive.kind &&
        item.id === directive.id &&
        item.actions.includes(directive.action) &&
        item.fingerprint === fingerprint,
    )
  )
    throw new Error("Approval content or qualification changed");
}

export interface PrepareOptions {
  identity: string;
  observations: string;
  kind: string;
  id: string;
  action: string;
  fingerprint: string;
}

/** Recheck the displayed object and fixed target before publishing a one-use submission. */
export function prepareSubmission(options: PrepareOptions) {
  const target = requireIdentity(options.identity);
  const directive = nativeDirective(options.kind, options.id, options.action);
  if (!/^[a-f0-9]{64}$/.test(options.fingerprint)) throw new Error("Invalid approval fingerprint");
  revalidateIdentity(target, options.observations);
  requirePending(target, directive, options.fingerprint);
  let row: ReturnType<typeof prepareBinding>;
  try {
    row = prepareBinding(target, directive, options.fingerprint);
  } catch (error) {
    if (error instanceof BindingBusy) return { status: "busy" };
    throw error;
  }
  try {
    revalidateIdentity(target, options.observations);
    requirePending(target, directive, options.fingerprint);
    if (Date.now() >= row.deadline) throw new Error("Approval preparation expired");
  } catch (error) {
    cancelBinding(target, row.token);
    throw error;
  }
  return {
    status: "prepared",
    line: row.line,
    token: row.token,
    expires_at: Math.floor(row.deadline / 1000),
  };
}

/** Release an unsent preparation using its exact target and opaque token. */
export function cancelSubmission(identity: string, token: string) {
  cancelBinding(requireIdentity(identity), token);
  return { status: "cancelled" };
}
