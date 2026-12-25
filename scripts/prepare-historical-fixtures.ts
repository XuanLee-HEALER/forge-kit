import { mkdirSync, renameSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { Command, Option } from "commander";
import {
  fixtureArgumentText,
  fixtureMatches,
  type HistoricalFixtureArtifact,
  type HistoricalFixtureBuilder,
  type HistoricalFixtureGroup,
  prepareHistoricalFixtures,
  stageFixtureCopy,
} from "./historical-fixture-cache";
import { bundles, type HistoricalVersion, releases } from "./historical-fixture-releases";

const root = resolve(import.meta.dir, "..");
const groups: HistoricalFixtureGroup[] = [];
for (const version of Object.keys(releases) as HistoricalVersion[]) {
  const [revision, archiveSha] = releases[version];
  const [cliSha, reviewSha] = bundles[version];
  const prefix = "FORGE_V" + version.replaceAll(".", "");
  const artifacts: HistoricalFixtureArtifact[] = [
    {
      kind: "archive",
      name: version === "0.5.0" ? "FORGE_V05_TEST_ARCHIVE" : prefix + "_TEST_ARCHIVE",
      file: `v${version}.tar`,
      sha256: archiveSha,
    },
    { kind: "cli", name: prefix + "_CLI_FIXTURE_FILE", file: `v${version}-cli.js`, sha256: cliSha },
  ];
  if (reviewSha) {
    artifacts.push({
      kind: "review",
      name: prefix + "_REVIEW_FIXTURE_FILE",
      file: `v${version}-review.js`,
      sha256: reviewSha,
    });
  }
  groups.push({ revision, artifacts });
}
// Archive-only consumers keep their own historical builds.
groups.push(
  {
    revision: "eb139c117be733173648abce723b6eaaf975f7bc",
    artifacts: [
      {
        kind: "archive",
        name: "FORGE_V04_TEST_ARCHIVE",
        file: "v0.4.1.tar",
        sha256: "0fb9dc3bab1714fcdf54e514e46561e4ceca516784301bd98efb00e6e9355468",
      },
    ],
  },
  {
    revision: "ec4daceac5c4783587566cbb4afe58f34d7dfe09",
    artifacts: [
      {
        kind: "archive",
        name: "FORGE_V6_TEST_ARCHIVE",
        file: "v6.tar",
        sha256: "2bc3b8e7307758f2c0ecd37c359e83fda1aa8f4c27eeffad91df059b29d3a48e",
      },
    ],
  },
);

/** Keep subprocess output on stderr and await the terminated command before removing staging. */
async function run(argv: string[], cwd: string, signal: AbortSignal) {
  signal.throwIfAborted();
  const child = Bun.spawn(argv, { cwd, stdout: 2, stderr: "inherit", detached: true });
  const stop = () => {
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
    }
  };
  signal.addEventListener("abort", stop, { once: true });
  try {
    const code = await child.exited;
    signal.throwIfAborted();
    if (code !== 0) throw new Error(`${argv[0]} exited with status ${code}`);
  } finally {
    signal.removeEventListener("abort", stop);
  }
}

/** Stage supplied files and build outstanding artifacts from the pinned Git archive. */
const buildRelease: HistoricalFixtureBuilderWithMode = async (group, missing, stagingDir, signal, online) => {
  const pending: HistoricalFixtureArtifact[] = [];
  for (const artifact of missing) {
    const supplied = process.env[artifact.name];
    if (supplied === undefined) pending.push(artifact);
    else {
      try {
        await stageFixtureCopy(supplied, join(stagingDir, artifact.file), signal);
      } catch (error) {
        throw new Error(`${artifact.name}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }

  const archive = group.artifacts.find(({ kind }) => kind === "archive")!;
  const tar = join(stagingDir, archive.file);
  if (pending.includes(archive)) {
    await run(
      [
        "git",
        "-C",
        root,
        "--no-replace-objects",
        "-c",
        "core.attributesFile=/dev/null",
        "-c",
        "tar.umask=0002",
        "archive",
        "--format=tar",
        "--output",
        tar,
        group.revision,
      ],
      root,
      signal,
    );
  }
  if (pending.every(({ kind }) => kind === "archive")) return;

  const source = join(stagingDir, group.revision);
  mkdirSync(source);
  try {
    if (!missing.includes(archive)) {
      await stageFixtureCopy(join(dirname(stagingDir), archive.file), tar, signal);
    }
    // Extract only the private copy whose exact bytes were verified.
    if (!fixtureMatches(tar, archive.sha256, Buffer.allocUnsafe(1024 * 1024))) {
      throw new Error(`${archive.name}: SHA-256 mismatch`);
    }
    await run(["tar", "-xf", tar, "-C", source], root, signal);
    // The non-minified historical bundles include dependency source paths from this layout.
    await run(
      [
        process.execPath,
        "install",
        ...(online ? [] : ["--offline"]),
        "--frozen-lockfile",
        "--linker=isolated",
      ],
      source,
      signal,
    );
    await run([process.execPath, "run", "build"], source, signal);
    for (const { kind, file } of pending) {
      if (kind === "archive") continue;
      const bundle = kind === "cli" ? "dist/cli.js" : "review-agents/dist/review.js";
      renameSync(join(source, bundle), join(stagingDir, file));
    }
  } finally {
    rmSync(source, { recursive: true, force: true });
  }
};

type HistoricalFixtureBuilderWithMode = (
  ...args: [...Parameters<HistoricalFixtureBuilder>, online: boolean]
) => Promise<void>;

type CliOptions = {
  defaultOutDir: string;
  groups: readonly HistoricalFixtureGroup[];
  build: HistoricalFixtureBuilderWithMode;
};

/** Parse user arguments and prepare fixtures only when Commander runs the action. */
export async function runHistoricalFixtureCli(argv: readonly string[], options: CliOptions) {
  const program = new Command()
    .name("prepare-historical-fixtures")
    .description("Prepare SHA-256-pinned archives and bundles for historical upgrade tests")
    .option("--out <dir>", "output directory", options.defaultOutDir)
    .option("--online", "allow downloading locked historical dependencies from the registry")
    .addOption(new Option("--print-args", "print shell-quoted fixture arguments").conflicts("json"))
    .addOption(new Option("--json", "print the manifest, argument array and counts").conflicts("printArgs"))
    .addHelpText(
      "after",
      "\nThe output directory reserves fixture-env-args.txt. Preparation removes any file or symlink with that name.",
    )
    .action(async ({ out, printArgs, json, online }) => {
      const controller = new AbortController();
      const interrupt = (signal: NodeJS.Signals) => {
        process.exitCode = signal === "SIGINT" ? 130 : 143;
        controller.abort(new Error(`Interrupted by ${signal}`));
      };
      process.on("SIGINT", interrupt);
      process.on("SIGTERM", interrupt);
      try {
        const result = await prepareHistoricalFixtures({
          outDir: out,
          groups: options.groups,
          build: (...args) => options.build(...args, Boolean(online)),
          signal: controller.signal,
        });
        if (json) console.log(JSON.stringify(result));
        else if (printArgs) process.stdout.write(fixtureArgumentText(result.args));
        else console.log(`Historical fixtures: ${result.reused} reused, ${result.built} built`);
      } catch (error) {
        console.error(error instanceof Error ? error.message : String(error));
        if (!controller.signal.aborted) process.exitCode = 1;
      } finally {
        process.off("SIGINT", interrupt);
        process.off("SIGTERM", interrupt);
      }
    });
  await program.parseAsync(argv, { from: "user" });
}

if (import.meta.main) {
  await runHistoricalFixtureCli(process.argv.slice(2), {
    defaultOutDir: join(root, ".workbench/fixtures/historical"),
    groups,
    build: buildRelease,
  });
}
