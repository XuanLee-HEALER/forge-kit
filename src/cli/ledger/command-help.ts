export const assumptionsHelp = `For tasks opened with v0.8.0 or later, ssot.md (full) or scope.md (targeted)
must contain one ## Assumptions & Missing Inputs or ## 假设与缺失输入 section.
Use - NONE, or list - CONFIRMED: <boundary> and - OPEN: <missing input>.
Resolve every OPEN with the operator before freezing. See the grill skill for table examples.
For new full tasks, present ssot.md and wait for the operator to send a single line
"confirm spec <task_id>" in the root chat before deriving the other documents.
The first freeze checks the confirmed path and digest. Reconfirm any edits before that freeze.
After a requirement or invariant amendment to a previously frozen full task, the operator
must reconfirm the SSOT with the same standalone confirmation before refreezing.
To migrate the specification directory, pre-bind the new directory with amend --spec-dir
before reconfirming. Historical refreezes may still receive a missing confirmation.`;

export const reviewRecordUsage =
  "<task_id> [--repo <repo>] [--branch <branch>] --role <business|quality|simplify|comments> [--base <sha>] [--head <sha>] --status <pass|blocked|incomplete> [--risk <L1|L2|L3>] [--open-issues <ids>] --report <file> --summary <text> [--session-id <uuid>] [--model <name>] [--effort <level>]";

export const reviewResumeUsage =
  "<task_id> --reason <text> [--repo <repo>] [--branch <branch>] [--role <role>] [--json]";

export const costHelp = `
Run inside a workbench with local read access. No task session or network
credentials are required. The command reads existing audit archives and pricing.

When the relevant turns of a CLOSED or HANDED_OFF task finish, the command may
recalculate an eligible partial archive and replace the entire audit batch.
If refresh fails, the command uses the existing summary. Retry later or run
forge ledger archive <task_id> to refresh manually. Reuse the original
--session <id> and --no-trace options if they were used for that archive.

Omit the task ID for workspace totals, or supply it with --task or as an argument.
If you use both forms they must match. By default all creation dates are included.
--days takes a positive integer in the supported date range and counts back in
24-hour periods from the current time. The JSON cutoff since_at is UTC.

Example  forge ledger cost --task feature --days 30 --json
The task's own estimated_cost and estimated_cost_usd are equal USD estimates.
A top-level ledger task or a task with children also has rollup.parent,
rollup.children and rollup.total. Children are ordered by creation time and ID.
Each child's absorption_status contains the absorbed, discarded and pending repo
lists and pending_close, which means a child with no repos needs disposition.
All in-window children count toward cost regardless of disposition.
The total counts shared identifiable usage once. covered_child_count counts
validated in-window archives, while child_count counts all direct children.
Amounts are USD numbers. Usage is measured in tokens and cache_hit_rate is a
fraction. Unknown values are null in JSON and shown as a dash in text.

Archive status is complete, partial, no_rollout (no rollout found), live (OPEN
or HANDED_OFF without an archive), missing, damaged (invalid or unreadable),
or excluded by the date window. Partial data can contribute usage and rework
counts. With incomplete billing usage, the full estimate is null.
Unavailable prices can also leave an amount null with known usage.

If overlapping usage has ambiguous identities or conflicting measurements,
rollup.total returns null for usage, estimated_cost_usd and by_role, by_stage
and by_model. billing_usage_incomplete is true. If only attribution conflicts,
the affected by_role or by_stage is null and measured usage remains available.
Workspace totals apply the same rules to usage, estimated_cost and the role and
stage buckets and shares. Self rows use each task's archive. Check rollup.warnings
for affected task IDs, rollup.children[].warnings for individual archives, and
top-level warnings for the workspace or self report.
Recover missing or disputed data by validating the original rollout and
rebuilding the affected archives with forge ledger archive <task_id> when
trusted source data is available. For missing prices, update local model pricing.
Rerun the report and check the affected values and their warnings.

Example  forge ledger cost --task feature --json
JSON excerpt for conflicting measurements
  {"rollup":{"total":{"usage":null,"estimated_cost_usd":null,
    "by_role":null,"by_stage":null,"by_model":null,"billing_usage_incomplete":true},
    "warnings":["Overlapping usage has conflicting measurements. Exact aggregate usage is unavailable. Affected tasks: child, feature."]}}

An archive-only task or a leaf child has a self report. A top-level task without
children has an empty children array. The command exits 0 with coverage and
warnings even when archives are missing. Exit 1 means invalid options or failure
to find the workbench. Correct the invocation before retrying.`;

export const commandHelp = {
  memory: `Read an existing task in the local workbench ledger, regardless of its status.
This requires local read access. No task session or remote credentials are needed.
The default output is Markdown rebuilt from the committed ledger and readable,
digest-matched frozen SSOT. A missing or changed SSOT is reported in spec.
By default this command leaves the memory file untouched.

With --json, stdout contains one object. Arrays are empty when there are no
entries. Absent values are null.

  task has task_id, title, status, endpoint and verification_depth (targeted or full).
  Task and child status is OPEN, HANDED_OFF, CLOSED, CANCELLED or ABANDONED.
  parent_task_id and parent_title are null for a top-level task.
  children[] and pending_absorb[] each use task_id, title, status and the repo
  lists absorbed (accepted), discarded (declined) and pending (unresolved).
  Only CLOSED children with unresolved scope appear in pending_absorb.
  pending_without_repos is true when a child without repositories still needs
  task-level disposition. Children are ordered by creation time and ID.
  spec has state (NONE, FROZEN or AMENDED), freeze_seq, amend_seq, spec_dir,
  review_floor_seq by role and addendum path when recorded,
  ssot_confirmed, ssot_confirmed_seq, ssot_confirmed_sha256, reason, title
  and invariants. The seq fields identify ledger events. Title
  and invariants come from the matched SSOT. reason explains unavailable text,
  for example not_frozen, no_ssot or drift.
  decisions[] lists active locked decisions with seq, key and summary.
  blockers[] lists OPEN blockers with seq, blocker_id and summary.
  An OPEN task with a Session Relay has relay with seq, summary, next,
  completed[], remaining[], risk[], freeze_seq, repos[] (repo, branch, head),
  stale and stale_reasons[]. A stale Relay is abbreviated in Markdown; JSON retains
  the original recorded fields.
  stale_reasons[] is empty when stale is false. Reasons include freeze_changed,
  event:SPEC_AMENDED#42 (event type and sequence), attachment_missing:app:topic,
  bound_head_changed:app:topic and live_head_changed:app:topic (repo and branch).
  Reasons are ordered by freeze change, event sequence, then repo and branch;
  bound HEAD precedes live HEAD for each attachment. An unreadable live HEAD
  cannot produce a live_head_changed reason, even when the Relay is fresh.
  These are the recorded HEADs. Top-level repos[].live_head_sha is the current
  Git HEAD when readable. repos[].head_sha is the recorded evidence binding.
  repos[] is ordered by name and branch. Each row has repo, branch, base_sha,
  head_sha, reviews[], verification, fat, deployment and inherited.

Each repos[] receipt has kind, seq (ledger event), sha (recorded commit),
status, source, freshness, summary and reason. reviews[] adds role and base_sha
and carries the latest receipt for each recorded role. verification adds depth
(targeted, full or null) and stages[] with stage, exit_code and status
(pass, fail or unknown). fat and deployment hold the latest receipts in their
respective categories. inherited.review and inherited.verification are null
or contain seq, sha and reason for inherited evidence.

Freshness is fresh for a confirmed binding, stale when the binding or evidence
is insufficient, and missing when there is no receipt. Status is the recorded
result (pass, fail, fallback, info, blocked or incomplete), or null when missing.
Source is tool, hook, manual or subagent when available. Read status together
with freshness and reason. A fresh receipt can record a failure.
Use forge ledger readiness <task_id> for the delivery decision. The Markdown view can
omit details and is capped at 4096 UTF-8 bytes, including the JSON markdown field.
JSON retains all repos and children.

With --refresh, also atomically replace the workbench-relative memory_path,
.workbench/runs/<task_id>/memory.md, with exactly the rendered Markdown.
This requires local write access to the task's runs directory. You can combine
--refresh with --json. A missing ledger, unknown task ID, or failed refresh
writes a diagnostic to stderr and exits 1. For a failed refresh, check the runs
path and retry. The previously published file is preserved.

  forge ledger memory task-example
  forge ledger memory task-example --json --refresh

JSON excerpt for a closed child awaiting absorption and a repo with no FAT receipt
  {"pending_absorb":[{"task_id":"child","title":"Follow-up","status":"CLOSED",
    "absorbed":[],"discarded":[],"pending":["app"],"pending_without_repos":false}],
    "repos":[{"repo":"app","branch":"topic","reviews":[],"fat":{"kind":"fat",
      "seq":null,"sha":null,"status":null,"source":null,"freshness":"missing",
      "summary":null,"reason":null}}],
    "memory_path":".workbench/runs/task-example/memory.md"}`,
  reviewResume: `Stop automatic fixing when a review breaker triggers. Only call this command
after the operator explicitly authorizes continuing this round. Record that
authorization truthfully in --reason; agents must never authorize themselves.

Select exactly one attachment of an OPEN task. Omit --role to reset all roles
on that attachment. At least one effective blocked review contribution must remain.
Recovery resets the selected breaker counts. Review history, unresolved findings
and readiness remain intact. Risk acceptance requires the existing rw- approval.

Success exits 0. Text output gives the recovery event sequence; --json gives one
ledger event object. task_id, repo and branch identify the selected attachment.
event_type is REVIEW_BREAKER_RESUMED, seq is its task event sequence (the new
counting boundary), and session_id identifies the writing session or is null.
actor is agent. payload_json is a JSON string; parse it a second time to read
repo, branch, role (null for all roles) and reason (the recorded trimmed text).
resumed_after_seq is the latest effective blocked event in the selected scope.
previous_consecutive_blocked is the larger of the maximum per-role convergence
count and the selected roles' combined contributions to the shared L3 count.

After explicit operator approval, for example:
  forge ledger review-resume task-example --repo app --branch topic --role quality --reason "Operator approved another repair round" --json
JSON receipt excerpt:
  {"task_id":"task-example","seq":8,"event_type":"REVIEW_BREAKER_RESUMED",
    "repo":"app","branch":"topic","actor":"agent","session_id":null,
    "payload_json":"{\\"branch\\":\\"topic\\",\\"previous_consecutive_blocked\\":3,\\"reason\\":\\"Operator approved another repair round\\",\\"repo\\":\\"app\\",\\"resumed_after_seq\\":7,\\"role\\":\\"quality\\"}"}
Check the selected scope and event sequence, then use ledger reviews and
ledger readiness to inspect outstanding findings and the delivery result.
Invalid input, an ambiguous target, a non-OPEN task or no effective blocked
records produce a diagnostic on stderr and a nonzero exit without a recovery
event. Correct the input or target before retrying within operator authorization.
A repeat after successful recovery is rejected until new effective blocked
contributions exist in the selected scope. Check history before retrying if
the original result was lost; any further recovery requires explicit approval.
`,
  pushSync: `Push with Git first. This command reads origin and records evidence in the local ledger.
Select one attached repository and branch on an OPEN task. Use --branch when the
repository has multiple attached branches on that task.

With --ref, verify that exact origin ref. A short name such as main means
refs/heads/main. A full ref such as refs/tags/v1.2.3 is used as supplied.
With no --ref, check the attached branch on origin. If the branch is absent,
check origin's default branch. Use refs/heads/main if origin advertises no
usable default branch. A missing explicit --ref is an error.

The target must contain the attached commit. If the local branch was deleted,
the ledger's recorded attachment HEAD must pass the same check. If Git lacks
objects to prove containment, fetch the checked ref yourself and retry.
For example, run git fetch origin refs/heads/main when checking main.

Each successful call appends an evidence event and prints one JSON object to
stdout with kind (push), status (pass), source (tool), summary, and meta.
The meta object contains remote (origin), remote_ref (full ref), remote_oid
(advertised object ID), and pushed_head (attached commit). Errors go to stderr
and exit 1. The task stays OPEN until you close it. Run ledger readiness and
satisfy the other applicable checks before running ledger close.

  git push origin topic
  forge ledger push-sync task-example --repo . --branch topic

For child tasks, use a short branch. A protected target (even via fallback) is rejected.
Only top-level tasks may use the following main-branch example, with authorization.
  git push origin main
  forge ledger push-sync task-example --repo . --branch topic --ref main
  forge ledger readiness task-example --repo .
  forge ledger close task-example`,
  handoff: `Usage: forge ledger handoff <task-id> [--session-id <id>] [--sql <host>:<path>]... [--rollback <note>]
Hand off an OPEN PR or rollout task. Each attachment needs a verified HEAD, an independent
review and a matching PR receipt from forge ledger pr-sync. Run forge ledger readiness
to check required_evidence on each attached HEAD and resolve blockers before handoff.
A child may hand off only for an authorized FAT target on an unprotected branch.
Resolve all children before completing a parent release. Use --sql once per file. SQL in an attached checkout must match its verified commit.
Read back the HANDED_OFF task and publish its Forge-Task, Verified-Head and Ledger-Tip witnesses.
To make changes after handoff: forge ledger resume <task-id> [--reason <note>].`,
  release: `Usage: forge ledger release <operation>
  create --title <text> [--from-handoffs | --tasks <id,...> | --prs <repo#num,...>] [--order <repo,...>]
    Use at most one selector. The default selects available handoffs. Selecting a PR includes
    every attachment of its handoff. An active release already owning a handoff prevents reuse.
  status [<release-id>]       List releases or inspect the selected release.
  verify <release-id>         Check live PRs against their handoffs and refresh merge state.
  runbook <release-id> [--tag <repo>:<tag>:<sha>]... [--kubectl "<command>"]...
    Verify the release first. Approve the runbook in the main session before acting on it.
  observe <release-id>        Record configured delivery observers' results for an approved release.
  complete <release-id> [--summary <text>]
    Requires merged PRs, any linked runbook approved and completed, and applicable delivery
    receipts. Record each SQL/tag/kubectl result against its release item and execution action.
    For a successful action, run forge ledger record <task> --kind prod --repo <repo>
    --branch <branch> --sha <handoff-sha> --status pass --summary <result> --meta '{"runbook_id":"<rb-id>","action_id":"<execution_actions ID>"}'.
    Record a failed action with --status fail and its actual result.
  cancel <release-id>         Cancel a DRAFT or VERIFIED release.
  Child tasks cannot ship to main or production. A parent with unresolved children
  cannot complete a release. Resume it before absorbing closed children, then hand off again.`,
  record: `Usage: forge ledger record <task-id> --kind <kind> --summary <text> [--status <status>]
    [--repo <repo>] [--branch <branch>] [--sha <commit>] [--meta '<JSON object>']
Manual attestations: prod, verify, deploy, smoke, manual, note. Status: pass, fail, fallback,
or info (default). For configured required_evidence, supply the attached --repo, --branch,
full --sha, --status pass or fail, and a nonempty summary. Readiness checks the current binding.
Use forge verify for executable evidence and forge ledger review-record for independent reviews.`,
  readiness: `Usage: forge ledger readiness <task-id> [--repo <repo>] [--json]
Check all attached HEADs of an OPEN task, or limit the check to one attached repository.
The JSON report includes bindings, required_evidence, applicable baseline waivers and missing items.
Read-only verification_hints suggest an environment for unverified HEADs without changing readiness.
Each hint lists repo, configured_environment, prepare_configured, ordered prepare_actions,
touched_dependency_or_build_files (repository paths from baseline to HEAD), recommendation and reason.
Use use_configured to keep the current environment. prefer_isolated suggests --isolated when build
inputs changed and preparation is available. configure_prepare_or_confirm_worktree asks you to check
missing preparation after such changes or on any isolated run with an empty list. Dependency-free
projects may proceed. Check reason if the diff is unavailable. Matching full passes are omitted.
An empty array means no suggestions, even if other gates are still open.
An approved rw- accepts a particular blocked review. Its role gains the reviewed range when ancestry is valid.
The JSON report lists effective accepted dispositions independently of coverage.
When the review policy can be evaluated, each binding includes required_review_roles for its HEAD.
Each listed role must cover the task baseline through that HEAD. An empty list uses the default
review gate requiring continuous coverage by at least one role.
Exit 0 means ready for pre-delivery checks. Exit 1 reports gaps. Runbook creation also checks
required CI for its proposed actions. Run verification and collect missing evidence before delivery.`,
};

export const ledgerUsage = `Usage: forge ledger <command> [options]
Commands:
  list         [--json]
  show         <task_id> [--json]
  memory       <task_id> [--json] [--refresh]
  absorb       <parent_id> --child <child_id> [--repo <r> ... | --discard --reason <text>] [--json]
  open         [--session-id <id>] (<task_id> | --id <id>) [--parent <id>] --title <title> [--endpoint <endpoint>] [--depth <targeted|full>] [--repo <r> --branch <b> --base <sha> --head <sha> --worktree <p>]
  attach       <task_id> --repo <r> --branch <b> [--base <sha> --head <sha> --worktree <p>]
  detach       <task_id> --repo <r> --branch <b> [--reason <text>]
  reopen       <task_id> [--session-id <id>] [--endpoint <ep>] [--depth <d>] [--reason <text>]
  set-endpoint <task_id> --endpoint <ep> [--reason <text>]
  retarget     <task_id> --endpoint <local|push|pr|fat|prod> [--depth <targeted|full>] --reason <text>
              Child endpoints: local, push, fat only. Top-level retarget excludes push.
  freeze      <task_id> [--spec-dir <dir>] [--lock-tests <glob>]... (alias: spec-freeze)
  amend       <task_id> --scope <requirement|invariant|tech_spec|test_spec|addendum> --reason <text> [--repo <repo>]... [--spec-dir <dir>]
              Repeat --repo for attached repositories (default: all task repositories).
              --spec-dir pre-binds the target for full requirement/invariant reconfirmation.
              addendum permits new Markdown entries and derived spec updates in full mode.
              Preserve the original SSOT and earlier entries; independently review compatibility.
              Conflicting changes require requirement/invariant amendment and full review.
  phase     <start|checkpoint|pivot|status|list> <task_id> [options] [--json]
            Explicit phase checkpoints preserve validated review prefixes. Final full verification is required.
  spec-status <task_id>
  decide      <task_id> --key <k> --summary <text> [--supersedes <seq>] (alias: decision)
  blocker   <task_id> <open|close> --id <bid> --summary <text>
  record    <task_id> --kind <prod|verify|deploy|smoke|manual|note> [--status <pass|fail|fallback|info>] --summary <text> [--repo <r> --branch <b> --sha <sha> --meta <json>]
  record    <task_id> --repo <r> --branch <b> --sha <full-head> --kind <configured-evidence> --status <pass|fail> --summary <text>
  reviews <task_id>
  pr-sync <task_id> --repo <repo> [--pr <number-or-url>] [--branch <branch>]
  push-sync <task_id> --repo <repo> [--branch <branch>] [--ref <remote-ref>]
  advance   <task_id> [--repo <repo>] [--branch <branch>] --from <sha> [--to <sha>]
            --kind <kind> [--kind <kind>...] --reason <text> [--check-seq <seq>] [--json]
  review-plan <task_id> [--repo <repo>] [--branch <branch>] [--base <sha>] [--head <sha>] [--json]
  review-record ${reviewRecordUsage}
                --risk is required for blocked and forbidden for pass/incomplete.
                --open-issues lists all unresolved stable IDs, comma-separated, for blocked only.
                Repeated IDs in adjacent valid blocked rounds trigger convergence_stalled; omission retains the legacy three-round rule.
                Stop automatic fixing on breaker activation until the operator explicitly approves continuing.
                To resolve a failed review, cite its #N or seq N in --summary and explain each fix and its verification in the report.
  review-resume ${reviewResumeUsage}
                Record explicit operator authorization for this round and reset the selected breaker counts.
                Record the authorization truthfully in --reason. Agents must never authorize themselves.
  exempt    --repo <r> --branch <b> --reason <text> [--sha <sha> --ttl-hours <n>]
  status    [--task <id>] [--repo <r> --branch <b>] [--json]
  readiness <task_id> [--repo <repo>] [--json]
             Check attached HEADs and pre-delivery evidence. Exits 1 when readiness has gaps.
             JSON bindings show required_review_roles when the review policy can be evaluated.
             Runbook creation checks CI for the proposed actions.
  waiver     <create|list|revoke> [options] (see forge ledger waiver --help)
  query     [--q <fts>] [--repo <r>] [--status <OPEN|HANDED_OFF|CLOSED|CANCELLED|ABANDONED>] [--since <iso>] [--json]
  fast-track prepare <task_id> [--to <endpoint>] --paths <globs> [--runbook <rb-id>] [--repos <repos>] [--ttl <minutes>]
  fast-track status [<id>] [--task <task_id>]
  fast-track revoke <id> [--reason <reason>] (PENDING)
  ACTIVE: send "快轨撤销 <id>" as the entire message in the approving root session.
          Inspect the receipt and target for any claimed action.
  relay     <task_id> --summary <text> --next <text> [--completed <item>]... [--remaining <item>]... [--risk <note>]...
  handoff   <task_id> [--session-id <id>] [--sql host:path ...] [--rollback note]
  resume    <task_id> [--reason note]
  release   create --title text [--from-handoffs | --tasks ids | --prs repo#num,...] [--order repos]\n            PR selectors include every attachment of the selected handoff.
  release   verify|runbook|observe|complete|cancel <release_id> | status [release_id]
            For each executed SQL/tag/kubectl action, record its result on a release item:
            record <task> --kind prod --repo <repo> --branch <branch> --sha <handoff-sha> --status pass --summary <result> --meta '{"runbook_id":"<rb-id>","action_id":"<execution_actions ID>"}'
            For a release_observers item, run forge ledger release observe <release_id> after the target confirms delivery.
            For a prod item without an observer, record delivery at its handoff SHA with the same command, omitting --meta.
  stats     [--days N] [--json]
  tip       <task_id>
  verify-tip <task_id>@<hash> | --task <id> --tip <hash>
  verify    [--task <id>] [--json]
  close     <task_id> [--session-id <id>] [--summary <text>] [--no-archive] [--force|--force-incomplete --reason <text>]
  archive   <task_id> [--session <id>] [--no-trace]
              --no-trace replaces the archive with summaries only and removes its existing trace.
  cost      [<task_id> | --task <id>] [--days N] [--json]
  cancel    <task_id> --reason <text>
  abandon   <task_id> --reason <text> [--json]
  prune     --before <days> [--apply] | --runs-only [--apply] | --heavy-runs [--task <task_id>...] [--apply] | --active-caches [--task <task_id>...] [--apply] | --audit-traces-only [--apply]
  runbook   <create|show|list|complete|revoke> [options]`;

export const runbookUsage = `Usage: forge ledger runbook <create|show|list|complete|revoke>
  create --title <text> [--id rb-xxxx] [--task <id> ...] [--repo <repo> ...] <actions>
    Child tasks cannot authorize main-branch or production changes. Check the actual
    target branch and configured endpoint before registering a plan.
    Ordinary runbook actions may repeat. Register at least one of:
      --pr <repo>:<number>  --tag <repo>:<tag>:<40-character SHA>
      --tag <repo>:<tag>:after-merge  --sql <host>:<path>  --kubectl "<command>"
    Repeat --task for a single approval covering multiple tasks and PRs. Each linked task must be OPEN.
    Repeat --repo with one OPEN task to select a wave. All selected repos must be ready.
    Each linked PR must target main and match its verified attached branch and HEAD with required CI satisfied.
    Production tags require endpoint prod for their associated tasks.
    An after-merge tag requires a linked open PR in the same repo. The runbook locks origin/main and each PR's change range.
    After merging, verify the live origin/main commit. Create the local tag at that commit with
    git tag <tag> <verified-commit>, then independently run git push origin refs/tags/<tag>.
    Restore missing Git objects and retry. If the change range drifted, register and approve a new runbook.

  create --exact --task <id> --title <text> [--id rb-xxxx] <actions>
    An exact plan requires exactly one --task. Only exact plans accept --stage and --push.
    Use --pr <repo>:<number> for each attached repo when merging to main and repeat --stage <id> in configured order.
    Use configured stages for Kubernetes. Production plans may also register fixed-SHA --tag and --sql actions.
    For the configured push endpoint, use --push <repo>:<branch> for each attachment, without PR, tag, SQL or stage actions.
  show     <runbook_id>
  list     [--status <PENDING|APPROVED|COMPLETED|REVOKED>]
  complete <runbook_id>
  revoke   <runbook_id>
The user approves in the main session with the standalone reply "批准 <runbook_id>" or "approve <runbook_id>".`;

export const waiverUsage = `Usage:
  forge ledger waiver create --task <id> --repo <repo> --stage <stage> --sha <head> --reason <text> [--baseline-log <path>]
  forge ledger waiver create --task <id> --repo <repo> --evidence <configured-kind> --sha <head> --reason <text>
  forge ledger waiver create --task <id> --repo <repo> --review <seq> --reason <text> --revisit <text> [--disposition <risk_waiver|wont_fix>]
  forge ledger waiver list [--task <id>]
  forge ledger waiver revoke <id> [--reason <text>]

--baseline-log applies only to --stage.
Stage creation requires an actual configured-stage failure at the current frozen HEAD.
Select exactly one of --stage, --evidence and --review. For --review, supply the review seq
from ledger reviews on an OPEN task with a FROZEN specification. Only a blocked subagent
review with a valid report qualifies. The default risk_waiver accepts L3; wont_fix accepts L1, L2 or L3.
Give the accepted risk and its prerequisites in --reason and the reconsideration condition in --revisit.
Creation returns a PENDING rw- ID. Approval is bound to the task, repo, branch, role and exact report.
Revocation or advancement of that role's review floor invalidates its coverage. List includes bw- and rw-.

Approve in the main session with one standalone message: 批准 <waiver_id>
To approve multiple waivers in one standalone message, use 批准 <waiver_id1> <waiver_id2>.
You can mix rw- and bw- IDs, use approve in English, and separate IDs with spaces or commas.
For a stage waiver, run the targeted test on the same HEAD and freeze:
  forge verify --task <id> --repo <repo> --kind test -- <command>
Check the runner output for the intended tests. Even a zero-test run can pass the verification checks.
Run the configured stages again to capture every required stage:
  forge verify --task <id> --repo <repo>
Check before delivery:
  forge ledger readiness <id> --repo <repo>
A stage waiver can cover the same task, repo, branch, stage, policy and environment across
HEAD or freeze changes when the rerun has a nonempty subset of its approved failure
fingerprints and a valid targeted test. New or uncomparable failures require attention.
Legacy stages without fingerprints and all evidence waivers use their exact HEAD and freeze.
Revoke a waiver to invalidate it before delivery.`;
