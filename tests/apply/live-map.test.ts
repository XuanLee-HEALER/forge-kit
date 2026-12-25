import { expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import {
  withWorkspace,
  repo,
  commit,
  card,
  apply,
  register,
  snapshots,
  contains,
  omits,
} from "./live-map-fixture";

test(
  "INV-01/02 apply reads only selected registered repositories and discovers toolchain facts",
  () =>
    withWorkspace((s) => {
      const api = repo(s, "api");
      const root = repo(s, "root");
      const ops = repo(s, "ops");
      repo(s, "unregistered");
      const apiHead = commit(s, "api", "fixture API seed", {
        "package.json": JSON.stringify({
          packageManager: "pnpm@9.1.1",
          scripts: Object.fromEntries(
            ["check", "lint", "typecheck", "test", "build", "generate"].map((name) => [
              name,
              "./fake-project-command",
            ]),
          ),
        }),
        "pnpm-lock.yaml": "lockfileVersion: '9.0'\n",
        "fake-project-command": '#!/bin/sh\nprintf "%s\\n" ran >> "$PROBE_LOG"\n',
        "src/api-only.ts": "export const feature = true;\n",
        ".github/workflows/fixture-ci.yml": "name: fixture-ci\n",
        Dockerfile: "FROM scratch\n",
      });
      chmodSync(join(api, "fake-project-command"), 0o755);
      commit(s, "root", "fixture Go seed", {
        "go.mod": "module fixture.invalid/root\n\ngo 1.22\n",
        "pyproject.toml": '[project]\nname = "fixture_python"\nversion = "1.0.0"\n',
        "src/root-only.go": "package root\n",
        Makefile: "lint:\n\tfalse\n",
      });
      commit(s, "ops", "fixture other toolchains", {
        "Cargo.toml": '[package]\nname = "fixture_rust"\nversion = "0.1.0"\n',
        "pom.xml": "<project/>\n",
        justfile: "build:\n  false\n",
        "extra-source/ops-only.java": "final class Fixture {}\n",
      });
      s.privateFile("unregistered/package.json", '{"name":"unregistered-only"}\n');
      s.git(api, "worktree", "add", "-b", "linked", join(s.work, "linked"), apiHead);
      [api, root, ops].forEach((path) => {
        register(s, path);
      });

      const scan = apply(s, s.work);
      contains(scan, [
        /pnpm/i,
        /go\.mod/i,
        /python|pyproject/i,
        /rust|cargo/i,
        /java|pom\.xml/i,
        /makefile/i,
        /justfile/i,
        /fixture-ci/i,
        /dockerfile/i,
        /check/,
        /lint/,
        /typecheck/,
        /test/,
        /build/,
        /generate/,
        "api-only.ts",
        "root-only.go",
        "ops-only.java",
        "forbidden_paths",
      ]);
      omits(scan, ["unregistered-only", '"repo":"linked"']);
      const manifest = join(ops, "Cargo.toml");
      const subtree = join(ops, "extra-source");
      chmodSync(manifest, 0);
      chmodSync(subtree, 0);
      try {
        // A scan that attempts the reads must report these deliberately inaccessible locations.
        const controlWarnings = apply(s, "--repo", "ops").repos[0].warnings;
        contains(controlWarnings, ["Cargo.toml", "extra-source"]);
        const subset = apply(s, "--repo", "api", "--repo", "root");
        expect(subset.repos.map((item: { repo: string }) => item.repo)).toEqual(["api", "root"]);
        contains(subset, ["api-only.ts", "root-only.go"]);
        omits(subset, ["ops-only.java", "Cargo.toml", "pom.xml", "extra-source", "unregistered-only"]);
      } finally {
        chmodSync(manifest, 0o600);
        chmodSync(subtree, 0o755);
      }
      expect(s.run([s.forge, "apply", "--repo", "unknown-fixture", "--json"]).code).not.toBe(0);
      expect(existsSync(s.probeLog)).toBe(false);
    }),
  30_000,
);

test(
  "INV-01/02/03 single project focus is local and read-only, with correct Git history and safe paths",
  () =>
    withWorkspace((s) => {
      repo(s, ".");
      commit(s, ".", "expired fixture commit", { "src/service/expired-only.ts": "1;\n" }, 130);
      commit(s, ".", "ninety day fixture commit", { "src/service/ninety-day.ts": "1;\n" }, 35);
      commit(
        s,
        ".",
        "cross-focal baseline",
        { "src/service/current.ts": "1;\n", "src/friend.ts": "1;\n" },
        3,
      );
      const excluded = Object.fromEntries(
        ["node_modules", "vendor", "dist", "build", "target", ".venv", ".workbench"].map((dir) => [
          dir + "/FILTERED_FILE",
          dir + "\n",
        ]),
      );
      commit(
        s,
        ".",
        "cross-focal fixture latest",
        {
          "src/service/current.ts": "1;\n2;\n",
          "src/friend.ts": "1;\n2;\n",
          ...excluded,
        },
        2,
      );
      const head = commit(s, ".", "independent focus neighbor", { "src/outside-focus.ts": "3;\n" }, 1);
      s.privateFile(".git/FILTERED_FILE", "hidden repository metadata");
      mkdirSync(join(s.work, "src/empty"));
      const outside = join(s.root, "outside");
      mkdirSync(outside);
      const outsideMarker = "OUTSIDE_FILE_SHOULD_NOT_BE_READ.txt";
      s.ok(["/bin/sh", "-c", 'echo outside > "$1"', "fixture", join(outside, outsideMarker)]);
      symlinkSync(outside, join(s.work, "src/escaping"));
      const protectedSubtree = join(s.work, "src/private-subtree");
      mkdirSync(protectedSubtree, { mode: 0 });
      try {
        const before = snapshots(s.work);

        const full = apply(s);
        contains(full, ['"repo":"."', "src/service/current.ts", "src/outside-focus.ts"]);
        contains(full.repos[0].warnings, ["src/private-subtree"]);
        omits(full, ["FILTERED_FILE", outsideMarker]);
        const focus = apply(s, "--focus", "src/service", "--days", "7");
        expect(focus.repos[0].hotspots).toEqual([{ path: "src/service/current.ts", count: 2 }]);
        expect(focus.repos[0].cochanges).toEqual([
          { paths: ["src/friend.ts", "src/service/current.ts"], count: 2 },
        ]);
        expect(focus.repos[0].cochange_neighbors).toEqual([{ path: "src", count: 2 }]);
        contains(focus.repos[0].tree, ["src/service/current.ts"]);
        omits(focus.repos[0].tree, ["src/friend.ts", "src/outside-focus.ts", "src/private-subtree"]);
        omits(focus, ["src/outside-focus.ts", "src/private-subtree", outsideMarker, "FILTERED_FILE"]);
        // The older window facts and the stable order use committed Git history, independent of the skeleton.
        expect(s.git(s.work, "log", "--format=%s", "--since=7 days ago", "--", "src/service")).toContain(
          "cross-focal baseline",
        );
        const ninety = apply(s, "--focus", "src/service", "--days", "90");
        expect(ninety.repos[0].hotspots).toEqual([
          { path: "src/service/current.ts", count: 2 },
          { path: "src/service/ninety-day.ts", count: 1 },
        ]);
        const automatic = apply(s, "--focus", "src/service");
        expect(automatic).toEqual(ninety);
        expect(apply(s, "--focus", "src/service", "--days", "7")).toEqual(focus);
        contains(apply(s, "--focus", "src/service", "--focus", "src/outside-focus.ts"), [
          "src/service/current.ts",
          "src/outside-focus.ts",
        ]);
        expect(apply(s, "--focus", "src/empty")).toBeDefined();

        for (const invalid of ["0", "-1", "1.5", "nope"]) {
          const result = s.run([s.forge, "apply", "--days", invalid, "--json"]);
          expect(result.code).not.toBe(0);
          expect(result.out + result.err).toMatch(/days|positive|整数/i);
        }
        for (const path of [outside, "../outside", "src/escaping"]) {
          for (const args of [
            ["--focus", "src/service", "--focus", path],
            ["check", "--path", "src/service", "--path", path],
          ]) {
            const result = s.run([s.forge, "apply", ...args, "--json"]);
            expect(result.code).not.toBe(0);
            expect(result.out + result.err).toMatch(/path|relative|escape|outside|路径|越界/i);
            expect(result.out + result.err).not.toContain(outsideMarker);
          }
        }
        expect(apply(s, "--focus", "src/service", "--days", "7")).toEqual(focus);
        contains(apply(s, "check", "--path", "src/service"), ["UNMAPPED"]);
        expect(apply(s, "status")).toBeDefined();
        expect(s.git(s.work, "rev-parse", "HEAD").trim()).toBe(head);
        expect(snapshots(s.work)).toEqual(before);
      } finally {
        chmodSync(protectedSubtree, 0o755);
      }
      expect(existsSync(s.probeLog)).toBe(false);
    }),
  30_000,
);

test(
  "INV-01/03/04 root child and Git submodule have their actual repository identities",
  () =>
    withWorkspace((s) => {
      const checkout = repo(s, ".");
      const top = commit(s, ".", "parent organizational marker", {
        "notes/parent-only.md": "Organization notes.",
      });
      const namedRoot = repo(s, "root");
      const root = commit(s, "root", "project root marker", { "src/child-root-only.go": "package main\n" });

      const origin = join(s.root, "module-origin");
      mkdirSync(origin);
      s.git(origin, "init", "-b", "main");
      s.ok(["/bin/sh", "-c", 'echo module > "$1"', "fixture", join(origin, "submodule-only.md")]);
      s.git(origin, "add", "--", "submodule-only.md");
      s.git(
        origin,
        "-c",
        "user.name=Forge Test",
        "-c",
        "user.email=forge-test@example.invalid",
        "commit",
        "-m",
        "independent module content",
        "--",
        "submodule-only.md",
      );
      s.git(checkout, "-c", "protocol.file.allow=always", "submodule", "add", "--", origin, "module");
      s.git(checkout, "commit", "-m", "pin Git submodule", "--", ".gitmodules", "module");
      const module = s.git(join(checkout, "module"), "rev-parse", "HEAD").trim();
      mkdirSync(join(checkout, "org"));
      repo(s, "org/deeper");
      commit(s, "org/deeper", "second-level marker", { "deeper-only.txt": "deeper" });
      s.git(namedRoot, "worktree", "add", "-b", "linked-child", join(checkout, "linked"), root);

      const found = apply(s, s.work);
      contains(found, ['"repo":"root"', '"repo":"module"', "child-root-only.go", "submodule-only.md"]);
      omits(found, ['"repo":"."', "parent-only.md", "deeper-only.txt", '"repo":"linked"']);
      card(s, "root", "same-domain", root, ["src/child-root-only.go"]);
      card(s, "module", "same-domain", module, ["submodule-only.md"]);
      contains(apply(s, "check", "--repo", "root", "--domain", "same-domain"), [
        '"repo":"root"',
        "UNCHANGED",
      ]);
      contains(apply(s, "check", "--repo", "module", "--domain", "same-domain"), [
        '"repo":"module"',
        "UNCHANGED",
      ]);
      expect(
        s.run([s.forge, "apply", "check", "--repo", ".", "--domain", "same-domain", "--json"]).code,
      ).not.toBe(0);
      const total = apply(s, "status");
      contains(total, ['"repo":"root"', '"repo":"module"', "UNCHANGED"]);
      omits(total, [top, '"repo":"."', '"repo":"linked"']);
      register(s, namedRoot);
      const selected = apply(s, "--repo", "root");
      contains(selected, ['"repo":"root"', "child-root-only.go"]);
      omits(selected, ['"repo":"."', "submodule-only.md"]);
    }),
  30_000,
);

test(
  "INV-02/04 shallow history and repositories with no first commit retain useful results",
  () =>
    withWorkspace((s) => {
      const empty = repo(s, "empty");
      s.privateFile("empty/pyproject.toml", "[project]\nname = 'unborn-fixture'\n");
      expect(s.git(empty, "symbolic-ref", "HEAD").trim()).toBe("refs/heads/main");
      expect(s.run(["git", "-C", empty, "rev-parse", "--verify", "HEAD"]).code).not.toBe(0);
      contains(apply(s, "--repo", "empty"), [
        '"repo":"empty"',
        /python|pyproject/i,
        /history|commit|历史|提交/i,
      ]);

      const full = repo(s, "source");
      const initial = commit(s, "source", "history below shallow boundary", { "src/shallow.ts": "1;\n" }, 4);
      const head = commit(s, "source", "visible shallow head", { "src/shallow.ts": "2;\n" }, 2);
      const shallow = join(s.work, "shallow");
      s.ok(["git", "clone", "--depth", "1", "file://" + full, shallow]);
      expect(s.git(shallow, "rev-parse", "--is-shallow-repository").trim()).toBe("true");
      expect(s.git(shallow, "rev-parse", "HEAD").trim()).toBe(head);
      card(s, "shallow", "shallow-domain", initial, ["src"]);
      contains(apply(s, "--repo", "shallow"), [/shallow|浅/i, "shallow.ts"]);
      contains(apply(s, "check", "--repo", "shallow", "--domain", "shallow-domain"), ["BROKEN"]);
      const shallowStatus = apply(s, "status", "--repo", "shallow");
      contains(shallowStatus, ["BROKEN", /shallow|history|unavailable|uncomputable|历史|不可计算/i]);
      s.git(shallow, "fetch", "--unshallow");
      expect(s.git(shallow, "rev-parse", "--is-shallow-repository").trim()).toBe("false");
      contains(apply(s, "check", "--repo", "shallow", "--domain", "shallow-domain"), [
        "CHANGED",
        "visible shallow head",
      ]);
    }),
  30_000,
);
