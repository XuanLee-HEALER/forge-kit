# Running the test suite

Run `bun run test:all` to execute the repository tests. During development, pass the files you want to run, for example `bun run test:all tests/verify/verification-scheduling.test.ts`. The `test:unit` script accepts the same arguments.

The runner defaults to the smaller of 8 and the available CPU parallelism. Set `FORGE_TEST_WORKERS` to a positive decimal integer to choose a worker count, for example `FORGE_TEST_WORKERS=2 bun run test:all tests/verify/verification-scheduling.test.ts`. Values above 32 use 32 workers. An unset, zero or invalid value uses the default.

## Historical upgrade fixtures

Run `bun scripts/prepare-historical-fixtures.ts` to prepare the pinned Git archives
and release bundles in `.workbench/fixtures/historical/`. Use `--out <dir>` to pick
a different cache directory. First-time preparation uses local Git history and the
historical Bun lockfiles with the local offline install cache. Rerun the command
to verify all files and rebuild any missing or mismatched fixtures.

An existing pinned artifact can also be provided through its fixture environment
name, for example `FORGE_V076_CLI_FIXTURE_FILE=/path/to/v076-cli.js`. For a cache
miss, the preparer stages the supplied regular file and verifies its pinned
SHA-256 before publishing it. A missing historical Git object, build error,
invalid supplied file, digest mismatch or publication failure exits nonzero and
reports the affected fixture on stderr. Rerunning reuses files already published.

For v0.5.2 through v0.5.4, the original bundles contain build-location comments.
A new local build can differ even with the same lockfile. If so, supply the six
original files using `FORGE_V052_CLI_FIXTURE_FILE` and `FORGE_V052_REVIEW_FIXTURE_FILE`,
repeating with `V053` and `V054`. Keep the cache private. Do not commit the bundles.

On success, `fixture-env-args.txt` contains shell-quoted arguments. `--print-args`
prints only that text. For automation, `--json` prints only an object with
`manifest` entries (`name`, absolute `path` and `sha256`), the reusable `args`
array and the `reused` and `built` counts. `built` counts newly published files,
including verified copies of supplied artifacts. Forward `args` directly as
process arguments to preserve spaces and special characters in paths.

```sh
task_id=release-upgrade
bun -e '
const prep = Bun.spawnSync(["bun", "scripts/prepare-historical-fixtures.ts", "--json"], { stderr: "inherit" });
if (prep.exitCode !== 0) process.exit(prep.exitCode || 1);
const { args } = JSON.parse(prep.stdout.toString());
const child = Bun.spawn(["forge", "verify", "--task", process.argv[1], "--repo", ".", "--mode", "all", "--isolated", ...args], {
  stdout: "inherit",
  stderr: "inherit",
});
process.exit(await child.exited);
' "$task_id"
```

An existing pinned `FORGE_FIXTURE_BUN_CACHE` dependency archive can still be
passed separately with `--fixture-env FORGE_FIXTURE_BUN_CACHE=/path/to/cache.tar`.
The test runner verifies that optional archive independently.
