import type { Command } from "commander";

/** Register the read-only pending projection on the existing Commander tree. */
export function registerPending(rex: Command) {
  rex
    .command("pending")
    .description("List pending approvals and revocable authorizations")
    .option("--json", "Output JSON")
    .option("--session <session-id>", "Filter session-specific revocation eligibility")
    .action(async (options: { json?: boolean; session?: string }) => {
      const { readPending } = await import("./pending");
      const { findWorkbenchRoot } = await import("../workbench/config");
      const result = readPending(findWorkbenchRoot(), options.session);
      if (options.json) console.log(JSON.stringify(result));
      else if (!result.pending.length && !result.revocable.length)
        console.log("No pending approvals or revocable authorizations.");
      else
        for (const [label, items] of [
          ["Pending", result.pending],
          ["Revocable", result.revocable],
        ] as const) {
          console.log(label);
          for (const item of items) console.log(JSON.stringify(item));
        }
    });
}
