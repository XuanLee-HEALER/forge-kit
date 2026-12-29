/** Gate automatic registration before resolving or opening any user-state path. */
export function autoRegisterWorkbench(root: string, enabled = true): void {
  const env = process.env;
  if (!enabled || env.FORGE_UI_DISABLE_REGISTRY === "1") return;
  const testEntry = /(?:[._](?:test|spec))\.[cm]?[jt]sx?$/.test(process.argv[1] ?? "");
  if (!env.FORGE_UI_REGISTRY && (env.CI || env.BUN_ENV === "test" || env.NODE_ENV === "test" || testEntry))
    return;
  try {
    const { registerInstance, registryPath } = require("./registry") as typeof import("./registry");
    registerInstance(registryPath(), root);
  } catch {
    console.error(
      "Warning: could not register the workbench for Forge UI. Check the registry or run forge ui register.",
    );
  }
}
