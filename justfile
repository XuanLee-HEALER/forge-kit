set shell := ["bash", "-euo", "pipefail", "-c"]
set positional-arguments

# List available development tasks.
default:
    @just --list

# Install the locked Bun dependencies.
setup:
    bun install --frozen-lockfile

# Run type, lint, structure, and version checks.
check:
    bun run check

# Type-check the CLI and UI.
typecheck:
    bun run typecheck

# Lint source files.
lint:
    bun run lint

# Format source files in place.
format:
    bun run format

# Check source formatting.
format-check:
    bun run format:check

# Check module boundaries and structure.
check-structure:
    bun scripts/check-structure.ts

# Check the release manifests.
check-version:
    bun scripts/check-version.ts

# Run the existing Bun test suite entry point.
test:
    bun run test

# Run the full test suite, or the explicitly supplied test files.
test-all *args:
    bun run test:all "$@"

# Run tests affected by the supplied change source.
test-affected *args:
    bun run test:affected "$@"

# Prepare pinned historical upgrade fixtures.
fixtures *args:
    bun scripts/prepare-historical-fixtures.ts "$@"

# Prepare historical fixtures and print their JSON manifest.
fixtures-json *args:
    bun scripts/prepare-historical-fixtures.ts --json "$@"

# Prepare historical fixtures and print verification arguments.
fixtures-args *args:
    bun scripts/prepare-historical-fixtures.ts --print-args "$@"

# Build the CLI, UI service, browser assets, and offline Book.
build:
    bun run build

# Build only the CLI into an empty or CLI-only output directory.
build-cli output="dist":
    bun scripts/build.ts "$1" --cli-only

# Build the standalone Book.
docs-build:
    bun run docs:build

# Serve the standalone Book and open the browser.
docs-serve:
    bun run docs:serve

# Package existing complete build output for portable installation.
package:
    bun scripts/package-portable.ts

# Smoke-test the portable installation in an isolated workspace.
smoke-portable:
    bun scripts/smoke-portable.ts

# Run the complete local CI sequence, preparing historical fixtures if needed.
ci: setup check
    bun scripts/test-with-historical-fixtures.ts
    just build
    just package
    just smoke-portable

# Remove local build output, retaining workbench data and historical fixtures.
clean:
    bun -e 'import { inspectBuildOutput } from "./scripts/build-ui"; inspectBuildOutput("dist", false)'
    rm -rf dist dist-release docs/book

# Run the source CLI with the supplied arguments.
forge *args:
    bun run forge "$@"
