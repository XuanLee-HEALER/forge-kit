// Cobra/pflag options that consume a separate value before or between command operands.
const valueFlags = new Set([
  "--as",
  "--as-group",
  "--as-uid",
  "--cache-dir",
  "--certificate-authority",
  "--client-certificate",
  "--client-key",
  "--cluster",
  "--context",
  "--kubeconfig",
  "--namespace",
  "--password",
  "--profile",
  "--profile-output",
  "--request-timeout",
  "--server",
  "--tls-server-name",
  "--token",
  "--user",
  "--username",
  "--v",
  "--vmodule",
  "--chunk-size",
  "--dry-run",
  "--field-manager",
  "--field-selector",
  "--filename",
  "--from-env-file",
  "--from-file",
  "--from-literal",
  "--grace-period",
  "--kustomize",
  "--output",
  "--override-type",
  "--overrides",
  "--patch",
  "--patch-file",
  "--prune-allowlist",
  "--selector",
  "--subresource",
  "--template",
  "--timeout",
  "--type",
  "-f",
  "-k",
  "-l",
  "-n",
  "-o",
  "-p",
  "-s",
  "-v",
]);
const secretOperations = new Set([
  "get",
  "list",
  "describe",
  "edit",
  "patch",
  "apply",
  "delete",
  "create",
  "replace",
  "label",
  "annotate",
]);

/** Inspect a single kubectl invocation after Shell AST parsing. */
export function isSensitiveKubectl(args: readonly string[]): boolean {
  let operation: string | undefined;
  let options = true;
  const resources: string[] = [];
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (options && arg === "--") {
      options = false;
      continue;
    }
    if (options && arg.startsWith("-") && arg !== "-") {
      const flag = arg.split("=", 1)[0];
      if (flag === "--raw") return true;
      if (flag === arg && valueFlags.has(flag)) index++;
      continue;
    }
    if (operation === undefined) operation = arg;
    else resources.push(arg);
  }
  if (operation === "port-forward") return true;
  if (!operation || !secretOperations.has(operation) || !resources.length) return false;
  // The first argument may be a resource list or resource/name. Subsequent standalone
  // arguments can be names (including the literal name "secret") rather than resource types.
  return (
    resources[0].split(",").some((resource) => /^secrets?(?:[./]|$)/i.test(resource)) ||
    resources.slice(1).some((resource) => /^secrets?(?:\.[^/]+)?\/[^/]+$/i.test(resource))
  );
}
