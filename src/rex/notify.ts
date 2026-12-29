import { writeSync } from "node:fs";
import { redactAuditText } from "../shared/redact";
import { writeNotifyDevice } from "./notify-device";
import { resolveNotifyTarget } from "./notify-target";
import { inRex } from "./process";

/** Emit best-effort Rex program status independently of machine-readable stdout. */
export function notifyRex(
  state: "blocked" | "working" | "clear",
  kind?: "permission" | "question",
  message?: string,
): void {
  if (!inRex() || process.env.CI) return;
  try {
    const fallback =
      kind === "question" ? "Forge is waiting for an answer" : "Forge requires operator attention";
    const safe = redactAuditText(message ?? fallback)
      .replace(/[\x00-\x1f\x7f-\x9f]/g, "")
      .slice(0, 256);
    const fields =
      state === "blocked"
        ? `state=blocked:kind=${kind ?? "permission"}:app=forge:msg=${Buffer.from(safe).toString("base64")}`
        : `state=${state}:app=forge`;
    const data = Buffer.from(`\x1b]7501;${fields}\x1b\\`);
    if (process.stderr.isTTY) writeSync(2, data);
    else {
      const path = resolveNotifyTarget();
      if (path) writeNotifyDevice(path, data);
    }
  } catch {
    // A terminal error cannot change the operation's outcome.
  }
}
