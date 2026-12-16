import { type GitRunResult, isOid, processTimeRemaining, runGit } from "./git";

export type DefaultBranchProof =
  | { status: "ok"; branch: string; mirror: boolean }
  | { status: "destination-unproven" | "branch-unproven" | "timeout"; remote?: string; mirror?: boolean };

type Query = ReturnType<typeof branchQuery>;
type Rewrite = { prefix: string; replacement: string };
const defaultBudgetMs = 10_000;
const heads = "refs/heads/";
const nonzeroOid = (oid: string) => isOid(oid) && /[1-9a-f]/.test(oid);
const singleLine = (stdout: string) => /^([^\r\n\0]+)\n$/.exec(stdout)?.[1];

function branchQuery(dir: string, timeoutMs: number) {
  const deadline = Date.now() + Math.min(timeoutMs, defaultBudgetMs, processTimeRemaining());
  let timedOut = false;
  function run(args: string[], localOnly = true): GitRunResult {
    const remaining = Math.min(deadline - Date.now(), processTimeRemaining());
    if (timedOut || !(remaining > 0)) {
      timedOut = true;
      return { code: 1, stdout: "", stderr: "" };
    }
    const result = runGit(dir, args, remaining, localOnly);
    if (result.termination?.startsWith("Process timed out") || Date.now() >= deadline) timedOut = true;
    return timedOut ? { code: 1, stdout: "", stderr: "" } : result;
  }
  return {
    run,
    failure(
      status: "destination-unproven" | "branch-unproven",
      remote?: string,
      mirror?: boolean,
    ): DefaultBranchProof {
      return { status: timedOut ? "timeout" : status, remote, mirror };
    },
  };
}

/** Preserve include order and duplicate values while reading Git's effective configuration. */
function readConfig({ run }: Query) {
  const result = run([
    "config",
    "--includes",
    "--show-scope",
    "--null",
    "--get-regexp",
    "^(remote\\..*|url\\..*\\.(insteadof|pushinsteadof))$",
  ]);
  if (result.termination || result.code > 1 || (result.code === 1 && (result.stdout || result.stderr)))
    return null;
  const entries = result.stdout.split("\0");
  if (entries.pop() !== "" || entries.length % 2) return null;
  const remotes = new Map<string, Map<string, string[]>>();
  const repositoryUrls = new Set<string>();
  const rewrites: Rewrite[] = [];
  const fetchRewrites: Rewrite[] = [];
  for (let index = 0; index < entries.length; index += 2) {
    const scope = entries[index];
    const entry = entries[index + 1];
    const split = entry.indexOf("\n");
    const key = split < 0 ? entry : entry.slice(0, split);
    const value = split < 0 ? undefined : entry.slice(split + 1);
    const dot = key.lastIndexOf(".");
    const section = key.slice(0, dot);
    const field = key.slice(dot + 1);
    if (section.startsWith("remote.") && section.length > 7) {
      const name = section.slice(7);
      const fields = remotes.get(name) ?? new Map<string, string[]>();
      const values = fields.get(field) ?? [];
      if (value === undefined && (field === "url" || field === "pushurl")) return null;
      if (field === "url" && (scope === "local" || scope === "worktree")) repositoryUrls.add(name);
      values.push(value ?? "true");
      fields.set(field, values);
      remotes.set(name, fields);
    } else if (section.startsWith("url.") && (field === "insteadof" || field === "pushinsteadof")) {
      if (value === undefined) return null;
      const rules = field === "insteadof" ? fetchRewrites : rewrites;
      rules.push({ prefix: value, replacement: section.slice(4) });
    }
  }
  return { remotes, repositoryUrls, rewrites, fetchRewrites };
}

/** Resolve the tracked HEAD and verify its exact target with Git's ref backend. */
function localRemoteHead({ run }: Query, remote: string, remotes: ReadonlyMap<string, unknown>) {
  const prefix = "refs/remotes/" + remote + "/";
  const result = run(["symbolic-ref", "--quiet", "--no-recurse", prefix + "HEAD"]);
  const target = !result.code && !result.termination && singleLine(result.stdout);
  const belongsToRemote = (ref: string) => {
    if (!ref.startsWith(prefix) || ref.length === prefix.length || ref === prefix + "HEAD") return false;
    for (const name of remotes.keys()) {
      if (name.startsWith(remote + "/") && ref.startsWith("refs/remotes/" + name + "/")) return false;
    }
    return true;
  };
  if (!target || !belongsToRemote(target)) return null;
  const found = run([
    "for-each-ref",
    "--count=1",
    "--format=%(refname)%00%(objectname)%00%(symref)",
    "--",
    target,
  ]);
  if (found.code || found.termination || !found.stdout.endsWith("\n")) return null;
  const [ref, oid, final, extra] = found.stdout.slice(0, -1).split("\0");
  if (ref !== target || !nonzeroOid(oid) || final === undefined || extra !== undefined) return null;
  if (final) {
    const visited = new Set<string>();
    let current = target;
    while (current !== final) {
      if (!belongsToRemote(current) || visited.has(current)) return null;
      visited.add(current);
      const link = run(["symbolic-ref", "--quiet", "--no-recurse", current]);
      const next = !link.code && !link.termination && singleLine(link.stdout);
      if (!next) return null;
      current = next;
    }
    if (!belongsToRemote(final)) return null;
  }
  return target.slice(prefix.length);
}

/** Require one complete advertised HEAD proof, regardless of the direction selecting the operand. */
function remoteHead({ run }: Query, destination: string) {
  const result = run(["ls-remote", "--symref", "--", destination, "HEAD"], false);
  if (result.code || result.termination || !result.stdout.endsWith("\n")) return null;
  let target: string | undefined;
  let head: string | undefined;
  for (const line of result.stdout.slice(0, -1).split("\n")) {
    const [value, name, extra] = line.split("\t");
    if (extra !== undefined || !name) return null;
    if (value.startsWith("ref: " + heads) && name === "HEAD" && !target) {
      target = value.slice("ref: ".length);
    } else if (nonzeroOid(value) && name === "HEAD" && !head) {
      head = value;
    } else if (!nonzeroOid(value) || !name.startsWith("refs/")) return null;
  }
  if (!target || !head || run(["check-ref-format", target]).code) return null;
  return target.slice(heads.length);
}

function pushRewrite(operand: string, rewrites: Rewrite[]) {
  let length = -1;
  const destinations = new Set<string>();
  for (const { prefix, replacement } of rewrites) {
    if (prefix.length < length || !operand.startsWith(prefix)) continue;
    if (prefix.length > length) destinations.clear();
    length = prefix.length;
    destinations.add(replacement + operand.slice(length));
  }
  return destinations;
}

/** Explicit addresses passed to ls-remote may otherwise be reinterpreted as names or rewritten again. */
function safeAddress({ run }: Query, address: string) {
  if (!address || /[\r\n\0]/.test(address)) return false;
  const named = run(["remote", "get-url", "--", address]);
  if (named.code !== 2 || named.termination) return false;
  const resolved = run(["ls-remote", "--get-url", "--", address]);
  return !resolved.code && !resolved.termination && singleLine(resolved.stdout) === address;
}

function resolveDefaultBranch(
  dir: string,
  operand: string,
  direction: "fetch" | "push",
  timeoutMs: number,
  options?: { allowLocalRepository?: boolean; rejectMirror?: boolean },
): DefaultBranchProof {
  const query = branchQuery(dir, timeoutMs);
  const { run } = query;
  const config = readConfig(query);
  if (!config || !operand || /[\r\n\0]/.test(operand)) return query.failure("destination-unproven");
  const fields = config.remotes.get(operand);
  let mirror = false;
  if (fields?.has("mirror")) {
    const result = run(["config", "--type=bool", "--get", "remote." + operand + ".mirror"]);
    if (result.code || result.termination || !/^(true|false)\n$/.test(result.stdout))
      return query.failure("destination-unproven");
    mirror = result.stdout === "true\n";
    if (mirror && options?.rejectMirror) return query.failure("destination-unproven", undefined, mirror);
  }
  const rawFetch = fields?.get("url") ?? [];
  const rawPush = fields?.get("pushurl") ?? [];
  const rewritten =
    !rawPush.length && rawFetch.some((url) => config.rewrites.some(({ prefix }) => url.startsWith(prefix)));
  const [address] = rawFetch;
  const sameAddress =
    rawFetch.length === 1 &&
    !!address &&
    !/[\r\n\0]/.test(address) &&
    config.repositoryUrls.has(operand) &&
    !rawPush.length &&
    !mirror &&
    !rewritten &&
    !config.fetchRewrites.some(({ prefix }) => address.startsWith(prefix));
  const diagnosticName = /^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(operand) ? operand : undefined;
  if (sameAddress) {
    const branch = localRemoteHead(query, operand, config.remotes) ?? remoteHead(query, operand);
    return branch
      ? { status: "ok", branch, mirror }
      : query.failure("branch-unproven", diagnosticName, mirror);
  }
  const fetchResult = run(["remote", "get-url", "--", operand]);
  const fetch = !fetchResult.code && !fetchResult.termination && singleLine(fetchResult.stdout);
  const unnamed = fetchResult.code === 2 && !fetchResult.termination && !fields;
  if (unnamed && options?.allowLocalRepository && operand === "origin") {
    const result = run(["remote"]);
    if (result.code || result.termination) return query.failure("destination-unproven");
    if (!result.stdout.split("\n").includes("origin")) {
      const branch = localRepositoryHead(run);
      return branch ? { status: "ok", branch, mirror: false } : query.failure("branch-unproven");
    }
  }
  if (unnamed && !options?.allowLocalRepository) {
    const rewrites = pushRewrite(operand, config.rewrites);
    if (rewrites.size > 1) return query.failure("destination-unproven");
    const rawAddress = rewrites.values().next().value;
    const resolved = rawAddress === undefined ? run(["ls-remote", "--get-url", "--", operand]) : null;
    const bareAddress =
      rawAddress ??
      (resolved && !resolved.code && !resolved.termination ? singleLine(resolved.stdout) : undefined);
    if (!bareAddress || !safeAddress(query, bareAddress)) return query.failure("destination-unproven");
    const branch = remoteHead(query, bareAddress);
    return branch ? { status: "ok", branch, mirror: false } : query.failure("branch-unproven");
  }
  if (!fetch) return query.failure("destination-unproven");
  const pushResult = run(["remote", "get-url", "--push", "--all", "--", operand]);
  const push = !pushResult.code && !pushResult.termination && singleLine(pushResult.stdout);
  if (!push && direction === "push") return query.failure("destination-unproven", undefined, mirror);
  const independent = rawPush.some((url) => url !== rawFetch[0]);
  const local = rawFetch.length > 0 && !mirror && push === fetch && !independent && !rewritten;
  const diagnosticRemote = local ? diagnosticName : undefined;
  const tracked = local ? localRemoteHead(query, operand, config.remotes) : null;
  if (tracked) return { status: "ok", branch: tracked, mirror };
  const useNamed = direction === "fetch" || push === fetch;
  const destination = useNamed ? operand : push;
  if (!destination || (!useNamed && !safeAddress(query, destination)))
    return query.failure("destination-unproven", diagnosticRemote, mirror);
  const branch = remoteHead(query, destination);
  return branch
    ? { status: "ok", branch, mirror }
    : query.failure("branch-unproven", diagnosticRemote, mirror);
}

/** Prove the checkout's origin push default, retaining local conventions when origin is absent. */
export function proveCheckoutDefaultBranch(dir: string, timeoutMs = defaultBudgetMs): DefaultBranchProof {
  return resolveDefaultBranch(dir, "origin", "push", timeoutMs, { allowLocalRepository: true });
}

/** Prove the requested push default for Guard and report mirrored pushes without a network query. */
export function provePushRemoteDefaultBranch(
  dir: string,
  remote: string,
  timeoutMs = defaultBudgetMs,
): DefaultBranchProof {
  return resolveDefaultBranch(dir, remote, "push", timeoutMs, { rejectMirror: true });
}

/** Prove the unique push destination, including when fetch uses a different address. */
export function pushRemoteDefaultBranch(
  dir: string,
  remote: string,
  timeoutMs = defaultBudgetMs,
): string | null {
  const proof = resolveDefaultBranch(dir, remote, "push", timeoutMs);
  return proof.status === "ok" ? proof.branch : null;
}

/** Protect the origin push destination while retaining a nullable result for attachment checks. */
export function checkoutDefaultBranch(dir: string, timeoutMs = defaultBudgetMs): string | null {
  const proof = proveCheckoutDefaultBranch(dir, timeoutMs);
  return proof.status === "ok" ? proof.branch : null;
}

/** Prove the origin fetch default for delivery checks, sharing local proof when read and write agree. */
export function originFetchDefaultBranch(dir: string, timeoutMs = defaultBudgetMs): string | null {
  const proof = resolveDefaultBranch(dir, "origin", "fetch", timeoutMs);
  return proof.status === "ok" ? proof.branch : null;
}

/** Prove the live fetch default from a remote HEAD symref and its advertised object. */
export function remoteDefaultBranch(dir: string, remote: string, timeoutMs = defaultBudgetMs): string | null {
  return remoteHead(branchQuery(dir, timeoutMs), remote);
}

function localRepositoryHead(run: Query["run"]): string | null {
  const prefix = "refs/remotes/origin/";
  const target = run(["symbolic-ref", "--quiet", prefix + "HEAD"]);
  const exists = (ref: string) => run(["show-ref", "--verify", "--quiet", ref]).code === 0;
  if (target.code === 0) {
    const ref = target.stdout.replace(/\n$/, "");
    return ref.startsWith(prefix) && exists(ref) ? ref.slice(prefix.length) || null : null;
  }
  if (target.code !== 1 || target.termination) return null;
  if (exists(prefix + "main") || exists("refs/heads/main")) return "main";
  if (exists(prefix + "master") || exists("refs/heads/master")) return "master";
  const configured = run(["config", "--get", "init.defaultBranch"]);
  const branch = configured.stdout.replace(/\n$/, "");
  return !configured.code && branch && exists("refs/heads/" + branch) ? branch : null;
}

/** Resolve a repository's default using the local remote HEAD or a verifiable conventional branch. */
export function repositoryDefaultBranch(dir: string): string | null {
  return localRepositoryHead(branchQuery(dir, 3000).run);
}
