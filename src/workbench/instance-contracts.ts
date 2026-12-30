// These examples use workbench.yaml field names. Paths identify files supplied by the instance.
const contracts = {
  harnesses: {
    yaml_example: `extensions:
  harnesses:
    acceptance:
      repos: ["."]
      description: Shared acceptance fixtures and stage runner
      entrypoint: scripts/acceptance.ts
      lifecycle:
        setup: [bun, scripts/acceptance.ts, setup]
        stage: [bun, scripts/acceptance.ts, stage]
        teardown: [bun, scripts/acceptance.ts, teardown]
      drift_policy: forge-git-drift
      cleanup_guarantee: lease-manifest
      docs: docs/acceptance.md`,
    io_protocol:
      "Optional declaration only. Query forge instance show harnesses [repo] --json for the effective entries and sources. Each ID names a shared harness covering distinct registered repos. description is nonempty. entrypoint and optional docs are readable relative files, resolved at instance root first or in every covered repository when absent from instance root. Absolute paths, parent traversal and symlinks in managed paths are rejected. lifecycle is a strict mapping of setup, stage and teardown with at least one nonempty command argv array; each argument is a string and the first is nonblank. Optional drift_policy is forge-git-drift, ancestor-and-diff or exact; cleanup_guarantee is lease-manifest, idempotent or manual.",
    invariants:
      "Unknown fields, invalid enums, unregistered repos and missing or unsafe paths are rejected. Declaring or querying a harness never runs lifecycle commands, grants remote authorization or substitutes for required_evidence receipts.",
    verify_steps: [
      "forge instance contract harnesses",
      "forge instance show harnesses . --json",
      "forge doctor --json",
    ],
  },
  verification: {
    yaml_example: `extensions:
  actions:
    install: {purpose: prepare, cwd: ".", argv: [bun, install, --frozen-lockfile], inputs: [package.json, bun.lock]}
    check: {purpose: verify, cwd: ".", argv: [bun, scripts/check.ts], inputs: [rules.json]}
  stages:
    check: {action: check, depends_on: [], flaky_retries: 1, timeout_ms: 90000, when_globs: ["src/**", "scripts/check.ts", "rules.json"], exclude_globs: ["src/generated/**"]}
  verification:
    prepare: [install]
    fail_fast: false
    non_advanceable_globs: ["migrations/**"]
    forbidden_paths: ["local-cache/**"]
    profiles:
      acceptance: {stages: [check], environment: isolated, timeout_ms: 180000}
    required_profiles: [acceptance]
    repos:
      ".": {environment: isolated, stages: [check], fail_fast: false, timeout_ms: 180000}
    max_concurrent: 2
    max_parser_input_mb: 8
    prepare_timeout_ms: 300000
    timeout_ms: 120000`,
    io_protocol:
      "Run stage argv followed by stage options in cwd. Full verification supplies FORGE_VERIFY_CHECKOUT, FORGE_VERIFY_HEAD, FORGE_VERIFY_ENVIRONMENT and FORGE_ACTIVE_STAGE. Selected stages in worktree and isolated full or phase verification also receive FORGE_VERIFY_BASE_SHA (the task mount or active phase base SHA) and FORGE_VERIFY_CHANGED_FILES_FILE (an absolute path to a private read-only UTF-8 file). The file has one exact repo-relative POSIX path per LF-terminated line or zero bytes for an empty change set. These two values override inherited values. Forge validates the actual base and canonical manifest bytes at every stage launch and receipt publication, cleans up the file on exit and aborts if writing it fails. Standalone stage runs do not require either variable. Prepare actions run their declared argv in cwd and receive FORGE_VERIFY_CHECKOUT, FORGE_VERIFY_SHA and FORGE_VERIFY_ENVIRONMENT. The --offline flag supplies FORGE_VERIFY_OFFLINE=1 to prepare actions. Each action implements its tool's offline behavior. Exit 0 with normal termination passes. stdout and stderr form the redacted verification log. The default stage timeout is 120000 ms. Offline prepare failures include cache recovery advice. The raw failure log and an optional waiver --baseline-log attachment use the effective max_parser_input_mb. Inputs exceeding the limit are rejected whole. Parser stdout and direct fingerprint JSON each retain a 4 MiB limit.",
    invariants:
      "Full verification compares the current repo mount base and candidate trees. The sorted, deduplicated change set includes additions, modifications, deletions and both paths of renames. An unreadable or ambiguous change set aborts verification. Stages run in configured order when always is true, no include or exclude patterns are configured, or any changed path satisfies the include and exclude filters. A path satisfies the filters when when_globs is omitted or a pattern matches, and no exclude_globs pattern matches. Explicit action input changes and applicable preparation and dependency changes can independently trigger stages. Optional always is a strict boolean (default false) valid only for verify stages. Every full verification runs selected always stages unless blocked or stopped by failure rules; selected always stages prevent same-HEAD batch reuse. Explicit --stage selects only the requested stages and their transitive dependencies. Same-HEAD batch reuse remains available when its complete proof is valid and no selected stage is always. Phase runs execute the selected dependency closure and record incremental proof; phase scope never substitutes for a task-level full pass. when_globs is a nonempty array of repository-root-relative patterns, using the same syntax as non_advanceable_globs, and is allowed only for stages bound to verify actions. exclude_globs has the same nonempty array and verify-stage requirements. Invalid values report the offending configuration field. An empty change set selects unconditional and always stages. Receipts record meta.selected_stages and meta.skipped_stages in configuration order, with no_matching_changes as the skip reason. meta.stages distinguishes actual execution results and inherited passes with reused: true, reused_from_sha and reused_from_seq. Stage inheritance requires a valid original zero-exit execution without termination, strictly before the target event in the same task, repository, branch and effective freeze and evidence floors. A separate cross-freeze channel accepts original actual proof only for unchanged head, base, manifest, full and incremental policy/execution keys and required fixture digests across a valid amendment and refreeze with unchanged attachment; a later same-head failure blocks inheritance for the affected stage. This channel does not affect review coverage. The original may be a full or phase run, including a valid partial failure with an independently successful stage; the failed run remains failed overall. Scan tool verify events newest first, checking the ledger hash chain, producer and actor, metadata, commit, scope, selection and policy for the recorded SHA and environment. Unselected or explicitly skipped stages allow continued lookup. A blocked stage, nonzero execution, termination, startup_failure, failed_phase, invalid evidence or invalid reuse reference prevents bypassing the applicable failure to reach older success. Both incremental_policy_sha256 and incremental_execution_sha256 must match, with actual transitive dependency coverage, matching fixture digests and required fixtures, tools, PATH, Gitlinks, arguments, actions, inputs, offline intent and effective preparation. Environments must match or an isolated source may cover worktree with matching proof. Both runs must prove their canonical manifest and the same effective base SHA. Same-SHA inheritance requires matching manifest contents and works without when_globs; cross-commit inheritance requires sufficient conditional path and execution proof throughout the full dependency closure and no relevant changes according to the same include and exclude filters, declared inputs, programs or preparation inputs. Insufficient proof requires a fresh run. Every consumer validates reused_from_seq and reused_from_sha against the original actual execution, including readiness and delivery witnesses. A later relevant blocked, failed, terminated, missing or invalid stage result in a full or phase event invalidates the previous full receipt for current reuse and readiness; historical consumers use their own sequence cutoff. A later phase pass cannot restore a stale full witness. Legacy valid receipts remain readable, with new inheritance requiring complete proof. Optional depends_on is an array of distinct verification stage IDs (default empty), allowed only for stages bound to verify actions. Each direct dependency must appear earlier in every effective verification list containing the stage. Unknown or non-verification references, self-dependencies and cycles are rejected. Stages keep their configured order. Unselected, successful and effectively waived dependencies are satisfied. A selected stage with failed or blocked direct dependencies is skipped, and meta.blocked_stages records its id, reason dependency_failed and blocked_by listing the direct blockers. Independent stages continue by default. fail_fast accepts only a boolean, defaults to false and may be overridden by repos.<repo>.fail_fast, including explicit false. With fail_fast true the first unwaived failure stops execution and unvisited stages have no result or blocked record. Any unwaived failure or dependency block prevents a successful verification. Non-normal termination cannot be waived. Effective nonempty dependencies and fail_fast true enter policy_sha256. Optional flaky_retries is allowed only on verification stages and must be an integer from 0 to 2. Omission and 0 are equivalent. Invalid locations and values report the offending field. Positive values enter the full and incremental policy hashes. Only a started stage with normal nonzero exit and no termination is retried, with each attempt subject to its own timeout and launch checks. Success stops retries; startup failure, signal, timeout or other termination is never retried. Prepare actions execute once. The final attempt determines failure, dependency, fail_fast and waiver handling. Intermediate failure logs and retry notices remain visible. A single execution retains its original result format. Multiple executions record attempts (2 or 3, bounded by 1 + flaky_retries), and only a recovered success records flaky_recovered: true. Inconsistent attempt and recovery fields, including attempts on an inherited result, invalidate the receipt. A configured set with every stage correctly skipped can pass after successful preparation and validation. Stage conditions, dependencies, always true and required_fixture_env declarations enter policy_sha256. Optional required_fixture_env at both action and stage is a nonempty array of distinct environment variable names with the FORGE_FIXTURE_ prefix or _TEST_FILE, _TEST_ARCHIVE, _FIXTURE_FILE or _FIXTURE_ARCHIVE suffix. Omission adds no requirements. Required fixtures for selected stages and effective preparation must be explicitly supplied by --fixture-env NAME=/absolute/file, with a readable regular file and no final symlink. Selected project action inputs are checked against the target commit, relative to their declared cwd. Missing inputs or required fixtures fail before isolated checkout or preparation. Receipts bind meta.base_sha and meta.changed_files_sha256, and reuse also checks these values along with the candidate and existing inputs. Worktree is the default and uses the clean task worktree and existing dependencies, skipping prepare. Isolated uses a temporary checkout of the selected revision and runs the declared prepare actions in order before stages. Use environment: isolated or --isolated. Dependency preparation is explicit for all lockfile formats. The prepare list accepts only action IDs with purpose prepare. Repositories inherit prepare, stages, required_evidence and environment independently. A repository prepare list replaces the entire inherited list. Set prepare: [] to clear it. An empty effective list starts stages directly. Prepare actions do not count as verification stage passes. Optional timeout_ms on verify stages and repos.<repo>.timeout_ms accept integers from 1 to 2147483647 milliseconds. Effective stage timeout precedence is stage, explicit selected profile, repository, then global timeout_ms (default 120000). The effective stage and dependency timeouts enter the verification policy hashes. New stage results record duration_ms independently, including failures and timeouts; reused or skipped stages have zero duration. Legacy results without duration remain readable. forge verify --plan [--json] previews selection, static preflight, effective timeout, reuse and invalidation without running commands or writing evidence. Actual configured stage results and run decisions include non_inherited_reason and optionally non_inherited_detail (up to 160 characters). Reasons include no_reuse_flag, always_stage, no_prior_receipt, no_prior_receipt_in_freeze, dependency_reexecuted, affected_paths_changed, unconditional_cross_commit, policy_or_execution_changed, prior_stage_not_passed and history_or_scope_ineligible. Reused, skipped and unstarted stages omit these fields. Legacy receipts may omit both. The diagnostic fields do not participate in reuse, policy or readiness. Formal execution rechecks the environment. --no-reuse disables batch and stage proof reuse, including prior pass references for explicit narrowing, which remains a skip. Each prepare action gets a separate prepare_timeout_ms (positive integer up to 2147483647), selected from repos.<repo>.prepare_timeout_ms, then global prepare_timeout_ms, then max(300000, timeout_ms). Both effective timeouts are bound in policy_sha256. Optional profiles maps valid IDs to ordered nonempty stages and optional environment, prepare, fail_fast, timeout_ms and prepare_timeout_ms overrides. Repository definitions replace same-name global profiles in full and inherit other names. Omitted profile fields use effective repository defaults. Use forge verify --profile <name> to select a named plan. An invalid or unknown name fails. Named receipts record meta.verification_profile, and plan identity is bound in both policy hashes. required_profiles defaults to [] and may be replaced, including cleared with [], by a repository override. Each required name must resolve for that repository. Delivery requires a current task-level full default verification and every required named profile independently. Optional forbidden_paths defaults to [] and is replaced by a repository override, including []. It uses repository-relative glob syntax. Before preparation and stage execution or reuse, Forge checks actual checkout files and directories including untracked and ignored paths. A matching path or inspection failure prevents verification. Effective nonempty forbidden_paths enters both policy hashes. --narrow-stage <stageId=reason> records an explicit selected non-always stage omission in meta.narrowed_stages. Narrowing preserves input, fixture and forbidden path checks. A narrow receipt can satisfy readiness only when its recorded original actual stage pass is independently valid for the same plan and causal inputs. The omission cannot become an execution result or a source of inherited execution. Optional max_parser_input_mb is an integer from 1 to 64 MiB. The effective value comes from repos.<repo>.max_parser_input_mb, then the global value, then 4. Each MiB is 1048576 bytes. Nondefault effective values are bound in policy_sha256. Optional max_concurrent is a positive integer limiting simultaneous full verifications across this workbench. Additional runs wait for a slot. Omit it for unlimited concurrency across distinct task/repository pairs. Policy binds explicit project or instance programs, recognized interpreter entry points and declared inputs relative to cwd. External programs are resolved and checked before reuse and execution. Before publishing even a partial-failure receipt, recheck policy, fixtures, gitlinks, program and input witnesses. Each stable file observation binds lexical and real paths, device, inode, mode, owner, group, size, mtimeNs, ctimeNs and content SHA-256. Only a ctimeNs-only change between stable observations is accepted; changed bytes (even with restored mtime and size), identity, permissions or an unverifiable file prevent publication. Worktree verification rejects commands found through relative PATH entries. Isolated verification accepts relative PATH programs only when the selected revision proves their path, content and executable mode. Declare other scripts, configuration and dependency locks in inputs. Optional non_advanceable_globs denies evidence advancement when any changed Git path matches, including both paths in a rename. Patterns are repository-root-relative and accept *, ** and ?. The default list is empty. Each repository may replace the entire global list under repos.<repo>.non_advanceable_globs, including clearing it with [].",
    verify_steps: [
      "forge doctor .",
      "forge instance show action install --json",
      "forge instance show stage check --json",
      "forge instance show verification default --json",
      "forge verify --task <task-id> --repo . --mode all",
      "forge verify --task <task-id> --repo . --mode all --profile acceptance",
    ],
  },
  failure_parser: {
    yaml_example: `extensions:
  actions:
    check: {purpose: verify, cwd: ".", argv: [bun, scripts/check.ts]}
    parseFailures: {purpose: parse, cwd: ".", argv: [bun, scripts/parse.ts], inputs: [rules.json]}
  stages:
    check: {action: check, failure_parser: parseFailures}
  verification: {stages: [check], max_parser_input_mb: 8}`,
    io_protocol:
      'stdin receives the exact bytes of the complete redacted verification log. The parser environment supplies PATH=/usr/bin:/bin:/usr/sbin:/sbin, LC_ALL=C and FORGE_VERIFY_CHECKOUT. Credentials and fixture variables are not forwarded. stderr is discarded. FORGE_VERIFY_CHECKOUT identifies the original checkout path, also during replay. Exit 0 and write one UTF-8 JSON object on stdout, e.g. {"version":1,"failures":["check/missing-field"]}. The raw input limit is the effective verification.max_parser_input_mb (repo override, global value, or 4 MiB by default). An input exactly at the limit is allowed. Parser stdout and direct fingerprint JSON each have a separate 4 MiB limit. Timeout is 5000 ms. The runner uses sandbox-exec on macOS (single-process parsers) or bubblewrap with user namespaces and seccomp on Linux x64/arm64. Missing sandbox support yields no fingerprint. Without a parser, the entire combined stdout/stderr log must be one such JSON object, with only optional JSON whitespace around it. For logs containing other output, bind a parser.',
    invariants:
      "Parse deterministically, read-only and offline. Return every failure. Each identifier must be nonempty after trimming and free of truncation or redaction markers. Core hashes 1..4096 distinct identifiers with SHA256. Use direct argv with the parser executable or interpreter and script. Declare additional modules and configuration under inputs relative to cwd. Declared parser programs in the checkout or instance, interpreter scripts and declared inputs are policy-bound. External parser programs are checked before reuse and launch, using only absolute PATH entries. An oversized raw log, invalid output, sandbox failure, timeout or nonzero exit yields no fingerprint. A stage with an oversized official failure log cannot create a baseline waiver. A waiver attachment supplies a separate digest and cannot supply a fingerprint. On macOS, /usr/bin/python3 is an xcrun shim and fails in the read-only sandbox that forbids fork. Use bun or the direct path to a non-shim interpreter. Never invoke forge from a parser.",
    verify_steps: [
      "forge doctor .",
      "forge verify --task <task-id> --repo . --mode all",
      "Replay the configured parser with the official log on stdin and the original FORGE_VERIFY_CHECKOUT; check its exit status, complete stdout JSON and size. Compare the failed stage receipt with the official log replay during waiver create.",
    ],
  },
  review: {
    yaml_example: `extensions:
  review:
    required_roles: {full: [business, quality], targeted: [quality]}
    role_triggers:
      - {role: comments, globs: ["docs/**"]}`,
    io_protocol:
      "Input is task depth and files changed from base to candidate. forge ledger readiness --json returns bindings[].required_review_roles and missing evidence. A readiness gap exits 1. This policy runs no action and has no process timeout or byte budget.",
    invariants:
      "Roles from depth and matching path triggers accumulate. Reports bind a role and an actual base/head range in the current freeze cycle.",
    verify_steps: [
      "forge doctor .",
      "forge instance show review default --json",
      "Freeze the specification with forge ledger freeze <task-id> before readiness can report bindings[].required_review_roles.",
      "forge ledger readiness <task-id> --repo . --json",
    ],
  },
  runtime: {
    yaml_example: `extensions:
  actions:
    readStatus: {purpose: observe, cwd: ".", argv: [bun, scripts/status.ts]}
  runtime:
    status: {action: readStatus, read_only_guarantee: ro-credential, timeout_ms: 15000, max_bytes: 32768, max_lines: 200}`,
    io_protocol:
      "Read FORGE_RT_PRIMITIVE and the applicable FORGE_RT_* selectors (see forge rt --help). Write text or JSON to stdout and diagnostics to stderr. Exit 0 for success. Shared capture defaults to 32768 bytes and 200 lines in 15000 ms. Maxima are 131072 bytes, 1000 lines and 60000 ms.",
    invariants:
      "Bind observe actions for status, logs, metrics and query. Use read-only credentials, endpoints or fixed read-only commands. The adapter and deployment enforce the declared guarantee. Runtime bindings do not use verification input locks.",
    verify_steps: ["forge doctor .", "forge rt list --json", "forge rt status --json"],
  },
  delivery: {
    yaml_example: `extensions:
  actions:
    submit: {purpose: deliver, cwd: ".", argv: [bun, scripts/submit.ts], inputs: [manifest.json]}
    observe: {purpose: observe, cwd: ".", argv: [bun, scripts/observe.ts], inputs: []}
  stages:
    rollout: {action: submit, observe: observe}
  delivery: {endpoint: rollout, stages: [ship, rollout]}`,
    io_protocol:
      "Both actions receive FORGE_ACTION_ID, FORGE_ENDPOINT, FORGE_ACTIVE_STAGE and FORGE_APPROVED_HEADS (JSON array of {repo,head}). Exit 0 for success. The observer writes one JSON object with state (absent, pending, completed or failed), action_id, endpoint and versions. The execution timeout is 60000 ms.",
    invariants:
      "Declare inputs relative to each action cwd and lock the stage when registering delivery. Use a distinct read-only observer. Completion requires the approved action, endpoint and versions to match the observed target.",
    verify_steps: [
      "forge doctor .",
      "forge instance show stage rollout --json",
      "forge ledger readiness <task-id> --json",
    ],
  },
  skill_addenda: {
    yaml_example: `extensions:
  skills:
    ship: {append: .workbench/private-skills/ship-notes.md}
    review: {prepend: .workbench/private-skills/review-notes.md}`,
    io_protocol:
      "prepend and append read Markdown and linked relative resources. override selects a skill directory with SKILL.md. forge sync composes the projection. forge instance show skill <id> --json returns the installed body, source and path. This extension starts no subprocess.",
    invariants:
      "Select one source mode per core skill. Keep sources outside managed discovery directories. The install manifest binds the projection and resources. Skill text supplies guidance and grants no command permissions.",
    verify_steps: [
      "In an instance fixture, create the example sources and run forge sync .",
      "forge doctor .",
      "forge instance show skill ship --json",
    ],
  },
  pr_template: {
    yaml_example: `extensions:
  pr_template:
    repos: ["."]
    title_pattern: '^(feat|fix|docs): .+'
    required_headings: ["## Summary", "## Changes"]
    ordered: true
    disallow_draft: false
    guidance: "Describe the change and its impact."`,
    io_protocol: `The PreToolUse Guard uses local data to check gh pr create, new and edit. --help and create/new --dry-run are exempt.
An explicit -R/--repo takes precedence over GH_REPO. The target must uniquely match a registered repository's local origin by host, owner and name. GH_HOST or the default host supplies a missing host. The Guard uses the command directory to find a registered checkout only when neither target is supplied. The template check skips unresolved or ambiguous targets and repositories outside repos.
For create/new, title_pattern requires a literal --title that matches the regular expression. required_headings requires a literal --body or --body-file path. --fill, --fill-first, --fill-verbose and --web alone cannot supply required values. Edit checks each governed field only when supplied. Shell expansion in governed title, body or file path arguments is rejected. With required_headings, --body-file - (stdin) is rejected and a supplied file takes precedence over --body.
Use a readable regular file of at most 256 KiB inside the workbench or target checkout. Relative paths are resolved from the command directory. Write the file in a separate command before running gh pr with --body-file. A denial identifies each defect and includes the required headings and guidance when configured.`,
    invariants: `Omit repos or use an empty list to cover all registered repositories. A nonempty repos list must name registered repositories. Unknown fields are rejected. title_pattern must be a nonblank valid JavaScript regular expression string. required_headings must be a nonempty array of strings that are nonblank and unique after trimming. At least one of title_pattern, required_headings, or disallow_draft: true is required.
ordered and disallow_draft are booleans. ordered defaults to true and disallow_draft defaults to false. disallow_draft: true rejects --draft on create/new. guidance is an optional string.
Each required heading must match a trimmed line outside fenced code. Its section needs nonblank content outside fences before the next same-level or higher-level ATX heading, a standalone --- line or the end of the body. Heading lines alone do not count as content. With ordered: true, headings with content must occur in the configured order. An unconfigured extension is omitted from instance list and has no doctor hint.`,
    verify_steps: [
      "forge doctor .",
      "forge instance list --json",
      "forge instance show pr_template default --json",
      "To diagnose a skipped check, compare the target repository with the effective repos scope shown above. For an explicit target, run git remote get-url origin in the registered checkouts and use the host, owner and name that uniquely identify the intended in-scope repository.",
      `With the example configuration and from the registered root checkout, the template check accepts this command.
gh pr create --title 'feat: Add search' --body '## Summary
Add search to the results page.

## Changes
Add a search field and filter results.'`,
      `The template check rejects this command because it lacks ## Changes.
gh pr create --title 'feat: Add search' --body '## Summary
Add search to the results page.'
Add ## Changes and its description from the accepted example, then retry.`,
    ],
  },
  commit_policy: {
    yaml_example: `extensions:
  commit_policy:
    repos: ["."]
    subject_pattern: '^(feat|fix|docs): [A-Za-z][A-Za-z0-9 .,!?-]*$'
    max_subject_length: 72
    guidance: "Use an English subject such as feat: Add search."`,
    io_protocol: `The PreToolUse Guard checks git commit for all agents, including subagents. The command directory, Git -C and --git-dir select the registered repository. Linked worktrees share its scope. An unresolved or out-of-scope target is skipped.
Help, read-only requests such as --dry-run, --short and --porcelain, and --no-edit when reusing an existing message are exempt. --status alone still requires a subject. Subjects starting with Merge , Revert , fixup! or squash! are exempt. -n and --no-verify leave the check enabled.
Supply literal -m/--message or -F/--file arguments. The first nonblank, non-comment line supplies the subject. Files must be readable regular files of at most 256 KiB inside the workbench or target checkout. Relative paths start at Git's effective working directory. Write the file in a separate command before running git commit -F <file>. The Guard rejects stdin, shell expansion or an unavailable subject. The denial lists the failed rules or the reason the subject was unavailable and includes configured guidance.`,
    invariants: `Only repos, subject_pattern, max_subject_length and guidance are allowed. Omit repos or use an empty list to cover all registered repositories. A nonempty list must name registered repositories.
At least one subject rule is required. subject_pattern is a nonblank JavaScript regular expression string with its own anchor semantics. max_subject_length is an integer from 1 to 500 and counts Unicode code points. When both rules are set, both must pass. guidance is an optional string.
An unconfigured extension is omitted from instance list and has no doctor hint. Invalid settings fail instance decoding.`,
    verify_steps: [
      "forge doctor .",
      "forge instance list --json",
      "forge instance show commit_policy default --json",
      "In a registered fixture checkout with staged changes and the example configuration, git commit -m 'feat: Add search' passes the policy.",
      "In the same fixture, git commit -m 'update search' receives a denial identifying subject_pattern. Change the subject in the command and retry.",
    ],
  },
  tech_stack: {
    yaml_example: `extensions:
  tech_stack:
    repos:
      ".":
        - id: date-picker
          when: "Selecting dates"
          prefer: "Shared date picker"
          avoid: ["Custom calendar"]
          ref: "docs/components.md"
      # Alternative: file, rules, or both. File rules precede inline rules.
      # library: {file: .workbench/conventions/library.yaml, rules: []}`,
    io_protocol: `Query with forge instance list --json or forge instance show tech_stack <repo> --json.
Each configured item has kind tech_stack, canonical repo id, value {repo, rules}, and source pointing to workbench.yaml. An unconfigured repo is omitted from list and show exits 1.
In tech-spec.md (full) or scope.md (targeted), add ## Tech Stack Check or ## 技术选型核对. Declare each rule exactly once. For a form with date input, the list form is:
- ./date-picker: USE — Uses the shared component
Alternatively, use a table. A page without date input could declare the same rule as follows:
| Rule | Status | Reason |
| --- | --- | --- |
| ./date-picker | N/A | No date inputs |
USE adopts prefer. N/A explains why the scenario does not apply. DEVIATE names an approved alternative. Status is case-insensitive and a reason is required.
A bare id is valid only when unique among attached repos. Use <repo>/<id> across repos with duplicate IDs.
For DEVIATE, explain why prefer cannot meet the requirement and obtain operator agreement. Before freezing, run forge ledger decide <task-id> --key stack:<repo>:<id> --summary "<reason and approved alternative>".`,
    invariants: `Rules require id (ASCII letter or digit first, then letters, digits, _ or -), nonempty when and prefer. Optional avoid lists one or more nonempty alternatives to avoid. Optional ref names a reference.
An external file is a readable workbench-relative YAML array or {rules: [...]}, with no symlinks or parent traversal. IDs are unique per canonical repo across file and inline rules.
Freeze checks only attached repositories. An incomplete, duplicate, ambiguous or invalid declaration or missing decision exits 1. Fix the specification or record the approved decision and retry.
To revise a frozen choice, record any approved deviation and run forge ledger amend <task-id> --scope tech_spec --reason "<reason>". In a targeted task with a frozen stack check, edit only the check section of scope.md. If the scope check fails, restore the surrounding text before retrying freeze.
SPEC_FROZEN stores tech_stack_checks with repo, id, status, reason and decision_seq (null for USE and N/A). Tasks without applicable rules retain the existing freeze behavior. optional_skips: [tech_stack] suppresses doctor hints only.`,
    verify_steps: [
      "forge doctor .",
      "forge instance show tech_stack . --json",
      "forge ledger freeze <task-id>",
      "Inspect SPEC_FROZEN in forge ledger status --task <task-id> --json and match each deviation to its decision_seq.",
    ],
  },
  runs_cleanup: {
    yaml_example: `extensions:
  runs_cleanup:
    warn_total_mb: 1024
    min_dir_mb: 256
    extra_globs: ["**/*.ndjson", "**/heap*.json", "**/.next"]
    reclaimable_globs: ["**/cache"]
    protect_globs: ["reports/summary.ndjson"]
    allow_active_task_cleanup: false
    keep_recent: 1
    triggers: ["manual"]
    repos:
      ".":
        min_dir_mb: 128
        extra_globs: ["**/dist"]
        reclaimable_globs: ["**/generated"]
        protect_globs: ["reports/final"]`,
    io_protocol: `Configure extensions.runs_cleanup in .workbench/workbench.yaml. All fields are optional.
Thresholds are positive integers in MiB. warn_total_mb defaults to 1024 and min_dir_mb to 256. All glob arrays and the repository mapping default to empty.
Each repository key names a registered repository and accepts only min_dir_mb, extra_globs, reclaimable_globs and protect_globs. Each task uses the distinct global and attached repository globs for each array, plus the largest explicitly configured min_dir_mb among its attached repositories or the global threshold if none is set.
Globs match task-run-relative POSIX paths, including top-level paths. Blank strings, absolute paths, backslashes and parent traversal segments are rejected. Invalid values and unknown keys stop cleanup. This extension uses only YAML data.
forge ledger prune --heavy-runs previews candidates. Repeat --task <task_id> to select specific terminal tasks (CLOSED, CANCELLED, ABANDONED). Invalid selections stop before scanning. --apply deletes candidates. Both modes report candidates, retained paths, failures, completed deletions and byte counts in JSON.
Global allow_active_task_cleanup is a strict boolean (default false). keep_recent is a non-negative integer (default 1); preserve matching caches grouped by their run parent, ranked by newest matching entry. Nested matches inherit the enclosing cache group.
triggers accepts manual, on_close, before_verify and size_threshold (default ["manual"]). An empty list disables cleanup. Both manual prune modes require manual in triggers; otherwise they return zero candidates with a disabled-trigger reason. --active-caches previews OPEN task extra_globs and reclaimable_globs when opted in. --heavy-runs includes reclaimable_globs in terminal selection. Both require --apply for removal.
on_close applies terminal cleanup to the newly closed task after successful close. Either before_verify or size_threshold applies reclaimable_globs only across eligible tasks when total runs size strictly exceeds warn_total_mb. Automatic failures warn on stderr and preserve the lifecycle result.
Doctor warns strictly above warn_total_mb. optional_skips: [runs_cleanup] suppresses the optional configuration hint.`,
    invariants: `Cleanup covers terminal task runs (CLOSED, CANCELLED, ABANDONED) and opted-in OPEN task caches. Built-in clone, node_modules and large temporary-only directory selection remains available. Built-in ordinary directory selection retains unknown formats and registered reports. Explicit glob matches may select files or directories at any size, including unregistered reports and other unprotected contents.
Protection covers matching files, whole matching directories, live-work references and registered event meta.report_path entries, and top-level memory.md. All lifecycle and active modes and manual reclaimable selections also protect memory.md, *.log, handoff*.md, acceptance*.md and receipt*.md. An explicitly selected directory containing protected evidence stays in place while safe descendants remain eligible. A protected directory selected solely by the built-in clone or node_modules rule stays in place, and safe descendants may still qualify through explicit rules.
Cleanup resolves symbolic links in registered evidence paths to protect the links, intermediate directories and evidence. Candidate scanning and deletion never traverse links to their targets. Cleanup checks task state and candidate identity before deletion and leaves the ledger unchanged. Failures are reported by path and other safe candidates can proceed.`,
    verify_steps: [
      "Load the example in a fixture with the root repository registered, then run forge doctor .",
      "forge instance show runs_cleanup default --json",
      "forge instance list --json",
      "forge ledger prune --heavy-runs",
      "In a disposable fixture, inspect the preview and run forge ledger prune --heavy-runs --apply.",
    ],
  },
  engineering: {
    yaml_example: `extensions:
  engineering:
    invariants:
      - {id: EI-local, rule: "Validate imports at the boundary."}
    preferences:
      - {id: IP-local, rule: "Use existing helpers."}
      - {id: IP-01, disabled: true}
    repos:
      ".":
        invariants:
          - {id: EI-root, rule: "Keep release inputs reproducible."}
        preferences:
          - {id: IP-01, disabled: false}
          - {id: IP-local, rule: "Use shared release helpers."}`,
    io_protocol: `Query with forge instance show engineering [default|<repo>] --json. Omitting the ID or selecting default returns built-in and global rules. A registered repo (use . for root or ./default for a repo named default) additionally applies its repository layer.
Each item has kind engineering, id, source (core or workbench.yaml), and value {invariants, preferences}. Rules have id, rule and source (default or workbench). Preferences also have enabled, including explicitly disabled records. List includes the global default entry first, then explicitly configured repository entries, only when extensions.engineering is configured. If a configured repo is named default, list contains two engineering items with the same id (default) and source: the first is global and the later one is the repo. Query the global entry with default and the repo entry with ./default.`,
    invariants: `Built-in rules come from the default engineering standards. Invariants can only be appended with {id, rule}; no existing ID may be reused, no disabled field is allowed, and preference operations cannot use invariant IDs.
Preferences can add or replace a rule, or toggle a known ID with boolean disabled. disabled: true cannot include rule. disabled: false restores the existing text unless rule supplies new text. A toggle without rule requires a known ID. Rule IDs begin with an ASCII letter or digit and then contain only letters, digits, underscores or hyphens. IDs compare case-insensitively; duplicates in an array are invalid. Rules must be nonblank.
Only invariants, preferences and repos are permitted globally. Each repo key must be a registered canonical path and accepts only invariants and preferences. All configured repositories are validated before any result is returned. Invalid configuration fails instance queries and doctor; correct or remove the invalid fields and retry. No configuration is required. Invariants and frozen specifications take priority; preferences alone never block review.`,
    verify_steps: [
      "Load the example in a fixture with the root repository registered, then run forge doctor .",
      "forge instance show engineering --json",
      "forge instance show engineering . --json",
      "forge instance list --json",
    ],
  },
  security: {
    yaml_example: `extensions:
  security:
    mode: pre_delivery
    exposure: "Public HTTP API"
    auth_boundary: "Service authorizes access to each account."
    multi_tenant: true
    agentic: false
    untrusted_inputs: ["HTTP request data"]
    assets: ["Account records"]
    out_of_scope: ["Trusted deployment infrastructure"]
    repos:
      ".":
        mode: none
        multi_tenant: false
        untrusted_inputs: []`,
    io_protocol: `Query with forge instance show security [default|<repo>] --json. Omit the ID or use default for the global boundary. Use . for the root repository and ./default for a repository named default.
Each item has kind security, id, source (core or workbench.yaml) and value {mode, exposure, auth_boundary, multi_tenant, agentic, untrusted_inputs, assets, out_of_scope}. List includes the global default first and explicitly configured repository entries afterward, only when extensions.security is configured. A configured repo named default shares the global entry's id and source; use ./default to query the repository entry.`,
    invariants: `All fields are optional. mode accepts none (default) or pre_delivery. exposure and auth_boundary are nonempty strings when provided; both default to empty strings. multi_tenant and agentic are booleans, default false. untrusted_inputs, assets and out_of_scope are arrays of nonempty strings, default [].
Only the global layer accepts repos, whose keys must be registered canonical repository paths. Each repository replaces individual declared fields and inherits omitted fields. Explicit false, none and [] replace inherited values; arrays are replaced as a whole. Null, unknown fields, invalid types and non-mapping layers are rejected. Instance queries and doctor validate every configured repository, including when mode is none.
Enable the independent pre-delivery security review for an effective mode of pre_delivery or a substantive task declaration under ## Security Boundary in the SSOT. An empty heading, example or explanatory text alone does not enable it. With none and no substantive declaration, skip it. Align concrete review targets with the operator before dispatch.`,
    verify_steps: [
      "Load the example in a fixture with the root repository registered, then run forge doctor .",
      "forge instance show security --json",
      "forge instance show security . --json",
      "forge instance list --json",
    ],
  },
};

export type ExtensionKind = keyof typeof contracts;

export function printInstanceContracts(kind: string | undefined, json: boolean) {
  if (kind !== undefined && !Object.hasOwn(contracts, kind))
    throw new Error(
      "Unknown extension contract: " + kind + ". Available: " + Object.keys(contracts).join(", "),
    );
  const contract = kind === undefined ? undefined : contracts[kind as ExtensionKind];
  if (json) {
    console.log(JSON.stringify(contract ?? contracts, null, 2));
    return;
  }
  for (const [name, entry] of Object.entries(contract && kind ? { [kind]: contract } : contracts)) {
    console.log(
      [name, entry.yaml_example, entry.io_protocol, entry.invariants, ...entry.verify_steps].join("\n") +
        "\n",
    );
  }
}
