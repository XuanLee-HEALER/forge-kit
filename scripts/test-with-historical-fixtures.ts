import { parseTestArgumentsOrExit } from "./test-suite-plan";

/** Prepare pinned historical fixtures, then pass their manifest to the full test runner. */
parseTestArgumentsOrExit(process.argv.slice(2));
const prep = Bun.spawn(["just", "fixtures-json", "--online"], {
  stdout: "pipe",
  stderr: "inherit",
});
const [stdout, code] = await Promise.all([new Response(prep.stdout).text(), prep.exited]);
if (code !== 0) process.exit(code || 1);

const { manifest, built, reused } = JSON.parse(stdout) as {
  manifest: { name: string; path: string; sha256: string }[];
  built: number;
  reused: number;
};
console.log(`Historical fixtures: ${reused} reused, ${built} built`);
const fixtureEnv = Object.fromEntries(manifest.map(({ name, path }) => [name, path]));
const child = Bun.spawn(["just", "test-all", ...process.argv.slice(2)], {
  env: { ...process.env, ...fixtureEnv },
  stdout: "inherit",
  stderr: "inherit",
  stdin: "inherit",
});
process.exit(await child.exited);
