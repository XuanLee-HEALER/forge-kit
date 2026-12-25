import { expect, test } from "bun:test";
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { createHash } from "node:crypto";
import { join, relative } from "node:path";
import { type Attempt, fixtureBytes, groups } from "./historical-fixtures-fixture";
import { sandbox } from "../helpers/sandbox";

const launcher = join(import.meta.dir, "historical-fixtures-fixture.ts");
const artifacts = groups.flatMap(({ artifacts }) => artifacts);
const [retained, repair, finish] = artifacts;
const argumentsFile = "fixture-env-args.txt";
const fixtureFiles = artifacts.map(({ file }) => file).sort();

function workspace() {
  const s = sandbox();
  const out = join(realpathSync(s.work), "test output's cache");
  const trace = join(s.root, "builder.jsonl");
  function launch(args: string[], fault?: string) {
    return Bun.spawn([process.execPath, launcher, ...args], {
      cwd: s.work,
      env: { ...s.env, FIXTURE_TRACE: trace, FIXTURE_FAULT: fault },
      stdout: "pipe",
      stderr: "pipe",
      timeout: 5_000,
    });
  }
  function attempts(): Attempt[] {
    if (!existsSync(trace)) return [];
    const output = readFileSync(trace, "utf8").trimEnd();
    return output ? output.split("\n").map((line) => JSON.parse(line)) : [];
  }
  return { ...s, out, launch, attempts };
}

async function report(child: ReturnType<ReturnType<typeof workspace>["launch"]>) {
  const [code, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return { code, stdout, stderr };
}

function manifestFor(out: string) {
  return artifacts.map(({ name, file, sha256 }) => ({ name, path: join(out, file), sha256 }));
}

function expectVerified(directory: string, artifact: (typeof artifacts)[number]) {
  const path = join(directory, artifact.file);
  expect(lstatSync(path).isFile()).toBe(true);
  expect(createHash("sha256").update(readFileSync(path)).digest("hex")).toBe(artifact.sha256);
}

function identity(path: string) {
  const { dev, ino, mtimeNs, ctimeNs } = lstatSync(path, { bigint: true });
  return { dev, ino, mtimeNs, ctimeNs, bytes: readFileSync(path) };
}

function expectClean(s: ReturnType<typeof workspace>) {
  for (const { stagingDir } of s.attempts()) expect(existsSync(stagingDir), stagingDir).toBe(false);
}

test("T02/F01 only missing, damaged or non-regular historical fixtures are rebuilt", async () => {
  const s = workspace();
  const run = async (reused: number, built: number, rebuilt: string[]) => {
    const previousAttempts = s.attempts().length;
    const result = await report(s.launch(["--out", s.out, "--json"]));
    expect(result.code, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ manifest: manifestFor(s.out), reused, built });
    for (const artifact of artifacts) expectVerified(s.out, artifact);
    expect(
      s
        .attempts()
        .slice(previousAttempts)
        .map(({ name }) => name),
    ).toEqual(rebuilt);
    expect(readdirSync(s.out).sort()).toEqual(fixtureFiles);
    expectClean(s);
  };

  try {
    await run(
      0,
      3,
      artifacts.map(({ name }) => name),
    );
    const paths = artifacts.map(({ file }) => join(s.out, file));
    const pristine = paths.map(identity);
    await run(3, 0, []);
    expect(paths.map(identity)).toEqual(pristine);

    const repairPath = join(s.out, repair.file);
    rmSync(repairPath);
    await run(2, 1, [repair.name]);
    expect(paths.filter((path) => path !== repairPath).map(identity)).toEqual([pristine[0], pristine[2]]);

    const { atime, mtime, size } = lstatSync(repairPath);
    writeFileSync(repairPath, "x".repeat(size));
    utimesSync(repairPath, atime, mtime);
    await run(2, 1, [repair.name]);
    expect(paths.filter((path) => path !== repairPath).map(identity)).toEqual([pristine[0], pristine[2]]);

    const validLinkTarget = join(s.root, "verified bytes");
    writeFileSync(validLinkTarget, fixtureBytes.get(repair.file)!);
    const linkTargetBefore = identity(validLinkTarget);
    rmSync(repairPath);
    symlinkSync(validLinkTarget, repairPath);
    await run(2, 1, [repair.name]);
    expect(identity(validLinkTarget)).toEqual(linkTargetBefore);
    expect(paths.filter((path) => path !== repairPath).map(identity)).toEqual([pristine[0], pristine[2]]);
  } finally {
    s.cleanup();
  }
}, 15_000);

for (const [fault, reason] of [
  ["history", /missing history object/],
  ["install", /fixture install failed/],
  ["build", /fixture build failed/],
  ["digest", /SHA-256/],
  ["publish", /EISDIR|ENOTDIR|rename|publish/i],
] as const) {
  test(`T03/F02 ${fault} failure preserves earlier verified files and permits incremental repair`, async () => {
    const s = workspace();
    try {
      mkdirSync(s.out);
      const retainedPath = join(s.out, retained.file);
      const repairPath = join(s.out, repair.file);
      const finishPath = join(s.out, finish.file);
      writeFileSync(retainedPath, fixtureBytes.get(retained.file)!);
      const retainedBefore = identity(retainedPath);
      if (fault === "publish") {
        mkdirSync(finishPath);
        writeFileSync(join(finishPath, "occupant"), "keep");
      } else if (fault !== "history") {
        writeFileSync(finishPath, "old corrupt fixture\n");
      }
      const finishBefore = fault === "history" || fault === "publish" ? undefined : identity(finishPath);
      const occupiedFile = join(finishPath, "occupant");
      const occupiedBefore =
        fault === "publish"
          ? { inode: lstatSync(finishPath, { bigint: true }).ino, occupant: identity(occupiedFile) }
          : undefined;

      const args = ["--out", s.out, "--json"];
      const failed = await report(s.launch(args, fault));
      expect(failed.code).not.toBe(0);
      expect(failed.stdout).toBe("");
      expect(failed.stderr).toContain(finish.name);
      expect(failed.stderr).toMatch(reason);
      expectVerified(s.out, repair);
      expect(identity(retainedPath)).toEqual(retainedBefore);
      const repairBefore = identity(repairPath);
      expect(existsSync(join(s.out, argumentsFile))).toBe(false);
      const expectedFiles = [retained.file, repair.file, ...(fault === "history" ? [] : [finish.file])];
      expect(readdirSync(s.out).sort()).toEqual(expectedFiles.sort());
      expectClean(s);
      if (occupiedBefore) {
        expect(readdirSync(finishPath)).toEqual(["occupant"]);
        expect(lstatSync(finishPath, { bigint: true }).ino).toBe(occupiedBefore.inode);
        expect(identity(occupiedFile)).toEqual(occupiedBefore.occupant);
        rmSync(finishPath, { recursive: true });
      } else if (finishBefore) {
        expect(identity(finishPath)).toEqual(finishBefore);
      } else {
        expect(existsSync(finishPath)).toBe(false);
      }

      const previousAttempts = s.attempts().length;
      const recovered = await report(s.launch(args));
      expect(recovered.code, recovered.stderr).toBe(0);
      expect(JSON.parse(recovered.stdout)).toMatchObject({ reused: 2, built: 1 });
      expect(
        s
          .attempts()
          .slice(previousAttempts)
          .map(({ name }) => name),
      ).toEqual([finish.name]);
      for (const artifact of artifacts) expectVerified(s.out, artifact);
      expect(identity(retainedPath)).toEqual(retainedBefore);
      expect(identity(repairPath)).toEqual(repairBefore);
      expect(readdirSync(s.out).sort()).toEqual(fixtureFiles);
      expectClean(s);
    } finally {
      s.cleanup();
    }
  });
}

test("T03/F03 SIGTERM during a private build clears staging and leaves only verified fixture output", async () => {
  const s = workspace();
  const args = ["--out", s.out, "--json"];
  const child = s.launch(args, "pause");
  const outcome = report(child);
  try {
    let pending: Attempt | undefined;
    const deadline = performance.now() + 3_000;
    while (!pending && performance.now() < deadline && child.exitCode === null) {
      pending = s.attempts().find(({ name }) => name === finish.name);
      if (!pending) await Bun.sleep(10);
    }
    expect(pending).toBeDefined();
    expectVerified(pending!.stagingDir, finish);
    for (const artifact of [retained, repair]) expectVerified(s.out, artifact);
    const before = [retained, repair].map(({ file }) => identity(join(s.out, file)));
    child.kill("SIGTERM");
    const interrupted = await outcome;
    expect(interrupted.code).not.toBe(0);
    expect(interrupted.stdout).toBe("");
    expect(interrupted.stderr).toContain(finish.name);
    expect(interrupted.stderr).toContain("Interrupted by SIGTERM");
    expect(readdirSync(s.out).sort()).toEqual([retained.file, repair.file].sort());
    expectClean(s);
    expect([retained, repair].map(({ file }) => identity(join(s.out, file)))).toEqual(before);

    const recovered = await report(s.launch(args));
    expect(recovered.code, recovered.stderr).toBe(0);
    expect(JSON.parse(recovered.stdout)).toMatchObject({ reused: 2, built: 1 });
    expectVerified(s.out, finish);
    expect([retained, repair].map(({ file }) => identity(join(s.out, file)))).toEqual(before);
    expect(readdirSync(s.out).sort()).toEqual(fixtureFiles);
    expectClean(s);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await outcome;
    s.cleanup();
  }
});

test("T04/F04 the default and selected outputs emit fixture arguments without persisting them", async () => {
  const s = workspace();
  try {
    const work = realpathSync(s.work);
    const defaultOut = join(work, ".workbench/fixtures/historical");
    const help = await report(s.launch(["--help"]));
    expect(help.code, help.stderr).toBe(0);
    expect(help.stderr).toBe("");
    const helpText = help.stdout.trim().replace(/\s+/g, " ");
    expect(helpText).toContain("Usage: prepare-historical-fixtures [options]");
    expect(helpText).toContain("Prepare SHA-256-pinned archives and bundles for historical upgrade tests");
    expect(helpText).toContain(`--out <dir> output directory (default: ${JSON.stringify(defaultOut)})`);
    expect(helpText).toContain("--print-args print shell-quoted fixture arguments");
    expect(helpText).toContain("--json print the manifest, argument array and counts");
    expect(helpText).toContain("-h, --help");
    expect(helpText).toMatch(/reserves fixture-env-args\.txt.*removes any file or symlink/);
    expect(readdirSync(work)).toEqual([]);

    const conflict = await report(s.launch(["--out", s.out, "--print-args", "--json"]));
    expect(conflict.code).not.toBe(0);
    expect(conflict.stdout).toBe("");
    expect(conflict.stderr).toMatch(/--print-args.*cannot be used with.*--json/);
    expect(readdirSync(work)).toEqual([]);
    expect(s.attempts()).toEqual([]);

    const initial = await report(s.launch(["--json"]));
    expect(initial.code, initial.stderr).toBe(0);
    expect(JSON.parse(initial.stdout)).toMatchObject({
      manifest: manifestFor(defaultOut),
      built: 3,
      reused: 0,
    });
    expect(readdirSync(defaultOut).sort()).toEqual(fixtureFiles);
    writeFileSync(join(defaultOut, argumentsFile), "old stored arguments\n");
    const warm = await report(s.launch([]));
    expect(warm.code, warm.stderr).toBe(0);
    expect(warm.stdout).toBe("Historical fixtures: 3 reused, 0 built\n");
    expect(readdirSync(defaultOut).sort()).toEqual(fixtureFiles);
    const next = await report(s.launch(["--print-args"]));
    expect(next.code, next.stderr).toBe(0);
    expect(next.stdout).toContain(defaultOut);
    expect(readdirSync(defaultOut).sort()).toEqual(fixtureFiles);

    const first = await report(s.launch(["--out", relative(work, s.out), "--print-args"]));
    expect(first.code, first.stderr).toBe(0);
    expect(readdirSync(s.out).sort()).toEqual(fixtureFiles);
    const second = await report(s.launch(["--out", s.out, "--json"]));
    expect(second.code, second.stderr).toBe(0);
    expect(readdirSync(s.out).sort()).toEqual(fixtureFiles);
    const manifest = manifestFor(s.out);
    const args = manifest.flatMap(({ name, path }) => ["--fixture-env", name + "=" + path]);
    expect(JSON.parse(second.stdout)).toEqual({ manifest, args, reused: 3, built: 0 });

    // Parse using the shell rather than duplicating the formatter's quoting logic.
    // Each generated line must be exactly one flag and one complete value.
    const shellArgs = first.stdout
      .trimEnd()
      .split("\n")
      .flatMap((line) => {
        const parsed = Bun.spawnSync(
          ["/bin/sh", "-c", 'eval "set -- $1"; printf "%s\\000" "$@"', "sh", line],
          {
            cwd: s.work,
            env: s.env,
          },
        );
        expect(parsed.exitCode, parsed.stderr.toString()).toBe(0);
        return parsed.stdout.toString().split("\0").slice(0, -1);
      });
    expect(shellArgs).toEqual(args);
    expect(new Set(manifest.map(({ name }) => name)).size).toBe(manifest.length);
    for (const artifact of artifacts) expectVerified(s.out, artifact);
    expectClean(s);
  } finally {
    s.cleanup();
  }
});

test("W02 a completed preparation cache remains reusable after a failing consumer and repairs corrupted restores", async () => {
  const producer = workspace();
  const consumer = workspace();
  try {
    const prepared = await report(producer.launch(["--json"]));
    expect(prepared.code, prepared.stderr).toBe(0);
    const source = join(realpathSync(producer.work), ".workbench/fixtures/historical");
    const restored = join(realpathSync(consumer.work), ".workbench/fixtures/historical");
    expect(JSON.parse(prepared.stdout)).toMatchObject({
      built: artifacts.length,
      reused: 0,
      manifest: manifestFor(source),
    });
    // Model a cache saved by the success of preparation alone, then restored
    // independently in a shard. A later test failure must not invalidate its artifacts.
    const cache = join(producer.root, "saved-cache");
    cpSync(source, cache, { recursive: true });
    cpSync(cache, restored, { recursive: true });
    const failedTest = consumer.run(["bun", "-e", "process.exit(1)"]);
    expect(failedTest.code).toBe(1);
    const warm = await report(consumer.launch(["--json"]));
    expect(warm.code, warm.stderr).toBe(0);
    expect(JSON.parse(warm.stdout)).toMatchObject({
      built: 0,
      reused: artifacts.length,
      manifest: manifestFor(restored),
    });
    expect(consumer.attempts()).toEqual([]);
    for (const artifact of artifacts) {
      expectVerified(cache, artifact);
      expectVerified(restored, artifact);
    }
    writeFileSync(join(restored, repair.file), "corrupt cache entry");
    const recovered = await report(consumer.launch(["--json"]));
    expect(recovered.code, recovered.stderr).toBe(0);
    expect(JSON.parse(recovered.stdout)).toMatchObject({
      built: 1,
      reused: artifacts.length - 1,
      manifest: manifestFor(restored),
    });
    expect(consumer.attempts().map(({ name }) => name)).toEqual([repair.name]);
    for (const artifact of artifacts) expectVerified(restored, artifact);
  } finally {
    producer.cleanup();
    consumer.cleanup();
  }
}, 15_000);
