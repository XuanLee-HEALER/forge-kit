import { expect } from "bun:test";
import { existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Sandbox } from "../helpers/sandbox";

export function gitTrace(s: Sandbox) {
  const trace = join(s.root, "git-fetch.jsonl");
  const fault = join(s.root, "fetch-fault");
  const realGit = Bun.which("git", { PATH: s.env.PATH });
  if (!realGit) throw new Error("Git is required");
  const logger = join(s.bin, "fetch-logger.ts");
  writeFileSync(
    logger,
    `#!/usr/bin/env bun
import { appendFileSync, existsSync, readFileSync } from "node:fs";
const args = process.argv.slice(2);
if (args.includes("fetch")) {
  appendFileSync(${JSON.stringify(trace)}, JSON.stringify(args.slice(args.indexOf("fetch"))) + "\\n");
  if (existsSync(${JSON.stringify(fault)}) && args.at(-1) === readFileSync(${JSON.stringify(fault)}, "utf8")) {
    console.error("fixture baseline fetch refused");
    process.exit(79);
  }
}
const result = Bun.spawnSync([${JSON.stringify(realGit)}, ...args], {stdin:"inherit",stdout:"inherit",stderr:"inherit"});
process.exit(result.exitCode);
`,
    { mode: 0o755 },
  );
  const shellQuote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
  writeFileSync(
    join(s.bin, "git"),
    `#!/bin/sh
for arg; do
  if [ "$arg" = fetch ]; then exec bun ${shellQuote(logger)} "$@"; fi
done
exec ${shellQuote(realGit)} "$@"
`,
    { mode: 0o755 },
  );
  return {
    fault,
    fetches: (): string[][] =>
      existsSync(trace)
        ? readFileSync(trace, "utf8")
            .trim()
            .split("\n")
            .map((line) => JSON.parse(line))
        : [],
  };
}

export function expectFetches(fetches: string[][], source: string, ...shas: string[]) {
  expect(fetches).toEqual(
    shas.map((sha) => [
      "fetch",
      "--quiet",
      "--no-tags",
      "--no-recurse-submodules",
      "--depth=1",
      "--no-write-fetch-head",
      "--",
      realpathSync(source),
      sha,
    ]),
  );
}

export function gitProbe(s: Sandbox, file = "old.txt", absent: string[] = [], follow = "") {
  const trace = join(s.root, "git-probe.jsonl");
  const argv = [
    "bun",
    "-e",
    `
import { appendFileSync, existsSync, readFileSync } from "node:fs";
const base = process.env.FORGE_VERIFY_BASE_SHA;
const manifest = process.env.FORGE_VERIFY_CHANGED_FILES_FILE;
const git = (...args) => {
  const result = Bun.spawnSync(["git", ...args]);
  return { code: result.exitCode, out: result.stdout.toString() };
};
const head = git("rev-parse", "HEAD");
const row = {
  base, head, checkout: process.cwd(), manifest: manifest && readFileSync(manifest, "utf8"),
  resolved: base && git("rev-parse", "--verify", base + "^{commit}"),
  blob: base && git("cat-file", "blob", base + ":" + ${JSON.stringify(file)}),
  diff: base && git("diff", "--name-only", base, head.out.trim()),
  symbolic: git("symbolic-ref", "-q", "HEAD"), status: git("status", "--porcelain"),
  refs: git("for-each-ref"), remotes: git("remote"), fetchHead: existsSync(".git/FETCH_HEAD"),
  shallow: git("rev-parse", "--is-shallow-repository"),
  absent: ${JSON.stringify(absent)}.map(sha => git("cat-file", "-e", sha + "^{commit}").code)
};
appendFileSync(${JSON.stringify(trace)}, JSON.stringify(row) + "\\n");
${follow}
`,
  ];
  type Result = { code: number; out: string };
  type Row = {
    base?: string;
    head: Result;
    checkout: string;
    manifest?: string;
    resolved?: Result;
    blob?: Result;
    diff?: Result;
    symbolic: Result;
    status: Result;
    refs: Result;
    remotes: Result;
    fetchHead: boolean;
    shallow: Result;
    absent: number[];
  };
  return {
    argv,
    rows: (): Row[] =>
      existsSync(trace)
        ? readFileSync(trace, "utf8")
            .trim()
            .split("\n")
            .map((line) => JSON.parse(line))
        : [],
  };
}

export function assertIsolated(
  row: ReturnType<ReturnType<typeof gitProbe>["rows"]>[number],
  binding: { base?: string; head: string },
  manifest?: string,
  blob?: string,
) {
  expect(row.head).toEqual({ code: 0, out: binding.head + "\n" });
  expect(row.base).toBe(binding.base);
  expect(row.manifest).toBe(manifest);
  if (binding.base) {
    expect(row.resolved).toEqual({ code: 0, out: binding.base + "\n" });
    expect(row.blob).toEqual({ code: 0, out: blob! });
    expect(row.diff).toEqual({ code: 0, out: manifest! });
  }
  expect(row.symbolic.code).not.toBe(0);
  for (const result of [row.status, row.refs, row.remotes]) expect(result).toEqual({ code: 0, out: "" });
  expect(row.fetchHead).toBe(false);
  expect(row.shallow).toEqual({ code: 0, out: "true\n" });
  expect(row.absent.every((code) => code !== 0)).toBe(true);
  expect(existsSync(row.checkout)).toBe(false);
}
