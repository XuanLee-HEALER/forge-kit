import { trimUtf8 } from "../ledger/memory/memory-text";
import {
  COMPACT_CONTEXT_MAX_BYTES,
  CORE_RULES,
  LOCAL_RULES_HEADER,
  LOCAL_RULES_REREAD,
  readLocalRules,
  SECTION_SEPARATOR,
  selectLocalRules,
} from "./compact-rules";
import { logHookError } from "./diagnostics";
import { readHookMemory } from "./memory-context";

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

/** Keep the local heading and reread instruction intact when only a UTF-8 prefix fits. */
function budgetLocalRules(workbenchRoot: string, byteBudget: number): string {
  const bodyBudget = byteBudget - Buffer.byteLength(LOCAL_RULES_HEADER);
  if (bodyBudget <= 0) return "";
  try {
    const rules = readLocalRules(workbenchRoot);
    if (!rules) return "";
    const { body, marked } = selectLocalRules(rules.body);
    if (!body) return "";
    if (marked && Buffer.byteLength(body) <= bodyBudget) return LOCAL_RULES_HEADER + body;

    const prefix = trimUtf8(body, bodyBudget - Buffer.byteLength(LOCAL_RULES_REREAD)).trimEnd();
    return prefix ? LOCAL_RULES_HEADER + prefix + LOCAL_RULES_REREAD : "";
  } catch {
    logHookError(workbenchRoot, "PostCompact local rules read failed");
    return "";
  }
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

  append(trimUtf8(options.emergencyContext ?? "", available()));
  append(trimUtf8(CORE_RULES, available()));

  if (ledgerEnabled && available() > 0) {
    try {
      append(readHookMemory(workbenchRoot, { ...options, byteBudget: available() }));
    } catch {
      logHookError(workbenchRoot, "PostCompact memory projection failed");
    }
  }

  append(budgetLocalRules(workbenchRoot, available()));
  return sections.join(SECTION_SEPARATOR);
}
