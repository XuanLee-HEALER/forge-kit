import type { Command } from "commander";

/** Register the shared, read-only JSON projection used by navigation Actions. */
export function registerNavigation(rex: Command): void {
  rex
    .command("navigation")
    .description("Read active tasks, parent candidates and available navigation targets")
    .option("--json", "Output JSON")
    .option("--root-only", "Resolve the current workbench without querying tasks")
    .action(async (values: { rootOnly?: boolean }) => {
      const { readNavigation } = await import("./navigation-query");
      console.log(JSON.stringify(await readNavigation(!!values.rootOnly)));
    });
}
