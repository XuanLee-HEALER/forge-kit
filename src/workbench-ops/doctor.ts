import { resolve } from "node:path";
import { rexStatus } from "../rex/status";
import { findWorkbenchRoot } from "../workbench/config";
import { inspectWorkbenchConfiguration, type ExtensionHint } from "../workbench/doctor";
import type { VerificationHygiene } from "../workbench/doctor-hygiene";
import type { DoctorIssue } from "../workbench/doctor-skills";
import { inspectLedger } from "../ledger/maintenance/doctor";
import { Ledger } from "../ledger/store";
export type { DoctorIssue } from "../workbench/doctor-skills";
export { checkCodexHooksTrust } from "../workbench/doctor-hooks-trust";

export function doctorWorkbench(targetDir?: string): {
  ok: boolean;
  root: string;
  issues: DoctorIssue[];
  extension_hints: ExtensionHint[];
  verification_hygiene: VerificationHygiene[];
  rex: ReturnType<typeof rexStatus>;
} {
  const rex = rexStatus();
  let root = resolve(targetDir ?? process.cwd());
  const issues: DoctorIssue[] = [];
  try {
    root = findWorkbenchRoot(targetDir, targetDir !== undefined);
    const instance = inspectWorkbenchConfiguration(root, issues);
    if (instance.ok) {
      try {
        const ledger = new Ledger(root, { readonly: true });
        try {
          inspectLedger(ledger, instance.warnTotalMb, issues, instance.hygiene);
        } finally {
          ledger.closeDb();
        }
      } catch (e) {
        issues.push({ level: "error", check: "ledger", message: `Ledger check failed: ${String(e)}` });
      }
    }
    return {
      root,
      rex,
      issues,
      extension_hints: instance.hints,
      verification_hygiene: instance.hygiene,
      ok: instance.ok && !issues.some((i) => i.level === "error"),
    };
  } catch (e) {
    return {
      root,
      rex,
      ok: false,
      extension_hints: [],
      verification_hygiene: [],
      issues: [
        ...issues,
        {
          level: "error",
          check: "configuration",
          message: String(e) + "; repair the indicated path and retry",
        },
      ],
    };
  }
}
