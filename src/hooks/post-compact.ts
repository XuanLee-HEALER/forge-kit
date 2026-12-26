import { trimUtf8 } from "../ledger/memory/memory-text";
import {
  COMPACT_CONTEXT_MAX_BYTES,
  CORE_RULES,
  LOCAL_RULES_HEADER,
  LOCAL_RULES_REREAD,
  MEMORY_RESERVE_BYTES,
  readLocalRules,
  SECTION_SEPARATOR,
  selectLocalRules,
} from "./compact-rules";
import { logHookError } from "./diagnostics";
import { hasFocusedPhaseMemory, readHookMemory } from "./memory-context";

type CompactOptions = { sessionId?: string; cwd?: string; emergencyContext?: string };

const LOCAL_RULES_MAX_BYTES = 16384;
const TRUNCATION_NOTICE = "\n...(已截断，继续前请重读 AGENTS.local.md 全文)";

function truncateLocalRules(body: string): string {
  const bytes = Buffer.from(body, "utf8");
  if (bytes.length <= LOCAL_RULES_MAX_BYTES) return body;

  let end = LOCAL_RULES_MAX_BYTES - Buffer.byteLength(TRUNCATION_NOTICE);
  const newline = bytes.lastIndexOf(0x0a, end);
  if (newline >= 0) {
    end = newline;
  } else {
    // Back up to the start of any UTF-8 character that crosses the limit.
    while ((bytes[end] & 0xc0) === 0x80) end--;
  }
  return bytes.subarray(0, end).toString("utf8").trimEnd() + TRUNCATION_NOTICE;
}

/** Restore the standalone PostCompact event's local rules with its original budget. */
function legacyLocalRules(workbenchRoot: string): string {
  try {
    const body = readLocalRules(workbenchRoot)?.body.trim();
    return body ? LOCAL_RULES_HEADER + truncateLocalRules(body) : "";
  } catch {
    logHookError(workbenchRoot, "PostCompact local rules read failed");
    return "";
  }
}

/** Restore workbench rules even when ledger memory is unavailable or disabled. */
export function formatPostCompactMessage(
  workbenchRoot: string,
  ledgerEnabled: boolean,
  options: CompactOptions = {},
): string {
  if (ledgerEnabled) {
    try {
      if (hasFocusedPhaseMemory(workbenchRoot, options))
        return formatCompactSessionContext(workbenchRoot, true, options);
    } catch {
      logHookError(workbenchRoot, "PostCompact phase lookup failed");
    }
  }
  const sections = [CORE_RULES];
  const localRules = legacyLocalRules(workbenchRoot);
  if (localRules) sections.push(localRules);

  if (options.emergencyContext) sections.push(options.emergencyContext);

  if (ledgerEnabled) {
    try {
      const summary = readHookMemory(workbenchRoot, options);
      if (summary) sections.push(summary);
    } catch {
      logHookError(workbenchRoot, "PostCompact memory projection failed");
    }
  }

  return sections.join("\n\n");
}

/** Read selected local rules once, still allowing a reminder when only a prefix fits. */
function compactLocalRules(workbenchRoot: string) {
  try {
    const rules = readLocalRules(workbenchRoot);
    return rules ? selectLocalRules(rules.body) : undefined;
  } catch {
    logHookError(workbenchRoot, "PostCompact local rules read failed");
    return undefined;
  }
}

function budgetLocalRules(rules: ReturnType<typeof compactLocalRules>, byteBudget: number): string {
  if (!rules?.body) return "";
  const { body, marked } = rules;
  const bodyBudget = byteBudget - Buffer.byteLength(LOCAL_RULES_HEADER);
  if (marked && Buffer.byteLength(body) <= bodyBudget) return LOCAL_RULES_HEADER + body;
  if (bodyBudget < Buffer.byteLength(LOCAL_RULES_REREAD)) return "";
  const prefix = trimUtf8(body, bodyBudget - Buffer.byteLength(LOCAL_RULES_REREAD)).trimEnd();
  return LOCAL_RULES_HEADER + prefix + LOCAL_RULES_REREAD;
}

/** Build compact SessionStart context in priority order, counting every output byte. */
export function formatCompactSessionContext(
  workbenchRoot: string,
  ledgerEnabled: boolean,
  options: CompactOptions = {},
): string {
  const sections: string[] = [];
  let remaining = COMPACT_CONTEXT_MAX_BYTES;
  const available = () => remaining - (sections.length ? Buffer.byteLength(SECTION_SEPARATOR) : 0);
  const append = (section: string) => {
    if (!section) return;
    const bytes = Buffer.byteLength(section);
    if (bytes > available()) return;
    remaining = available() - bytes;
    sections.push(section);
  };

  const local = compactLocalRules(workbenchRoot);
  const minimumLocalBytes = local?.body
    ? Buffer.byteLength(SECTION_SEPARATOR + LOCAL_RULES_HEADER + LOCAL_RULES_REREAD)
    : 0;
  const reserve = ledgerEnabled ? MEMORY_RESERVE_BYTES : 0;
  const emergency = options.emergencyContext ?? "";
  const emergencyBudget =
    available() - Buffer.byteLength(SECTION_SEPARATOR + CORE_RULES) - minimumLocalBytes - reserve;
  if (emergency && Buffer.byteLength(emergency) > emergencyBudget) {
    const reminder = "… 应急状态详情请重查 forge guard break-glass status。";
    append(trimUtf8(emergency, emergencyBudget - Buffer.byteLength(reminder)) + reminder);
  } else append(emergency);
  append(CORE_RULES);

  const fullLocal = local?.marked && local.body ? LOCAL_RULES_HEADER + local.body : "";
  const localReserve =
    fullLocal && Buffer.byteLength(fullLocal + SECTION_SEPARATOR) <= available() - reserve
      ? Buffer.byteLength(fullLocal + SECTION_SEPARATOR)
      : minimumLocalBytes;

  if (ledgerEnabled && available() > localReserve) {
    try {
      append(readHookMemory(workbenchRoot, { ...options, byteBudget: available() - localReserve }));
    } catch {
      logHookError(workbenchRoot, "PostCompact memory projection failed");
    }
  }

  append(budgetLocalRules(local, available()));
  return sections.join(SECTION_SEPARATOR);
}
