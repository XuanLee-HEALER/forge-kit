import { expect, test } from "bun:test";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parse, stringify } from "yaml";
import { snapshot } from "../helpers/ledger-snapshot";
import { withReviewDelivery } from "../helpers/review-delivery";
import { refusal, success } from "../helpers/lifecycle-fixture";

const timeout = 60_000;
const configPath = ".workbench/workbench.yaml";
type Fixture = Parameters<Parameters<typeof withReviewDelivery>[0]>[0];

const plan = (f: Fixture, ...args: string[]) =>
  f.s.run([f.s.forge, "ledger", "review-plan", f.task, ...args]);
const json = (f: Fixture, ...args: string[]) => success(plan(f, "--json", ...args));

function mountSibling(f: Fixture) {
  const dir = join(f.s.work, "sibling");
  f.s.git(f.s.work, "clone", "app", dir);
  const git = (...args: string[]) => f.s.git(dir, ...args).trim();
  git("switch", "-c", "secondary");
  const config = parse(f.s.read(configPath));
  config.repos.push("sibling");
  f.s.privateFile(configPath, stringify(config));
  f.ledger(
    "attach",
    f.task,
    "--repo",
    "sibling",
    "--branch",
    "secondary",
    "--worktree",
    dir,
    "--base",
    f.base,
    "--head",
    git("rev-parse", "HEAD"),
  );
  return git;
}

function unchanged(f: Fixture, run: () => void, sibling?: (...args: string[]) => string) {
  const state = () => ({
    db: snapshot(f.s.work),
    config: f.s.read(configPath),
    head: f.head(),
    status: f.git("status", "--porcelain=v1", "--untracked-files"),
    sibling: sibling && [
      sibling("rev-parse", "HEAD"),
      sibling("status", "--porcelain=v1", "--untracked-files"),
    ],
  });
  const before = state();
  run();
  expect(state()).toEqual(before);
}

test(
  "R01 reports fixed local ranges reproducibly in text and JSON without model, remote or ledger work",
  () => {
    withReviewDelivery((f) => {
      const h1 = f.change("first plan candidate");
      const h2 = f.change("second plan candidate", "src/next.txt");
      f.s.privateFile("app/worktree-only.txt", "ignored by the committed range\n");
      for (const program of ["codex", "git-remote-offline"]) {
        writeFileSync(join(f.s.bin, program), '#!/bin/sh\n: > "$PROBE_LOG"\nexit 98\n', { mode: 0o755 });
      }
      f.s.env.GIT_ALLOW_PROTOCOL = "file:offline";
      f.git("remote", "set-url", "origin", "offline::sentinel");
      unchanged(f, () => {
        const result = json(f);
        expect(result).toMatchObject({
          repo: "app",
          branch: "main",
          base: f.base,
          head: h2,
          total_files: 2,
          excluded_files: 0,
          handwritten_files: 2,
          handwritten_added: 2,
          handwritten_deleted: 1,
          handwritten_lines: 3,
          tier: "standard",
          thresholds: { handwritten_files: 30, handwritten_lines: 1500 },
          triggered: [],
          groups: [
            expect.objectContaining({ group: ".", handwritten_files: 1 }),
            expect.objectContaining({ group: "src", handwritten_files: 1 }),
          ],
        });
        expect(json(f)).toEqual(result);
        const text = plan(f);
        expect(text.code, text.err).toBe(0);
        for (const token of [f.base, h2, "app", "main", "standard", "src", "30", "1500"])
          expect(text.out).toContain(token);
        expect(text.out).toMatch(/files:\s*2 total, 0 excluded, 2 handwritten/i);
        expect(text.out).toMatch(/\+2\s+-1\s+\(3 total\)/);
        expect(json(f, "--head", h1.slice(0, 10))).toMatchObject({ base: f.base, head: h1, total_files: 1 });
        expect(json(f, "--base", h1.slice(0, 10))).toMatchObject({ base: h1, head: h2, total_files: 1 });
        expect(existsSync(f.s.probeLog)).toBe(false);
      });
      const sibling = mountSibling(f);
      unchanged(
        f,
        () => {
          expect(
            json(
              f,
              "--repo",
              "sibling",
              "--branch",
              "secondary",
              "--base",
              h1.slice(0, 10),
              "--head",
              h2.slice(0, 10),
            ),
          ).toMatchObject({ repo: "sibling", branch: "secondary", base: h1, head: h2, total_files: 1 });
        },
        sibling,
      );
    });
  },
  timeout,
);

function reviewRoles(f: Fixture) {
  const config = parse(f.s.read(configPath));
  config.extensions.review = {
    required_roles: { full: ["business", "quality"], targeted: ["quality"] },
    role_triggers: [{ role: "comments", globs: ["generated/**"], repos: ["app"] }],
  };
  f.s.privateFile(configPath, stringify(config));
}

function commit(f: Fixture, path: string, message: string) {
  f.git("add", "--", path);
  f.git("commit", "-m", message);
  return f.head();
}

test(
  "R02 classifies lockfiles, explicit generated markers and binary/rename counts against Git",
  () => {
    withReviewDelivery((f) => {
      reviewRoles(f);
      const h1 = f.change("unique rename payload", "lib/before.txt");
      f.git("mv", "lib/before.txt", "lib/after.txt");
      for (const [path, contents] of [
        ["bun.lock", "locked dependencies\n"],
        ["generated/a.ts", "generated by path\n"],
        ["api/client.gen.ts", "generated by suffix\n"],
        ["api/marked.ts", "// @generated\ncontent\n"],
        ["api/looks-generated.ts", "// Generated content may be used by this handwritten routine\nbody\n"],
        ["root.txt", "root\n"],
      ])
        f.s.privateFile(`app/${path}`, contents);
      writeFileSync(join(f.s.work, "app/lib/binary.bin"), Uint8Array.of(1, 0, 2, 0, 42));
      const h2 = commit(f, ".", "Plan mixed Git changes");
      const expectedCount = f.git("diff", "-M", "--name-status", h1, h2).split("\n");
      const numstat = f
        .git("diff", "-M", "--numstat", h1, h2)
        .split("\n")
        .map((line) => line.split("\t"));
      const handwritten = numstat.filter(
        ([, , path]) => !["bun.lock", "generated/a.ts", "api/client.gen.ts", "api/marked.ts"].includes(path),
      );
      const added = handwritten.reduce((sum, [lines]) => sum + (Number(lines) || 0), 0);
      const deleted = handwritten.reduce((sum, [, lines]) => sum + (Number(lines) || 0), 0);
      const result = json(f, "--base", h1);
      expect(expectedCount.filter((line) => line.startsWith("R100")).length).toBe(1);
      expect(result).toMatchObject({
        total_files: expectedCount.length,
        binary_files: 1,
        handwritten_files: handwritten.length,
        handwritten_added: added,
        handwritten_deleted: deleted,
        handwritten_lines: added + deleted,
        excluded_files: 4,
        required_roles: ["comments", "quality"],
        tier: "standard",
      });
      expect(result.excluded_samples).toEqual([
        { path: "api/client.gen.ts", reason: "generated_path" },
        { path: "api/marked.ts", reason: "generated_header" },
        { path: "bun.lock", reason: "dependency_lock" },
        { path: "generated/a.ts", reason: "generated_path" },
      ]);
      expect(result.groups.map(({ group }: { group: string }) => group)).toEqual([
        ".",
        "api",
        "generated",
        "lib",
      ]);
      expect(result.groups).toContainEqual(
        expect.objectContaining({ group: "lib", total_files: 2, binary_files: 1 }),
      );
      expect(result.paths).toEqual(
        expect.arrayContaining(["lib/before.txt", "lib/after.txt", "api/looks-generated.ts"]),
      );
      expect(plan(f, "--base", h1).out).toMatch(/binary|uncountable/i);
    });
  },
  timeout,
);

test(
  "R02 generated changes remain visible and trigger roles even when the whole scale is excluded",
  () => {
    withReviewDelivery((f) => {
      reviewRoles(f);
      for (let index = 0; index < 31; index++) {
        f.s.privateFile(`app/generated/out-${index}.ts`, "generated\n".repeat(60));
      }
      const h1 = commit(f, "generated", "Generate many files");
      const excluded = json(f);
      expect(excluded).toMatchObject({
        total_files: 31,
        excluded_files: 31,
        handwritten_files: 0,
        handwritten_lines: 0,
        tier: "standard",
        triggered: [],
        required_roles: ["comments", "quality"],
      });
      expect(excluded.excluded_samples.length).toBeGreaterThan(0);
      expect(excluded.excluded_samples.length).toBeLessThan(31);
      expect(excluded.excluded_omitted + excluded.excluded_samples.length).toBe(31);
      const h2 = f.change("handwritten");
      expect(json(f)).toMatchObject({ total_files: 32, handwritten_files: 1, tier: "standard" });
      const full = "full-plan";
      f.git("branch", "full-review", h2);
      f.ledger(
        "open",
        "--id",
        full,
        "--title",
        "Full review",
        "--repo",
        "app",
        "--branch",
        "full-review",
        "--base",
        f.base,
        "--head",
        h2,
        "--depth",
        "full",
        "--endpoint",
        "local",
      );
      const result = success(f.s.run([f.s.forge, "ledger", "review-plan", full, "--head", h1, "--json"]));
      expect(result.required_roles).toEqual(["business", "comments", "quality"]);
    });
  },
  timeout,
);

test(
  "R03 starts partitioning at 30 files or exactly 1500 changed lines including deletions",
  () => {
    withReviewDelivery((f) => {
      for (let index = 0; index < 29; index++) {
        f.s.privateFile(`app/files/${index}.txt`, "a single added line\n");
      }
      commit(f, "files", "Change 29 handwritten files");
      expect(json(f)).toMatchObject({
        tier: "standard",
        handwritten_files: 29,
        handwritten_lines: 29,
        triggered: [],
      });
      f.change("a single added line", "files/29.txt");
      expect(json(f)).toMatchObject({
        tier: "partitioned",
        handwritten_files: 30,
        handwritten_lines: 30,
        triggered: ["handwritten_files"],
      });
    });
    withReviewDelivery((f) => {
      f.s.privateFile("app/large.txt", "old text\n".repeat(775));
      const base = commit(f, "large.txt", "Set up line deletions");
      f.s.privateFile("app/large.txt", "replacement text\n".repeat(724));
      commit(f, "large.txt", "Change 1499 lines");
      expect(json(f, "--base", base)).toMatchObject({
        tier: "standard",
        handwritten_files: 1,
        handwritten_added: 724,
        handwritten_deleted: 775,
        handwritten_lines: 1499,
        triggered: [],
      });
      f.s.privateFile("app/large.txt", "replacement text\n".repeat(725));
      commit(f, "large.txt", "Change 1500 lines");
      expect(json(f, "--base", base)).toMatchObject({
        tier: "partitioned",
        handwritten_files: 1,
        handwritten_added: 725,
        handwritten_deleted: 775,
        handwritten_lines: 1500,
        triggered: ["handwritten_lines"],
      });
    });
  },
  timeout,
);

test(
  "R04 rejects malformed selections and Git intervals without mutation and repairs a corrected query",
  () => {
    withReviewDelivery((f) => {
      const h1 = f.change("first plan candidate");
      const h2 = f.change("second plan candidate");
      f.git("commit", "--allow-empty", "-m", "Empty candidate");
      const sameTree = f.head();
      f.git("switch", "-c", "side", h1);
      const side = f.change("diverged candidate");
      f.git("switch", "main");
      const restricted = "later-baseline";
      f.git("branch", "restricted", sameTree);
      f.ledger(
        "open",
        "--id",
        restricted,
        "--title",
        "Restricted scope",
        "--repo",
        "app",
        "--branch",
        "restricted",
        "--base",
        h1,
        "--head",
        sameTree,
        "--depth",
        "targeted",
        "--endpoint",
        "local",
      );
      unchanged(f, () => {
        for (const [args, diagnostic] of [
          [["--repo", "wrong"], /attach|repo/i],
          [["--branch", "wrong"], /attach|branch/i],
          [["--base", "not-a-commit"], /commit|object|sha/i],
          [["--head", "3".repeat(40)], /commit|object|sha/i],
          [["--base", h2, "--head", h1], /ancest|range/i],
          [["--base", h1, "--head", side], /ancestr|range|outside/i],
          [["--base", h2, "--head", sameTree], /empty|no.*changes/i],
          [["--base", h2, "--head", h2], /empty|same/i],
          [["--head"], /arg|required|missing/i],
          [["--surprise"], /unknown|surprise/i],
        ] as [string[], RegExp][])
          refusal(plan(f, ...args), diagnostic);
        refusal(f.s.run([f.s.forge, "ledger", "review-plan", "missing-task"]), /unknown.task|missing-task/i);
        refusal(
          f.s.run([f.s.forge, "ledger", "review-plan", restricted, "--base", f.base]),
          /outside|baseline/i,
        );
        expect(json(f, "--base", h1, "--head", h2)).toMatchObject({ base: h1, head: h2, total_files: 1 });
      });
      const sibling = mountSibling(f);
      unchanged(
        f,
        () => {
          refusal(plan(f), /ambiguous/i);
          expect(json(f, "--repo", "app", "--branch", "main")).toMatchObject({
            repo: "app",
            branch: "main",
            head: sameTree,
          });
          const help = plan(f, "--help");
          expect(help.code, help.err).toBe(0);
          for (const flag of ["--repo", "--branch", "--base", "--head", "--json"])
            expect(help.out).toContain(flag);
          expect(help.out).toMatch(/generated|lock files/i);
        },
        sibling,
      );
    });
  },
  timeout,
);
