import { expect, test } from "bun:test";
import { chmodSync, existsSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { isolateHome } from "../helpers/hermetic";
import { changesFixture, type Diff, fingerprints, gitGraph, gitProbes } from "./changes-fixture";
import { writeFixtureFile } from "./http-fixture";

isolateHome();

test("T12 Changes HTTP isolates Git environment and recovers from a bounded Git read timeout", async () => {
  const f = changesFixture();
  const priorDiffOptions = process.env.GIT_DIFF_OPTS;
  try {
    const g = gitGraph(f);
    f.mount("bounded-read", [g.other]);
    const probe = gitProbes(f, g.app);
    const git = join(f.http.root, "bin/git");
    const gate = git + ".slow";
    const started = git + ".started";
    const leaked = git + ".environment-seen";
    // Wrap the observation tool, delaying only the local config proof subprocess.
    renameSync(git, git + ".delegate");
    writeFixtureFile(
      git,
      [
        "#!/bin/sh",
        'if [ -n "${GIT_DIFF_OPTS:-}" ]; then /usr/bin/touch "$0.environment-seen"; fi',
        'case " $* " in',
        '  *" --no-includes --null --list "*)',
        '    if [ -f "$0.slow" ]; then /usr/bin/touch "$0.started"; exec /bin/sleep 10; fi ;;',
        "esac",
        'exec "$0.delegate" "$@"',
        "",
      ].join("\n"),
    );
    chmodSync(git, 0o755);
    writeFixtureFile(gate, "");
    process.env.GIT_DIFF_OPTS = "--unified=0";

    const server = f.start();
    const request = f.request("bounded-read", "diff", { path: "shared.txt" });
    const state = () => fingerprints(f.a.path, f.b.path, f.http.registryPath);
    const before = state();
    const result = await f.http.exchange(server, request);
    expect(existsSync(started)).toBe(true);
    expect(result.status).toBe(200);
    const timedOut = JSON.parse(result.body);
    expect(timedOut).toMatchObject({
      available: false,
      warnings: ["Git configuration could not be verified."],
    });
    expect(result.body).not.toContain(f.http.root);
    expect(existsSync(leaked)).toBe(false);
    expect(existsSync(probe)).toBe(false);
    expect(state()).toEqual(before);

    rmSync(gate);
    const recovered = await f.http.json<Diff>(server, request);
    expect(recovered).toMatchObject({
      available: true,
      path: "shared.txt",
      base_sha: g.other.base_sha,
      head_sha: g.other.head_sha,
      added: 1,
      deleted: 1,
      truncated: false,
      hunks: [
        {
          old_start: 1,
          old_count: 1,
          new_start: 1,
          new_count: 1,
          lines: [
            { type: "delete", old_line: 1, new_line: null, text: "second repo before" },
            { type: "add", old_line: null, new_line: 1, text: "second repo after" },
          ],
        },
      ],
    });
    expect(existsSync(leaked)).toBe(false);
    expect(existsSync(probe)).toBe(false);
    expect(state()).toEqual(before);
  } finally {
    if (priorDiffOptions === undefined) delete process.env.GIT_DIFF_OPTS;
    else process.env.GIT_DIFF_OPTS = priorDiffOptions;
    await f.close();
  }
}, 25_000);
