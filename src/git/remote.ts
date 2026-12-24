import { parseGitRemoteRepo } from "../command-analysis/gh-remote";
import { runGit } from "./git";

/** Read the checkout's origin and return its hosted identity, or null for an unrecognized address. */
export function repoOrigin(dir: string) {
  const result = runGit(dir, ["remote", "get-url", "origin"], 3000);
  return result.code === 0 ? parseGitRemoteRepo(result.stdout) : null;
}
