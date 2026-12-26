#!/usr/bin/env bash
set -euo pipefail

fail() {
  echo "$*" >&2
  exit 1
}

if [[ ! "${RELEASE_SHA:-}" =~ ^[0-9a-f]{40}$ ]]; then
  fail "Invalid release SHA: expected a full commit SHA"
fi
if [[ ! "${GITHUB_REPOSITORY:-}" =~ ^[A-Za-z0-9][A-Za-z0-9-]*/[A-Za-z0-9_.-]+$ || "$GITHUB_REPOSITORY" == */. || "$GITHUB_REPOSITORY" == */.. ]]; then
  fail "Invalid repository: expected owner/repo"
fi
[[ -n "${GH_TOKEN:-}" ]] || fail "GH_TOKEN is required"
export GH_PROMPT_DISABLED=1 GIT_TERMINAL_PROMPT=0

# Bind API evidence to the repository used for Git object and branch checks.
origin_url="$(git remote get-url origin 2>/dev/null)" || fail "Could not resolve origin repository"
case "$origin_url" in
  https://github.com/*) origin_repository="${origin_url#https://github.com/}" ;;
  git@github.com:*) origin_repository="${origin_url#git@github.com:}" ;;
  ssh://git@github.com/*) origin_repository="${origin_url#ssh://git@github.com/}" ;;
  *) fail "Origin repository does not match GITHUB_REPOSITORY" ;;
esac
origin_repository="${origin_repository%.git}"
repository_key="$(printf '%s' "$GITHUB_REPOSITORY" | tr '[:upper:]' '[:lower:]')"
origin_key="$(printf '%s' "$origin_repository" | tr '[:upper:]' '[:lower:]')"
[[ "$origin_key" == "$repository_key" ]] || fail "Origin repository does not match GITHUB_REPOSITORY"

# Fetch only the required ref/object, with credentials scoped to this command.
fetch_origin() {
  git -c credential.helper= -c 'credential.helper=!gh auth git-credential' fetch --no-tags origin "$@" >/dev/null 2>&1
}

fetch_origin '+refs/heads/main:refs/remotes/origin/main' || fail "Could not fetch origin/main"
release_commit="$(git rev-parse --verify "${RELEASE_SHA}^{commit}" 2>/dev/null)" || fail "Could not resolve release commit"
[[ "$release_commit" == "$RELEASE_SHA" ]] || fail "Invalid release SHA: expected a commit"
git merge-base --is-ancestor "$RELEASE_SHA" refs/remotes/origin/main 2>/dev/null ||
  fail "Release commit is not reachable from origin/main"

# Return a matching successful run ID or an empty string for valid no-proof evidence.
# Check every page and the total unique run count before trusting the response.
successful_run() {
  local sha="$1" response
  response="$(gh api --hostname github.com --paginate --slurp "repos/$GITHUB_REPOSITORY/actions/workflows/ci.yml/runs?head_sha=$sha&status=success&per_page=100" 2>/dev/null)" ||
    fail "Could not query CI runs for $sha"

  jq -ers --arg sha "$sha" '
    def valid_sha: type == "string" and length == 40 and test("^[0-9a-f]{40}$");
    def valid_id: type == "number" and . > 0 and floor == .;
    def valid_run:
      type == "object" and
      (.id | valid_id) and
      (.head_sha | valid_sha) and
      (.status | type == "string" and length > 0) and
      has("conclusion") and
      (.conclusion | . == null or (type == "string" and length > 0));
    if length != 1 then error("expected one response") else .[0] end
    | if type != "array" or length == 0 or
        (all(.[]; type == "object" and
          (.total_count | type == "number" and . >= 0 and floor == .) and
          (.workflow_runs | type == "array" and all(.[]; valid_run))) | not)
      then error("invalid CI pages") else . end
    | . as $pages
    | [.[].workflow_runs[]] as $runs
    | ($runs | unique_by(.id) | length) as $count
    | if all($pages[]; .total_count == $count) then $runs
      else error("incomplete CI pages") end
    | ([.[] | select(.head_sha == $sha and .status == "completed" and .conclusion == "success")] | first | .id) // ""
  ' <<< "$response" 2>/dev/null || fail "Invalid or incomplete CI run evidence for $sha"
}

direct_run="$(successful_run "$RELEASE_SHA")"
if [[ -n "$direct_run" ]]; then
  echo "Release CI verified: commit $RELEASE_SHA, run $direct_run"
  exit 0
fi

# Select a PR only by its exact merge commit, merged timestamp and base repository.
pulls_response="$(gh api --hostname github.com --paginate --slurp "repos/$GITHUB_REPOSITORY/commits/$RELEASE_SHA/pulls?per_page=100" 2>/dev/null)" ||
  fail "Could not query associated pull requests"
candidates="$(jq -ecs --arg repo "$repository_key" --arg sha "$RELEASE_SHA" '
  def valid_sha: type == "string" and length == 40 and test("^[0-9a-f]{40}$");
  def valid_id: type == "number" and . > 0 and floor == .;
  def valid_timestamp:
    type == "string" and
    (try (fromdateiso8601 | todateiso8601) catch null) == .;
  def valid_pr:
    type == "object" and
    (.number | valid_id) and
    has("merged_at") and (.merged_at | . == null or valid_timestamp) and
    has("merge_commit_sha") and (.merge_commit_sha | . == null or valid_sha) and
    (.merged_at == null or (.merge_commit_sha | valid_sha)) and
    (.base.repo.full_name | type == "string" and test("\\A[A-Za-z0-9][A-Za-z0-9-]*/[A-Za-z0-9_.-]+\\z")) and
    (.base.ref | type == "string" and length > 0) and
    (.head.sha | valid_sha);
  if length != 1 then error("expected one response") else .[0] end
  | if type != "array" or length == 0 or
      (all(.[]; type == "array" and all(.[]; valid_pr)) | not)
    then error("invalid pull request pages") else . end
  | [ .[][] | select(.merged_at != null and
      (.base.repo.full_name | ascii_downcase) == $repo and
      .base.ref == "main" and .merge_commit_sha == $sha) ]
' <<< "$pulls_response" 2>/dev/null)" || fail "Invalid pull request evidence"

[[ "$(jq -er 'length' <<< "$candidates")" == 1 ]] ||
  fail "Expected exactly one merged pull request for release commit $RELEASE_SHA"
pr_number="$(jq -er '.[0].number' <<< "$candidates")"
pr_head="$(jq -er '.[0].head.sha' <<< "$candidates")"
pr_run="$(successful_run "$pr_head")"
[[ -n "$pr_run" ]] || fail "No successful CI run for PR head $pr_head"

# A merge commit can reuse CI only if it has exactly the tested content.
release_tree="$(git rev-parse --verify "${RELEASE_SHA}^{tree}" 2>/dev/null)" || fail "Could not resolve release tree"
if ! pr_tree="$(git rev-parse --verify "${pr_head}^{tree}" 2>/dev/null)"; then
  fetch_origin "$pr_head" || fail "Could not fetch PR head $pr_head"
  pr_tree="$(git rev-parse --verify "${pr_head}^{tree}" 2>/dev/null)" || fail "Could not resolve PR head tree"
fi
pr_commit="$(git rev-parse --verify "${pr_head}^{commit}" 2>/dev/null)" || fail "Could not resolve PR head commit"
[[ "$pr_commit" == "$pr_head" ]] || fail "Invalid PR head SHA: expected a commit"
[[ "$release_tree" == "$pr_tree" ]] || fail "PR head tree does not match release tree"
echo "Release CI verified: PR #$pr_number, head $pr_head, run $pr_run, equal tree $release_tree"
