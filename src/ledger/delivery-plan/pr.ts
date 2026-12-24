import { repoOrigin } from "../../git/remote";
import { isOid, checkoutEnvironment, runProcess } from "../../git/git";

export class PrUnavailable extends Error {}

/** Return the number of a canonical PR URL belonging to the expected origin. */
export function originPrNumber(origin: NonNullable<ReturnType<typeof repoOrigin>>, url: unknown) {
  if (typeof url !== "string") return null;
  let canonical: string;
  try {
    canonical = new URL(url).href;
  } catch {
    return null;
  }
  const prefix = "https://" + origin.host + "/" + origin.owner + "/" + origin.repo + "/pull/";
  if (!canonical.toLowerCase().startsWith(prefix)) return null;
  const num = canonical.slice(prefix.length);
  return /^[1-9]\d*$/.test(num) ? num : null;
}

export function inspectPr(
  dir: string,
  branch: string | undefined,
  pr?: string,
  env = process.env,
  timeoutMs?: number,
  options?: { bin?: string; mergeability?: boolean; baseOid?: boolean; revision?: boolean },
) {
  const origin = repoOrigin(dir);
  if (!origin) throw new Error("Expected a GitHub origin");
  const slug = origin.owner + "/" + origin.repo;
  const prNumber = (url: unknown) => originPrNumber(origin, url);
  const number = pr && (/^[1-9]\d*$/.test(pr) ? pr : prNumber(pr));
  const selector = pr ? (number ? pr : null) : branch;
  if (!selector || selector.startsWith("-")) throw new Error("Expected a PR number or URL in origin");
  const result = runProcess(
    [
      options?.bin ?? "gh",
      "pr",
      "view",
      selector,
      "--repo",
      origin.host + "/" + slug,
      "--json",
      "url,state,baseRefName,headRefName,headRefOid,isCrossRepository,headRepository,headRepositoryOwner" +
        (options?.baseOid ? ",baseRefOid,mergeCommit" : "") +
        (options?.mergeability ? ",mergeable,mergeStateStatus" : "") +
        (options?.revision ? ",id,updatedAt" : ""),
    ],
    { cwd: dir, env: checkoutEnvironment(env), timeoutMs },
  );
  if (result.code)
    throw new PrUnavailable(
      "Unable to verify pull request: " +
        (result.stderr.trim() || "gh pr view exited with code " + result.code),
    );
  const data = JSON.parse(result.stdout);
  if (
    !prNumber(data.url) ||
    (pr && prNumber(data.url) !== number) ||
    data.isCrossRepository !== false ||
    data.headRepository?.name?.toLowerCase() !== origin.repo ||
    data.headRepositoryOwner?.login?.toLowerCase() !== origin.owner ||
    !["OPEN", "MERGED"].includes(data.state) ||
    typeof data.headRefName !== "string" ||
    !data.headRefName ||
    (branch !== undefined && data.headRefName !== branch) ||
    !isOid(data.headRefOid)
  )
    throw new Error("Pull request does not match origin, branch, state or HEAD");
  return data;
}

export function verifiedPr(
  dir: string,
  branch: string,
  head: string,
  pr?: string,
  env = process.env,
  baseOid = false,
) {
  const data = inspectPr(dir, branch, pr, env, undefined, { baseOid });
  if (data.headRefOid !== head) throw new Error("Pull request does not match origin, branch, state or HEAD");
  return data;
}

export function requiredChecksPending(
  dir: string,
  url: string,
  { allowEmptyForBranch }: { allowEmptyForBranch?: string } = {},
) {
  const gh = process.env.FORGE_GH_BIN || "gh";
  const ci = runProcess([gh, "pr", "checks", url, "--required", "--json", "name,bucket"], {
    cwd: dir,
    env: checkoutEnvironment(),
  });
  const output = ci.stdout.trim();
  if (ci.code === 1 && !ci.termination && !output && allowEmptyForBranch) {
    // gh returns these after observing no check contexts, before exporting JSON.
    const branchSuffix = " reported on the '" + allowEmptyForBranch + "' branch";
    const diagnostic = ci.stderr.trim();
    if (diagnostic === "no checks" + branchSuffix || diagnostic === "no required checks" + branchSuffix)
      return false;
  }
  if (ci.code && ci.code !== 8) throw new Error("Required CI checks unavailable or failed");
  const checks = JSON.parse(output || "[]");
  if (!Array.isArray(checks) || checks.some((c) => !c.name || !["pass", "pending"].includes(c.bucket)))
    throw new Error("Required CI checks missing or failing");
  const pendingCi = ci.code === 8 || checks.some((c) => c.bucket === "pending");
  if (!pendingCi && !checks.length && !(allowEmptyForBranch && output))
    throw new Error("Required CI checks missing");
  return pendingCi;
}
