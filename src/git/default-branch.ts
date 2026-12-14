import { isOid, runGit } from "./git";

/** Prove the live default branch from a remote HEAD symref and its advertised object. */
export function remoteDefaultBranch(dir: string, remote: string, timeoutMs = 3000): string | null {
  const result = runGit(dir, ["ls-remote", "--symref", "--", remote, "HEAD"], timeoutMs);
  if (result.code || result.termination) return null;
  let target: string | undefined;
  let head: string | undefined;
  for (const line of result.stdout.replace(/\n$/, "").split("\n")) {
    const [value, name, extra] = line.split("\t");
    if (extra !== undefined || !name) return null;
    if (value.startsWith("ref: refs/heads/") && name === "HEAD" && !target)
      target = value.slice("ref: ".length);
    else if (isOid(value) && name === "HEAD" && !head) head = value;
    else if (!isOid(value) || !name.startsWith("refs/")) return null;
  }
  if (!target || !head || runGit(dir, ["check-ref-format", target], timeoutMs).code) return null;
  return target.slice("refs/heads/".length);
}

/** Prove the live default at the unique push destination, which may differ from the fetch remote. */
export function pushRemoteDefaultBranch(dir: string, remote: string, timeoutMs = 3000): string | null {
  const args = ["remote", "get-url"];
  const push = runGit(dir, [...args, "--push", "--all", "--", remote], timeoutMs);
  if (push.termination) return null;
  if (!push.code) {
    const [url, ...others] = push.stdout.replace(/\n$/, "").split("\n");
    if (!url || others.length) return null;
    const fetch = runGit(dir, [...args, "--", remote], timeoutMs);
    if (!fetch.code && fetch.stdout === push.stdout) return remoteDefaultBranch(dir, remote, timeoutMs);
    // Passing the resolved push URL back to Git must not select another remote or apply another rewrite.
    const resolved = runGit(dir, ["ls-remote", "--get-url", "--", url], timeoutMs);
    if (resolved.code || resolved.stdout !== push.stdout) return null;
    return remoteDefaultBranch(dir, url, timeoutMs);
  }
  if (push.code !== 2) return null;
  // An unnamed repository operand uses the same read/write rewrite unless pushInsteadOf matches.
  const rewrites = runGit(dir, ["config", "--null", "--get-regexp", "^url\\..*\\.pushinsteadof$"], timeoutMs);
  if (rewrites.code > 1 || rewrites.termination) return null;
  if (
    rewrites.stdout
      .split("\0")
      .filter(Boolean)
      .some((record) => remote.startsWith(record.slice(record.indexOf("\n") + 1)))
  )
    return null;
  return remoteDefaultBranch(dir, remote, timeoutMs);
}

/** For local checkout policy, use origin's live default when configured and local proof otherwise. */
export function checkoutDefaultBranch(dir: string, timeoutMs = 3000): string | null {
  const remotes = runGit(dir, ["remote"], timeoutMs);
  if (remotes.code || remotes.termination) return null;
  return remotes.stdout.split("\n").includes("origin")
    ? remoteDefaultBranch(dir, "origin", timeoutMs)
    : repositoryDefaultBranch(dir);
}

/** Resolve a repository's default using the local remote HEAD or a verifiable conventional branch. */
export function repositoryDefaultBranch(dir: string): string | null {
  const prefix = "refs/remotes/origin/";
  const target = runGit(dir, ["symbolic-ref", "--quiet", prefix + "HEAD"], 3000);
  const exists = (ref: string) => runGit(dir, ["show-ref", "--verify", "--quiet", ref], 3000).code === 0;
  if (target.code === 0) {
    const ref = target.stdout.replace(/\n$/, "");
    return ref.startsWith(prefix) && exists(ref) ? ref.slice(prefix.length) || null : null;
  }
  if (target.code !== 1) return null;
  if (exists(prefix + "main") || exists("refs/heads/main")) return "main";
  if (exists(prefix + "master") || exists("refs/heads/master")) return "master";
  const configured = runGit(dir, ["config", "--get", "init.defaultBranch"], 3000);
  const branch = configured.stdout.replace(/\n$/, "");
  return !configured.code && branch && exists("refs/heads/" + branch) ? branch : null;
}
