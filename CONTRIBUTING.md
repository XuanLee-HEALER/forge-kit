# Contributing to forge-kit

## Development environment

forge-kit targets macOS (Darwin) and the OpenAI Codex workflow. Install Git, Bun >= 1.4.4, just, mdBook and mdbook-mermaid. Use Bun 1.4.4 for reproducible historical fixture preparation. Full tests also require Chrome (set `FORGE_BROWSER_EXECUTABLE` to its executable).

Clone the repository and run:

```sh
just setup
just check
just test-affected --changed-file src/bin/cli.ts
just ci
```

`just` lists the available development tasks. `just ci` prepares historical fixtures, runs the full test suite, builds the CLI, UI and Book, packages the portable release and runs its isolated smoke test. Historical fixture preparation needs complete Git history. See the [development and testing chapter](docs/src/04-operations/development-and-testing.md) for cold-cache and offline workflows.

## Branches and pull requests

- Work on a feature branch. All changes to `main` must go through a pull request with the required checks and reviews. Direct pushes, force pushes and administrative bypasses of the PR gate are prohibited.
- Use English Conventional Commits (for example, `fix(cli): preserve release version output`). Each commit should be a focused, buildable slice with relevant checks passing.
- Preserve public contracts and include relevant tests for behavior changes. Run `just check` and `just ci` before submitting.
- Complete the pull request template with a summary, changes and actual verification results.
- Keep the versions in `package.json` and `kit.toml` synchronized when preparing a release.

## Documentation and license

The bilingual README files are project landing pages. Maintain operational and architecture documentation in the Book under `docs/src/` and run `just docs-build` for documentation changes. CLI usage belongs in command help.

Contributions are subject to the repository's single [MITNC-1.0 license](LICENSE). Read its complete terms before contributing or redistributing the work.
