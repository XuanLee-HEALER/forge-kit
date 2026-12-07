# Running the test suite

Run `bun run test:all` to execute the repository tests. During development, pass the files you want to run, for example `bun run test:all tests/verify/verification-scheduling.test.ts`. The `test:unit` script accepts the same arguments.

The runner defaults to the smaller of 8 and the available CPU parallelism. Set `FORGE_TEST_WORKERS` to a positive decimal integer to choose a worker count, for example `FORGE_TEST_WORKERS=2 bun run test:all tests/verify/verification-scheduling.test.ts`. Values above 32 use 32 workers. An unset, zero or invalid value uses the default.
