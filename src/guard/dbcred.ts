import {
  productionHosts,
  isProductionDb,
  loadDbEnvironments,
  loadWorkbenchConfig,
} from "../workbench/config";

export function formatDbCred(
  root: string,
  envName: string,
  mode: "ro" | "rw" = "ro",
  _runbook?: string,
  session?: string,
): string {
  try {
    const environments = loadDbEnvironments(root, { strict: true });
    const entry = environments[envName];
    if (!entry || (mode === "ro" && !Object.hasOwn(entry, "ro") && Object.hasOwn(entry, "rw")))
      throw new Error();
    const forgeSession = process.env.FORGE_SESSION_ID;
    const trusted = forgeSession?.trim() ? forgeSession : process.env.CODEX_SESSION_ID;
    if (trusted !== undefined && session !== undefined && trusted !== session) throw new Error();
    if (
      mode === "rw" &&
      isProductionDb(envName, entry, productionHosts(loadWorkbenchConfig(root), environments))
    )
      throw new Error();
    const pair = Object.hasOwn(entry, mode) ? entry[mode] : entry;
    if (
      typeof pair?.user !== "string" ||
      !pair.user ||
      (pair.password !== undefined && typeof pair.password !== "string")
    )
      throw new Error();
    return encodeURIComponent(pair.user) + ":" + encodeURIComponent(pair.password ?? "");
  } catch {
    throw new Error(
      "Credentials unavailable or access denied. The authorized ship executor supports exact production SQL for PostgreSQL.",
    );
  }
}

export function reportDbCredFailure(): void {
  console.error(
    "Credentials unavailable. Use forge dbcred <env> --ro for production reads. Run authorized production writes through forge ship. For a non-production account, use forge dbcred <env> [--ro | --rw].",
  );
  process.exitCode = 1;
}

export function runDbCredCli(
  root: string,
  env: string,
  values: { ro?: boolean; rw?: boolean; runbook?: string; session?: string },
): void {
  try {
    if (values.ro && values.rw) throw new Error();
    process.stdout.write(formatDbCred(root, env, values.rw ? "rw" : "ro", values.runbook, values.session));
  } catch {
    reportDbCredFailure();
  }
}
