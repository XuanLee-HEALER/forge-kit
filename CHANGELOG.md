# Changelog

## [0.13.37]

- Bound macOS verification lsof probes by reducing only their child process soft descriptor limit, preserving the existing timeout and requiring precise ownership and no-writer evidence. Restrict cancellation queries to bounded batches of candidate stdin holders and confirm ambiguous hits individually.
- Clarify default verification evidence reuse after small repairs and synchronize the source, kit and documentation versions.

## [0.13.36]

- Establish five-dimensional specification review, including vertical traceability, independent specification comparison, resilient design, verifiable tests and issue routing, with a shared security rubric from specification review through independent pre-delivery inspection.
- Add optional Rex relay spawning with sequence-based deduplication, readiness verification and manual recovery, and targeted handoff notifications with live session identity checks, ledger-bound facts and strict human approval isolation. Preserve ledger receipts when the optional operation fails.
- Synchronize the managed workflow skills, book and source and kit versions.

## [0.13.35]

- Add repository-local development skills with an explicit synchronization command, keeping them separate from managed workbench assets and portable releases.
- Revise the book around engineering questions and a continuous order-filtering example, including dedicated chapters on partitioned review and incremental acceptance.
- Synchronize the source and kit versions and strengthen documentation and distribution contract checks.

## [0.13.34]

- Reorganize the entire book around onboarding, workflow, control plane and maintenance, with a continuous case study and synchronized documentation contracts.

## [0.13.33]

- Materialize asynchronous read models in bounded background workers with lightweight initial snapshots, freshness metadata, refresh completion notifications and binding-aware invalidation.
- Navigate Observatory through a global instance matrix, workspace health and configuration, five-node task workflow and on-demand evidence panels. Load archived tasks only when opened, with search, status filters and pagination.
- Build the browser with React 19, Tailwind CSS 4 and Base UI, retaining the three static assets and independent Bun HTTP service. Add persistent light and dark themes, keyboard navigation and scoped live refresh.
- Notify Rex of manual review blocking only when the circuit breaker triggers, clear its status after successful pass or authorized recovery, and document pane-local question settings under the shared Codex daemon.
- Synchronize the architecture and operations book and the source and kit versions.

## [0.13.32]

- Scope amendments to selected attached repositories with repeatable `--repo` options, preserving historical all-task events and calculating review floors by repository and role.
- Preserve valid phase checkpoint prefixes across amendments and refreezes, and reuse eligible sibling-repository evidence while requiring coverage of new commits.
- Require renewed human SSOT confirmation before full-mode requirement and invariant refreezes, with an explicit amendment target for specification directory migrations.
- Guide iterative reviews toward optional checkpoints and precise repository selection, and clarify isolated test-resource cleanup, residual evidence, and escalation limits.
- Synchronize the managed skills, documentation, and source and kit versions.

## [0.13.31]

- Materialize the bound baseline snapshot in isolated verification for accurate affected-test selection and accept valid non-active or unrelated Rex status records while preserving strict foreground ownership checks.

- Resolve eligible Rex panes for new root sessions under a shared Codex daemon by unique recent foreground activity, then by unique unnamed pane, and finally by process start time.
- Preserve live session occupancy, reject conflicting or incomplete multi-pane evidence, and keep recording sessions when no binding can be established. Recheck pane identity before registration and renaming, with status queries limited to the existing discovery budget.
- Synchronize the Rex session registration and troubleshooting documentation and set the source and kit versions to 0.13.31.

## [0.13.30]

- Share read-only verification preparation between plan and execution, preserving their execution and evidence boundaries, with plan/execution parity regressions (PR #27).
- Split incremental evidence evaluation into explicit inputs and evaluation-local caches while retaining evidence acceptance and later invalidation semantics; cover isolation between evaluations (PR #27).
- Enforce the ledger SQL boundary with a static direct-call structure check, move doctor and sweep queries behind typed ledger APIs, and cover rejected and legal calls, verification history windows and sweep snapshots (PR #27).
- Split Observatory browser contracts by artifact/event/session/diff, cost rollup, and task evidence while preserving their public type re-export entry point used by existing UI consumers and type checks (PR #27).
- Extend the existing EI-01 engineering invariant to require shared authoritative derivation and preparation across entrances, modes and projections, retaining the seven invariants and six implementation preferences from one managed Markdown source.
- Add three design checks before implementation, covering shared derivation, responsibility boundaries and domain storage ownership.
- Establish Live Contract First for applicable external protocols, from authorized read-only probes before specification derivation through non-interactive live verification and explicit evidence gaps.
- Guide applicable stateful and dual-mode test specifications toward differential, invariant or state-sequence property testing, with independent review of observable assertions and combination boundaries.
- Add engineering-default and managed-guidance regression coverage, synchronize the architecture and operations book, and set the source and kit versions to 0.13.30.

## [0.13.29]

- Analyze collaboration drift with separate task, external and three-way merge conflict paths, forward and diverged-history modes, and stage impact estimates; support strict verdict-based exits.
- Reuse eligible deterministic stage passes across specification refreezes at the same HEAD after rechecking policy, execution inputs and original evidence.
- Configure timeouts independently for verification stages, record elapsed stage durations and preview configured verification without execution or evidence writes.
- Diagnose coarse timeouts, unscoped stages, missing shared harnesses and recent slow or timed-out stages; declare shared setup, stage and teardown harnesses with drift and cleanup policies.
- Select affected tests through scoped mappings and static dependencies, including both sides of mapping edits, without unnecessary full-suite fallback.
- Explain why actual verification stages could not inherit prior passes, with bounded redacted diagnostics in receipts, previews and Observatory history and summaries.
- Synchronize the architecture and operations book with the current implementation, covering collaboration drift, verification evidence and harness governance.

## [0.13.28]

- Configure reclaimable run artifacts, opt-in active cache pruning with recent-group retention, and threshold or close-triggered cleanup while preserving evidence and live work.
- Select and inherit verification stages by causal inputs and per-path include and exclude conditions.
- Add named verification profiles with independent receipts and required-profile delivery gates.
- Diagnose missing declared inputs and reject forbidden paths before verification. Record explicit stage narrowing separately from execution or reuse and require valid original pass evidence for readiness.
- Guide development and review by actual affected contracts and existing verification evidence.
- Synchronize the architecture and operations book with this release, document instance extension contracts, and add engineering lessons and methodology references.

## [0.13.27]

- Prevent Rex notifications from crossing shared Codex daemon process boundaries while preserving direct terminal notifications.
- Preserve Rex command argument boundaries and isolate uncertain pane identities when resolving notification ancestry.
- Return Guard denials to the agent without signaling a Rex wait for manual permission.
- Recheck program and input identity, permissions and content before publishing verification receipts, allowing stable metadata-only ctime changes.
- Preserve valid stage-level passes from partial failures and phase runs, support same-commit and unaffected cross-commit inheritance, and validate original provenance and later invalidations at receipt and delivery boundaries.
- Add bounded verification-stage retries for normal nonzero exits, with attempt counts and recovery markers in receipts.
- Retry up to three failed test files individually once after the regular suite, report recovered files and reduce default worker concurrency under high load.

## [0.13.26]

- Allow managed runs to disable Rex native questions with `FORGE_REX_ASK`, preserving environment status and native-tool fallback.
- Deliver Rex program status from piped stderr when local terminal ancestry and device ownership can be verified.

## [0.13.25]

- Cover Rex, global skill management, hooks, audit and indirect subprocess consumers in affected test selection, and synchronize the test weights with the current suite.
- Consolidate ledger implementation paths, move shared instance registration and response redaction below UI and Rex, and enforce the updated dependency boundaries.
- Encapsulate ledger queries and updates behind typed interfaces, preserve delivery transaction boundaries and close database connections on initialization failure.
- Include abandoned tasks in retention-based pruning and all terminal tasks in heavy-run cleanup and diagnostics, preserving evidence protection and checking task and directory identity before deletion.
- Split delivery orchestration, diagnostics, specification lock checks and task summary components along their existing responsibilities, with no public interface changes.
- Include `global-skills` in the package manifest and refresh the architecture and operations documentation.

## [0.13.24]

- Keep routine reviews grounded in reachable business paths, frozen contracts and actual losses, and move defensive contract checks to an independent, optional pre-delivery review.
- Track stable open issue IDs to distinguish recurring blockers from newly surfaced issues, preserving legacy convergence behavior and independent L3 accounting.
- Add effective global and repository security boundary configuration, managed read-only Deep review guidance, and operator decisions for pre-delivery defensive findings.
- Select verification stages by the full task diff, with always-run stages and validated cross-commit inheritance of unaffected stage evidence.
- Check declared action inputs and required fixture files before checkout or preparation, and expose execution, reuse and skip results with original receipt provenance.
- Guide development toward affected tests and a single task-level verification of each stable delivery candidate.
- Reduce Guard specification and test lock check latency with readonly ledger snapshots, shared per-check reads, and conservative path filtering while preserving existing lock and failure semantics.
- Add `forge ledger abandon` to end an open task with an audited reason, release its physical locks, and retain its history in ledger queries and Observatory without counting it as delivered.
- Derive current release expectations in tests from `package.json` and ensure temporary UI test service processes are reclaimed on success, failure, and test process exit.

## [0.13.21]

- Open existing quiet WAL ledgers for readonly queries without schema changes, preserving committed WAL data and refusing unsafe immutable fallback when the WAL is nonempty.

## [0.13.20]

- Report Codex hook trust after initialization and guide users through session reload and trust verification before specification confirmation.
- Expose standalone global Codex skill status and ownership-checked installation for source and portable distributions.
- Bound review session reuse by effective phase checkpoints, target repair reviews to affected roles, and delegate large-material sampling with deterministic evidence.

## [0.13.19]

- Define seven engineering invariants and six implementation preferences in the managed default engineering standards, with one shared source for documentation and built-in rules.
- Add optional global and per-repository engineering configuration, effective instance queries and complete validation, protecting invariants while allowing preferences to be extended, replaced, disabled and restored.
- Align implementer and quality-review guidance with effective rules, risk-based invariant assessment and non-blocking implementation preferences.

## [0.13.18]

- Assess review findings using declared trust boundaries and actual losses, dispatch repair reviews by the current review plan, and focus controller synthesis on worker evidence.
- Group related implementation work, preserve independent testing, and use deterministic screening and batch coordination for large reviews and delegations.
- Keep task run directories for lightweight evidence, deny direct Git checkout creation inside runs, and diagnose the largest open and closed task directories plus heavy directory examples.

## [0.13.17]

- Offer an optional global Codex `$forge-kit` skill for cold-start workbench setup, with explicit install and skip flags and ownership-checked updates and removal.
- Validate the independent skill asset in portable packaging and installation, preserving compatibility with older releases.
- Include Codex hook trust diagnostics in `forge doctor --json`.

## [0.13.16]

- Add opt-in phase checkpoints and pivots within an open task, with atomic per-repository evidence, explicit decision supersession and checkpoint invalidation.
- Reuse valid signed-off review prefixes across specification refreezes and review the remaining range against the current specification.
- Support targeted verification stages and their dependencies, and require a separate current full verification before final readiness and close.
- Show phase state, checkpoints and pivot history in ledger status, Task Memory, compact hooks and Observatory, and mark older Session Relay records stale.

## [0.13.15]

- Preserve core rules, specification and repository state, delivery readiness guidance, and the latest complete decisions within compact session memory budgets, with local-rule reread reminders when needed.
- Read active checkout HEAD metadata directly without invoking Git, including linked worktrees and gitfile checkouts, and expose live HEAD in task memory.
- Mark stale Session Relay records with specific reasons, deprioritize their summaries, retain the full recorded evidence in JSON, and recover task focus from current-session ledger events.
- Attribute task commands, verification and delivery evidence to the current session.
- Support renewed `SPEC_CONFIRMED` approval after material requirement amendments, including native Rex approval panels and confirmation bound to the amended requirement snapshot.
- Add `forge ledger review-resume` to reset scoped review circuit-breaker counts with explicit operator authorization while retaining historical review evidence.
- Discover active Codex panes under the shared Rex app-server daemon even when exited terminal observations omit foreground fields.
- Bind and rename the unique eligible newly started Rex pane for new or resumed sessions when several unoccupied candidates exist, using a 120-second startup window and preserving ambiguity and identity safeguards.
- Keep routine GitHub CI focused on checks and build-and-smoke. Move the complete four-shard test matrix and historical fixture preparation to the manual Full Tests workflow. Releases continue to use CI success evidence for the existing commit or identical-tree gate, and local full validation retains all tests.

## v0.13.14 — 2026-12-26

- Continue independent verification stages after a failure by default, with explicit dependencies and per-repository fail-fast overrides.
- Record actual stage results, dependency blocks and independent stage waivers in one verification receipt, and keep evidence consumers and Observatory aligned.
- Define lightweight and full subtask criteria, and explain how to split checkout creation from merge or pull commands when Guard cannot determine the target.

## v0.13.13 — 2026-12-26

- Put five decision rules up front in the independent external PR triage skill, with a dedicated playbook for complete comment collection, decisions and replies.
- Assess soft protection by its promised guarantees, require effective fixes, and stop accumulating partial patches that transfer failures.
- Distribute the triage playbook as a managed relative skill resource through normal installation and upgrades.

## v0.13.12 — 2026-12-26

- Gate tagged portable releases on verified CI success for the release commit or the head of a merged pull request with an identical Git tree.
- Cancel superseded CI runs for the same pull request and rebalance macOS test shards.
- Stabilize audit refresh and browser pagination tests under CPU contention.

## v0.13.11 — 2026-12-26

- Support Rex 1.0.1 API revisions, OSC 7 local directory URIs, nested client versions and terminal observations with nullable fields.
- Resolve direct-launch panes through the foreground process directory and keep local question dialogs available under Codex 0.180.0's shared daemon.
- Verify the live root Codex process before binding or renaming panes, and preserve one-use native approvals across shared-daemon prompt hooks.

## v0.13.10

- Add optional native Rex question dialogs, actionable approval and task panels, and program-status notifications on macOS.
- Preserve human prompt-hook approval witnesses and provide terminal fallbacks when Rex is unavailable.
- Register root Codex sessions with stable names, rename Rex panes when available, and link local session searches to task and audit evidence.
- Manage the Rex Lua integration through install, status, doctor and uninstall, and document the native workflow in the Book.

## v0.13.9

- Add a macOS portable distribution, checksum-verified installation, versioned upgrades and uninstall.
- Unify development tasks through just, including reproducible packaging, an isolated portable smoke test and cold historical-fixture preparation.
- Prepare GitHub Actions CI, tagged releases and GitHub Pages documentation deployment.
- Adopt MITNC-1.0 and add contribution, security and issue-reporting guidance.
- Introduce bilingual project landing pages and installation and getting-started chapters in the Book.

## v0.13.8 — 2026-12-25

- Split ledger domains and enforce their dependency DAG. Centralize ledger reads and typed Observatory snapshot queries.
- Separate CLI registration, Git reads, shell analysis, doctor diagnostics and session statistics.
- Preserve affected-test coverage across relocated modules and implicit consumers.

## v0.13.7 — 2026-12-25

- Establish acyclic top-level domain dependencies and consolidate Darwin filesystem and process operations.
- Replace deprecated APIs and check TypeScript suggestions.
- Cover IME recovery and launcher contracts.

## v0.13.6 — 2026-12-25

- Introduce append-only specification addenda, independent review-role coverage and pending range planning.
- Record human review dispositions and evidence summaries, retaining eligible historical review bindings and dispositions on same-branch reattachment.
- Enforce independent child history and resolve launcher symlinks physically.

## v0.13.5 — 2026-12-24

- Select affected tests from committed Git changes and bind stage selection to candidate revisions.
- Preserve verification inheritance bindings and document affected-test inputs.
- Enforce event-driven verification orchestration and obsolete-run cancellation.

## v0.13.4 — 2026-12-24

- Add configurable, scoped Git commit-subject policies to Guard and preserve commit help behavior.

## v0.13.3 — 2026-12-23

- Preserve eligible evidence and locked tests across child absorption with exact repository and freeze bindings.
- Bound configurable verification parser inputs and distribute isolated delegation rules.
- Improve review advancement failure precedence and audit redaction.

## v0.13.2 — 2026-12-23

- Add evidence advancement against pinned task snapshots, including delivery and audit witnesses.
- Introduce tiered review dispatch, native review controller installation and nested review-session cost attribution.
- Reconcile live session billing and preserve cumulative usage identities across rollout copies.
- Bind fixed Git ranges to Observatory's read policy.

## v0.13.1 — 2026-12-23

- Record Session Relay receipts and recover progress through task memory.
- Track review convergence across technical refreezes and advise on large review and delivery diffs.
- Cap compact session context at 4500 UTF-8 bytes.

## v0.13.0 — 2026-12-22

- Introduce scoped runbooks, audited emergency sessions and task cleanup.
- Revalidate wave approvals, audit matching and sweep destinations.
- Preserve the close event tip and scope frozen-test checks to selected runbook attachments.
