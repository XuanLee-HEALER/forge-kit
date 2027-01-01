import { notifyRex } from "../rex/notify";
import type { Command } from "commander";
import { currentWorkbench } from "../cli-base/cli-options";
import type { BreakGlassRecord } from "../ledger/break-glass";

function displayRecord(record: BreakGlassRecord & { expired: boolean }): string {
  return [
    record.break_glass_id,
    record.status,
    record.expired ? "到期待结账" : null,
    record.reason,
    record.expires_at && `有效期至 ${record.expires_at}`,
    record.exit_summary,
  ]
    .filter(Boolean)
    .join(" · ");
}

const jsonContractHelp =
  "See “应急 JSON 输出” in the offline book shipped with the full release (dist/docs/02-workflow/delivery-and-guard.html).";

/** Register the four emergency commands without opening the ledger or reading stdin during help. */
export function registerBreakGlassCommands(guard: Command): void {
  const emergency = guard.command("break-glass").description("Prepare, inspect, or close an emergency mode");
  emergency
    .command("prepare")
    .description("Prepare an emergency record for activation by a human prompt")
    .requiredOption("--reason <text>", "Reason for entering emergency mode")
    .option("--ttl <minutes>", "Privilege duration in minutes (1–60)", "15")
    .action(async ({ reason, ttl }: { reason: string; ttl: string }) => {
      const root = await currentWorkbench();
      const { prepareBreakGlass } = await import("../ledger/break-glass");
      const record = prepareBreakGlass(root, reason, /^\d+$/.test(ttl) ? Number(ttl) : NaN);
      console.log(`${record.break_glass_id} · PREPARED · ${record.ttl_minutes} min`);
      console.log(`进入应急模式 ${record.break_glass_id}`);
      notifyRex("blocked", "permission");
    });

  emergency
    .command("status")
    .description("Show the current prepared or active emergency record")
    .option("--json", "Print {current: record | null}")
    .addHelpText("after", `\n${jsonContractHelp}`)
    .action(async ({ json }: { json?: boolean }) => {
      const root = await currentWorkbench();
      const { readBreakGlass, breakGlassExpired, breakGlassLockMessage } = await import(
        "../ledger/break-glass"
      );
      const record = readBreakGlass(root);
      const current = record && { ...record, expired: breakGlassExpired(record) };
      if (json) console.log(JSON.stringify({ current }));
      else if (current) {
        console.log(displayRecord(current));
        if (current.status === "ACTIVE") console.log(breakGlassLockMessage(current));
      } else console.log("No prepared or active break-glass record.");
    });

  emergency
    .command("list")
    .description("List emergency records and redacted command receipts")
    .option("--json", "Print {records: [...]} with command receipts")
    .addHelpText("after", `\n${jsonContractHelp}`)
    .action(async ({ json }: { json?: boolean }) => {
      const root = await currentWorkbench();
      const { listBreakGlass, breakGlassExpired } = await import("../ledger/break-glass");
      const records = listBreakGlass(root).map((record) => ({
        ...record,
        expired: breakGlassExpired(record),
      }));
      if (json) console.log(JSON.stringify({ records }));
      else if (!records.length) console.log("No break-glass records.");
      else
        for (const record of records) {
          console.log(displayRecord(record));
          for (const { ts, cwd, command, exit_code } of record.commands)
            console.log(`  ${ts} · ${cwd} · exit ${exit_code ?? "unknown"} · ${command}`);
        }
    });

  emergency
    .command("exit <bg-id>")
    .description("Close the active emergency and release the global lock")
    .requiredOption("--summary <text>", "Emergency outcome and follow-up summary")
    .action(async (id: string, { summary }: { summary: string }) => {
      const root = await currentWorkbench();
      const { exitBreakGlass } = await import("../ledger/break-glass");
      const record = exitBreakGlass(root, id, summary);
      console.log(`${record.break_glass_id} · CLOSED · ${record.exited_at}`);
    });
}
