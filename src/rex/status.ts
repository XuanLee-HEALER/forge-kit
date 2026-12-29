import { rexAskDisabled } from "./ask-switch";
import { managedStatus } from "./installation";
import { daemonAskContext, inRex, parseRexObject, rexActionArgs, runRex } from "./process";

/** Verify the live API and loaded Action through bounded, read-only probes. */
export function rexStatus(deadline = Date.now() + 2500, cwd = process.cwd()) {
  const disabled = rexAskDisabled();
  const managed = managedStatus();
  const daemon = daemonAskContext(cwd, deadline);
  const environment = inRex() || daemon;
  const version = runRex(["version"], Math.min(700, deadline - Date.now()));
  const cli = {
    available: version.status === "ok" && Boolean(version.stdout.trim()),
    version: version.status === "ok" ? version.stdout.trim() || null : null,
  };
  const identity =
    cli.available && environment ? runRex(["whoami", "--json"], Math.min(700, deadline - Date.now())) : null;
  const identified = identity && parseRexObject(identity);
  const localContext = Boolean(identified || daemon);
  const revisionFromVersion = cli.version?.match(/(?:rev(?:ision)?\.?\s*[:=]?\s*)(\d+)/i)?.[1];
  let revision =
    Number(
      identified?.api_revision ?? identified?.apiRevision ?? identified?.revision ?? revisionFromVersion ?? 0,
    ) || null;
  const probe =
    !disabled &&
    cli.available &&
    environment &&
    localContext &&
    managed.complete &&
    (revision === null || revision >= 17)
      ? parseRexObject(
          runRex(
            rexActionArgs("forge_ask_pick", { probe: true, cwd }, Math.min(deadline, Date.now() + 1200)),
            Math.min(700, deadline - Date.now()),
          ),
        )
      : null;
  if (typeof probe?.revision === "number") revision = probe.revision;
  const custom_ui =
    revision !== null &&
    revision >= 17 &&
    (probe?.status !== "unsupported" || probe.client_unsupported === true);
  const ask_attemptable = Boolean(
    cli.available &&
      environment &&
      localContext &&
      managed.complete &&
      custom_ui &&
      (probe?.status === "available" || probe?.status === "unverified"),
  );
  // A previously loaded Action may still report "available" without a live client proof.
  const ask_available = ask_attemptable && probe?.status === "available" && probe.client_verified === true;
  const reason = disabled
    ? "disabled"
    : !cli.available
      ? version.status === "no_cli"
        ? "missing_cli"
        : "cli_failed"
      : !environment
        ? "not_rex"
        : !localContext || probe?.status === "no_client"
          ? "no_client"
          : probe?.status === "failed"
            ? "failed"
            : (revision !== null && !custom_ui) || probe?.status === "unsupported"
              ? "unsupported"
              : !managed.complete
                ? "not_installed"
                : !ask_attemptable
                  ? "not_loaded"
                  : ask_available
                    ? "available"
                    : "unverified";
  const detail = typeof probe?.detail === "string" ? probe.detail : null;
  return {
    in_rex: environment,
    cli,
    api: { revision, custom_ui },
    managed,
    ask_attemptable,
    ask_available,
    reason,
    detail,
  };
}

/** A Guard probe is optional and must leave time to return its ordinary result. */
export function rexAskAvailable(deadline: number, cwd: string): boolean {
  if (rexAskDisabled()) return false;
  if (!managedStatus().complete || deadline - Date.now() < 200) return false;
  if (!inRex() && !daemonAskContext(cwd, deadline - 100)) return false;
  return rexStatus(deadline - 100, cwd).ask_available;
}
