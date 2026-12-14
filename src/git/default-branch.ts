import { runGit } from "./git";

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
