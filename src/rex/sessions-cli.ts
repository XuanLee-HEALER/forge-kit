import type { Command } from "commander";

function positiveInt(value: string): number {
  const parsed = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(parsed) || parsed < 1)
    throw new Error("Expected a positive integer");
  return parsed;
}

/** Register the read-only history query. Help performs no I/O. */
export function registerSessions(rex: Command): void {
  rex
    .command("sessions [query...]")
    .description("Find registered Codex sessions and their Forge task and audit associations")
    .option("--days <N>", "Only sessions started in the past N days", positiveInt)
    .option("--dir <filter>", "Filter by working directory")
    .option("--limit <N>", "Limit results", positiveInt)
    .option("--json", "Output JSON")
    .action(
      async (query: string[], opts: { days?: number; dir?: string; limit?: number; json?: boolean }) => {
        const { querySessions, renderSessions } = await import("./session-query");
        const { readSessions } = await import("./sessions");
        const rows = querySessions(readSessions(), query, opts);
        console.log(opts.json ? JSON.stringify(rows, null, 2) : renderSessions(rows));
      },
    );
}
