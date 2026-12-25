import type { Command } from "commander";

/** Register the shared, read-only JSON projection used by navigation Actions. */
export function registerNavigation(rex: Command): void {
  rex
    .command("navigation")
    .description("Read active tasks, parent candidates and available navigation targets")
    .option("--json", "Output JSON")
    .option("--root-only", "Resolve the current workbench without querying tasks")
    .addHelpText(
      "after",
      `
Run from a workbench directory or its subdirectory. --root-only returns {workbench_root}.
The full JSON projection adds tasks (OPEN and HANDED_OFF), parents (top-level candidates),
and observatory (URL or null). Each task contains IDs, title, status, endpoint,
verification_depth, open_blockers, updated_at, gaps, resources and brief.
Empty groups are arrays; unavailable resources are omitted. Each resource has label and target.`,
    )
    .action(async (values: { rootOnly?: boolean }) => {
      const { readNavigation } = await import("./navigation-query");
      console.log(JSON.stringify(await readNavigation(!!values.rootOnly)));
    });
}
