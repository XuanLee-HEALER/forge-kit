import { CORE_RULES, LOCAL_RULES_HEADER, readLocalRules } from "./compact-rules";
import { logHookError } from "./diagnostics";
import { readHookMemory } from "./memory-context";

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
  options: { sessionId?: string; cwd?: string; emergencyContext?: string } = {},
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
