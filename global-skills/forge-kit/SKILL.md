---
name: forge-kit
description: "Bootstrap a forge-kit workbench from a real repository when starting Codex outside an initialized instance, or after installing the portable CLI."
---

# Bootstrap forge-kit

forge-kit is a macOS, Codex-first workbench for specification-driven development with an evidence ledger. See https://xuanlee-healer.github.io/forge-kit/ or the local Book at `/docs/` after running `forge ui serve` or `forge ui start`.

1. Check `forge --version` and `forge --help`. Identify the real Git main checkout(s) and confirm the intended workbench location with the user: the repository root for a single repository, or a shared parent directory for sibling repositories. Run `forge init <dir>` to install managed assets and private templates, then `forge add-repo <repo-path> --workbench <dir>` for the root or each direct child repository.
2. From the workbench, run `forge apply --json`. Inspect the actual directories, project manifests, scripts, CI and repository conventions. Check commands and working directories with the user, then complete the root repository card `.workbench/root-repo.md` or child cards `.workbench/repos/<repo>.md`, preparation and verification stages, `review` and `tech_stack` in `.workbench/workbench.yaml`, and a minimal `AGENTS.local.md`. Preserve existing configuration and avoid blindly applying templates.
3. Run `forge doctor --json` and resolve findings. Inspect `hooks_trust` independently of `ok` and the exit status. `checked: false` with counts of 0/0 means trust is unknown. When `checked: true`, `trustedCount < totalCount` signals untrusted handlers and 0/0 means there are no handlers to check. Counts do not verify individual current handlers or their contents; equal counts alone cannot confirm trust. Use `hooksPath` to identify the configuration and follow `hint` when present. Before handoff, always verify current hooks' trust in the workbench Codex session via `/hooks` or Codex Desktop Settings → Hooks and review and approve appropriate untrusted hooks. Rerun `forge doctor --json` and confirm trust and resolution of outstanding issues before handoff.
4. Optionally run `forge rex install` and `forge ui start` to enable Rex and Observatory. Switch to the instance directory and restart or open a new Codex session so it automatically loads the managed `AGENTS.md` and full workflow skills.
