import { expect, test } from "bun:test";
import { existsSync, lstatSync, readFileSync, readdirSync, symlinkSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { parse } from "yaml";
import { Ledger } from "../../src/ledger/ledger";
import { configPath, mib, runs, withCleanupFixture } from "./heavy-runs-extension-fixture";

const timeout = 60_000;

test(
  "T01 runs cleanup contract, defaults, example and optional hint are public",
  () => {
    withCleanupFixture(({ configure, json, s, prune }) => {
      const contract = json("instance", "contract", "runs_cleanup", "--json");
      const example = parse(contract.yaml_example).extensions;
      const human = s.ok([s.forge, "instance", "contract", "runs_cleanup"]);
      for (const field of ["yaml_example", "io_protocol", "invariants"]) {
        expect(contract[field].trim()).toBeTruthy();
        expect(human).toContain(contract[field].trim());
      }
      for (const step of contract.verify_steps) expect(human).toContain(step);
      expect(contract.verify_steps.join("\n")).toContain("forge ledger prune --heavy-runs");
      expect(contract.verify_steps.join("\n")).toContain("forge doctor");
      const defaults = {
        warn_total_mb: 1024,
        min_dir_mb: 256,
        extra_globs: [],
        protect_globs: [],
        repos: {},
        reclaimable_globs: [],
        allow_active_task_cleanup: false,
        keep_recent: 1,
        triggers: ["manual"],
      };
      const effective = () => {
        const entry = json("instance", "show", "runs_cleanup", "default", "--json");
        expect(
          json("instance", "list", "--json").filter((item: { kind: string }) => item.kind === "runs_cleanup"),
        ).toEqual([entry]);
        return entry;
      };
      const hints = () => json("doctor", ".", "--json").extension_hints;
      expect(effective()).toMatchObject({ kind: "runs_cleanup", id: "default", value: defaults });
      const initial = hints();
      const cleanupHints = initial.filter((hint: { extension: string }) => hint.extension === "runs_cleanup");
      expect(cleanupHints).toEqual([
        expect.objectContaining({ contract_cmd: "forge instance contract runs_cleanup" }),
      ]);
      configure({ optional_skips: ["runs_cleanup"] });
      expect(hints()).toEqual(
        initial.filter((hint: { extension: string }) => hint.extension !== "runs_cleanup"),
      );
      expect(effective().value).toEqual(defaults);

      configure(example, ["."]);
      expect(json("doctor", ".", "--json").ok).toBe(true);
      expect(prune().failed).toEqual([]);
      const policy = {
        warn_total_mb: 23,
        min_dir_mb: 7,
        extra_globs: ["**/*.ndjson"],
        protect_globs: ["**/heap*.json"],
        repos: { ".": { min_dir_mb: 3, extra_globs: ["**/dist"], protect_globs: ["**/.next"] } },
      };
      configure({ runs_cleanup: policy }, ["."]);
      expect(effective().value).toEqual({
        ...defaults,
        ...policy,
        repos: { ".": { ...policy.repos["."], reclaimable_globs: [] } },
      });
    });
  },
  timeout,
);

test(
  "T02 invalid cleanup settings fail closed and strings are only data",
  () => {
    withCleanupFixture(({ s, configure, call, open, close, snapshot, prune }) => {
      open("invalid");
      close("invalid");
      const scope = runs + "/invalid";
      const evidence = s.privateFile(scope + "/memory.md", "proof");
      const removable = s.privateFile(scope + "/node_modules/sample", "sample");
      const sentinel = s.privateFile("command-sentinel", "untouched");
      const command = "touch command-marker";
      const baseline = snapshot();
      const invalid: [unknown, string][] = [
        [[], "runs_cleanup"],
        [{ unknown: true }, "unknown"],
        [{ execute: command }, "execute"],
        [{ repos: [] }, "repos"],
        [{ repos: { ghost: {} } }, "ghost"],
        [{ repos: { ".": [] } }, "repos"],
        [{ repos: { ".": { unknown: true } } }, "unknown"],
        [{ repos: { ".": { warn_total_mb: 1 } } }, "warn_total_mb"],
        [{ repos: { ".": { min_dir_mb: 0 } } }, "min_dir_mb"],
        [{ repos: { ".": { protect_globs: ["/outside"] } } }, "protect_globs"],
        [{ warn_total_mb: "3" }, "warn_total_mb"],
        ...["3", 0, -1, 2.5].map((value): [unknown, string] => [{ min_dir_mb: value }, "min_dir_mb"]),
        [{ extra_globs: "pattern" }, "extra_globs"],
        [{ protect_globs: [false] }, "protect_globs"],
        ...["", "   ", "/absolute", "C:/absolute", "a/../b", "a\\b"].map((glob): [unknown, string] => [
          { extra_globs: [glob] },
          "extra_globs",
        ]),
      ];
      for (const [value, field] of invalid) {
        configure({ runs_cleanup: value }, ["."]);
        const doctor = call("doctor", ".", "--json");
        expect(doctor.code, doctor.out + doctor.err).toBe(1);
        expect(JSON.parse(doctor.out).issues).toContainEqual(
          expect.objectContaining({
            level: "error",
            message: expect.stringMatching(
              new RegExp("runs_cleanup.*" + field.replace(/^runs_cleanup$/, "")),
            ),
          }),
        );
        for (const args of [[], ["--apply"]]) {
          const refused = call("ledger", "prune", "--heavy-runs", ...args);
          expect(refused.code, refused.out + refused.err).toBe(1);
          expect(refused.out + refused.err).toContain("runs_cleanup");
          expect(readFileSync(removable, "utf8")).toBe("sample");
          expect(readFileSync(evidence, "utf8")).toBe("proof");
          expect(readFileSync(sentinel, "utf8")).toBe("untouched");
          expect(existsSync(join(s.work, "command-marker"))).toBe(false);
          expect(snapshot()).toEqual(baseline);
        }
      }
      configure({ runs_cleanup: { extra_globs: [command] } });
      s.privateFile(scope + "/" + command, "ordinary file");
      expect(prune("--apply").deleted.sort()).toEqual([scope + "/node_modules", scope + "/" + command]);
      expect(existsSync(join(s.work, "command-marker"))).toBe(false);
      expect(readFileSync(sentinel, "utf8")).toBe("untouched");
      expect(snapshot()).toEqual(baseline);
    });
  },
  timeout,
);

test(
  "T03 cleanup policy merges attached repositories per task",
  () => {
    withCleanupFixture(({ s, configure, ledger, open, close, sized, prune }) => {
      const repos = ["alpha", "beta", "gamma", "delta"];
      for (const repo of repos) {
        s.privateFile(repo + "/marker", "fixture");
        s.privateFile(".workbench/repos/" + repo + ".md", "# Fixture\n");
        const dir = join(s.work, repo);
        s.git(dir, "init", "-b", "main");
        s.git(
          dir,
          "-c",
          "user.name=Fixture",
          "-c",
          "user.email=fixture@example.invalid",
          "commit",
          "--allow-empty",
          "-m",
          "Fixture",
        );
      }
      configure(
        {
          runs_cleanup: {
            min_dir_mb: 8,
            extra_globs: ["global.pick", "common.pick", "*.keep"],
            reclaimable_globs: ["global.reclaim"],
            allow_active_task_cleanup: true,
            keep_recent: 0,
            protect_globs: ["global.keep"],
            repos: {
              alpha: {
                min_dir_mb: 2,
                extra_globs: ["alpha.pick", "common.pick"],
                reclaimable_globs: ["alpha.reclaim"],
                protect_globs: ["alpha.keep", "global.keep"],
              },
              beta: {
                min_dir_mb: 4,
                extra_globs: ["beta.pick", "common.pick"],
                protect_globs: ["beta.keep"],
              },
              delta: { min_dir_mb: 16, extra_globs: ["delta.pick"], protect_globs: ["delta.keep"] },
            },
          },
        },
        repos,
      );
      const binding = (repo: string) => {
        const worktree = join(s.work, repo);
        const sha = s.git(worktree, "rev-parse", "HEAD").trim();
        return ["--repo", repo, "--branch", "main", "--base", sha, "--head", sha, "--worktree", worktree];
      };
      open("merged", ...binding("alpha"));
      for (const repo of ["beta", "gamma"]) ledger("attach", "merged", ...binding(repo));
      close("merged");
      open("default", ...binding("gamma"));
      close("default");
      open("independent", ...binding("delta"));
      close("independent");
      open("attached-open", ...binding("alpha"));
      open("unattached-open");
      for (const id of ["attached-open", "unattached-open", "merged", "default"]) {
        for (const name of ["global", "alpha"])
          s.privateFile(runs + "/" + id + "/" + name + ".reclaim", name);
      }
      const selected = [
        runs + "/merged/global.reclaim",
        runs + "/merged/alpha.reclaim",
        runs + "/default/global.reclaim",
      ];
      let bytes = "globalalphaglobal".length;
      for (const [task, threshold, picks, kept] of [
        ["merged", 4, ["global", "common", "alpha", "beta"], ["global", "alpha", "beta"]],
        ["default", 8, ["global", "common"], ["global"]],
        ["independent", 16, ["global", "common", "delta"], ["global", "delta"]],
      ] as const) {
        const scope = runs + "/" + task;
        sized(scope + "/small/sample.bin", threshold * mib - 1);
        sized(scope + "/large/sample.bin", threshold * mib);
        selected.push(scope + "/large");
        bytes += threshold * mib;
        for (const name of ["global", "common", "alpha", "beta", "delta"]) {
          s.privateFile(scope + "/" + name + ".pick", name);
          s.privateFile(scope + "/" + name + ".keep", name);
          if ((picks as readonly string[]).includes(name)) {
            selected.push(scope + "/" + name + ".pick");
            bytes += name.length;
          }
          if (!(kept as readonly string[]).includes(name)) {
            selected.push(scope + "/" + name + ".keep");
            bytes += name.length;
          }
        }
      }
      const result = prune();
      expect(result.candidates.sort()).toEqual(selected.sort());
      expect(result).toMatchObject({ estimated_bytes: bytes, failed: [] });
      for (const id of ["attached-open", "unattached-open"]) {
        for (const name of ["global", "alpha", "beta"])
          s.privateFile(runs + "/" + id + "/" + name + ".keep", name);
        s.privateFile(runs + "/" + id + "/global.pick", "global");
      }
      const active = ledger("prune", "--active-caches", "--apply", "--json");
      expect(active.deleted.sort()).toEqual([
        runs + "/attached-open/alpha.reclaim",
        runs + "/attached-open/beta.keep",
        runs + "/attached-open/global.pick",
        runs + "/attached-open/global.reclaim",
        runs + "/unattached-open/alpha.keep",
        runs + "/unattached-open/beta.keep",
        runs + "/unattached-open/global.pick",
        runs + "/unattached-open/global.reclaim",
      ]);
      expect(active.deleted_bytes).toBe("alphabetaglobalglobalalphabetaglobalglobal".length);
      expect(s.read(runs + "/attached-open/alpha.keep")).toBe("alpha");
      expect(s.read(runs + "/attached-open/global.keep")).toBe("global");
      expect(s.read(runs + "/unattached-open/global.keep")).toBe("global");
      expect(s.read(runs + "/unattached-open/alpha.reclaim")).toBe("alpha");
    });
  },
  timeout,
);

test(
  "T04 explicit cleanup previews and applies exact relative paths and byte counts",
  () => {
    withCleanupFixture(({ s, configure, open, close, snapshot, prune }) => {
      configure({ runs_cleanup: { extra_globs: ["**/*.ndjson", "**/heap*.json", "**/.next", "**/dist"] } });
      open("artifacts");
      const scope = runs + "/artifacts";
      const selected = {
        "top.ndjson": "top",
        "heap.json": "heap",
        "reports/raw.ndjson": "raw",
        "reports/heap-child.json": "dump",
        ".next/output.ndjson": "output",
        "dist/index": "index",
        "nested/.next/heap-index.json": "heap-index",
        "nested/dist/child": "child",
      };
      const kept = {
        "stage.log": "log",
        "README.md": "description",
        "summary.json": "summary",
        "reports/review.md": "review",
        "reports/other.log": "other",
      };
      for (const [path, contents] of Object.entries({ ...selected, ...kept }))
        s.privateFile(scope + "/" + path, contents);
      close("artifacts");
      for (const [path, contents] of Object.entries(selected))
        expect(s.read(scope + "/" + path)).toBe(contents);
      const ledger = snapshot();
      const expected = [
        "top.ndjson",
        "heap.json",
        "reports/raw.ndjson",
        "reports/heap-child.json",
        ".next",
        "dist",
        "nested/.next",
        "nested/dist",
      ]
        .map((name) => scope + "/" + name)
        .sort();
      const bytes = Object.values(selected).reduce((sum, body) => sum + Buffer.byteLength(body), 0);
      const preview = prune();
      expect(preview.candidates.sort()).toEqual(expected);
      expect(preview).toMatchObject({
        apply: false,
        candidates: expected,
        deleted: [],
        failed: [],
        estimated_bytes: bytes,
        deleted_bytes: 0,
        retained: expect.arrayContaining(Object.keys(kept).map((name) => scope + "/" + name)),
      });
      for (const [path, contents] of Object.entries({ ...selected, ...kept }))
        expect(s.read(scope + "/" + path)).toBe(contents);
      expect(snapshot()).toEqual(ledger);
      const applied = prune("--apply");
      expect(applied.candidates.sort()).toEqual(expected);
      expect(applied.deleted.sort()).toEqual(expected);
      expect(applied).toMatchObject({
        apply: true,
        candidates: expected,
        deleted: expected,
        retained: preview.retained,
        failed: [],
        estimated_bytes: bytes,
        deleted_bytes: bytes,
      });
      for (const path of expected) expect(existsSync(join(s.work, path))).toBe(false);
      for (const [path, contents] of Object.entries(kept)) expect(s.read(scope + "/" + path)).toBe(contents);
      expect(lstatSync(join(s.work, scope)).isDirectory()).toBe(true);
      expect(snapshot()).toEqual(ledger);
    });
  },
  timeout,
);

test(
  "T05 protect rules and recorded evidence survive explicit inheritance and built-in selection",
  () => {
    withCleanupFixture(({ s, configure, open, close, prune }) => {
      configure({
        runs_cleanup: {
          extra_globs: ["bundle", "memory.md", "**/explicit"],
          protect_globs: ["bundle/vault", "bundle/manifest", "**/protected"],
        },
      });
      open("protected");
      const scope = runs + "/protected";
      const kept = {
        "memory.md": "memory",
        "bundle/vault/item": "vault",
        "bundle/manifest": "manifest",
        "bundle/deep/sub/proof": "recorded receipt",
        "node_modules/protected": "keep dependency",
        "node_modules/implicit": "keep sibling",
        "clone/protected": "keep clone record",
      };
      for (const [path, contents] of Object.entries(kept)) {
        if (!path.startsWith("clone/")) s.privateFile(scope + "/" + path, contents);
      }
      const source = dirname(s.privateFile("../origin/tracked", "original"));
      s.git(source, "init", "-b", "main");
      s.git(source, "add", "--", "tracked");
      s.git(
        source,
        "-c",
        "user.name=Fixture",
        "-c",
        "user.email=fixture@example.invalid",
        "commit",
        "-m",
        "Fixture",
      );
      s.git(s.work, "clone", "--no-hardlinks", source, join(s.work, scope, "clone"));
      s.privateFile(scope + "/clone/protected", kept["clone/protected"]);
      const report = join(s.work, scope, "bundle/deep/sub/proof");
      const db = new Ledger(s.work);
      try {
        db.recordEvidence({
          task_id: "protected",
          kind: "review",
          status: "pass",
          source: "tool",
          summary: "Fixture evidence",
          meta: { report_path: report },
        });
      } finally {
        db.closeDb();
      }
      close("protected");
      s.privateFile(scope + "/memory.md", kept["memory.md"]);
      const selected = [
        "bundle/other",
        "bundle/deep/side",
        "bundle/deep/sub/free",
        "bundle/sibling",
        "clone/explicit",
        "node_modules/explicit",
      ];
      for (const path of selected)
        s.privateFile(scope + "/" + path + (path.endsWith("/other") ? "/nested" : ""), "data");
      const expected = selected.map((name) => scope + "/" + name).sort();
      const result = prune("--apply");
      expect(result.candidates.sort()).toEqual(expected);
      expect(result.deleted.sort()).toEqual(expected);
      expect(result).toMatchObject({
        failed: [],
        estimated_bytes: 24,
        deleted_bytes: 24,
        retained: expect.arrayContaining(
          [
            "bundle",
            "bundle/deep",
            "bundle/deep/sub",
            "bundle/vault",
            "node_modules",
            "clone",
            ...Object.keys(kept).filter((path) => !path.endsWith("/item") && !path.endsWith("/implicit")),
          ].map((name) => scope + "/" + name),
        ),
      });
      for (const [path, contents] of Object.entries(kept)) expect(s.read(scope + "/" + path)).toBe(contents);
      expect(s.read(scope + "/clone/tracked")).toBe("original");
    });
  },
  timeout,
);

test(
  "T09 doctor warns strictly above configured and default logical-size boundaries",
  () => {
    withCleanupFixture(({ s, configure, open, close, sized, json }) => {
      const baseline = s.read(configPath);
      configure({ runs_cleanup: { warn_total_mb: 2 } });
      for (let rank = 1; rank <= 6; rank++) {
        const id = "rank-" + rank;
        open(id);
        close(id);
        sized(runs + "/" + id + "/payload", rank * 1000);
      }
      open("largest-open");
      const issue = () => {
        const doctor = json("doctor", ".", "--json");
        expect(doctor.ok).toBe(true);
        return doctor.issues.find((entry: { check: string }) => entry.check === "runs");
      };
      const baselineBytes = readdirSync(join(s.work, runs), { recursive: true, encoding: "utf8" }).reduce(
        (sum, name) => {
          const stat = lstatSync(join(s.work, runs, name));
          return sum + (stat.isFile() ? stat.size : 0);
        },
        0,
      );
      for (const threshold of [2 * mib, 1024 * mib]) {
        if (threshold === 1024 * mib) s.privateFile(configPath, baseline);
        const path = runs + "/largest-open/payload";
        sized(path, threshold - baselineBytes);
        expect(issue()).toBeUndefined();
        sized(path, threshold - baselineBytes + 1);
        const warning = issue();
        expect(warning.level.toLowerCase()).toBe("warn");
        for (let rank = 6; rank >= 2; rank--) {
          expect(warning.message).toContain(
            "rank-" +
              rank +
              " (" +
              (rank * 1000 + Buffer.byteLength(s.read(runs + "/rank-" + rank + "/memory.md"))) +
              " bytes)",
          );
        }
        expect(warning.message.match(/rank-\d/g)).toEqual(["rank-6", "rank-5", "rank-4", "rank-3", "rank-2"]);
        const closed = warning.message
          .split("Largest terminal tasks (CLOSED, CANCELLED, ABANDONED):")[1]
          .split(".")[0];
        expect(closed).not.toContain("largest-open");
        expect(warning.message.split("Largest OPEN tasks:")[1]).toContain("largest-open");
        expect(warning.message).toContain("(" + (threshold + 1) + " bytes)");
        expect(warning.message).toContain("forge ledger prune --heavy-runs");
        if (threshold === 1024 * mib) expect(warning.message).toContain("exceeds 1 GiB");
        if (process.env.FORGE_TEST_PREBUILT_CLI === "1")
          console.log(JSON.stringify({ gate: "D02", threshold, code: 0, warning }));
      }
    });
  },
  timeout,
);

test(
  "D01/D02 doctor locates open and closed runs and ignores external symlinks",
  () => {
    withCleanupFixture(({ s, configure, open, close, sized, call, prune, snapshot }) => {
      configure({ runs_cleanup: { warn_total_mb: 2 } });
      const doctor = () => {
        const result = call("doctor", ".", "--json");
        expect(result.code).toBe(0);
        const report = JSON.parse(result.out);
        expect(report.ok).toBe(true);
        return report;
      };
      const runIssue = () => doctor().issues.find((issue: { check: string }) => issue.check === "runs");
      const size = (dir: string): number => {
        const stat = lstatSync(join(s.work, dir));
        if (stat.isFile()) return stat.size;
        if (!stat.isDirectory()) return 0;
        return readdirSync(join(s.work, dir)).reduce((sum, name) => sum + size(join(dir, name)), 0);
      };
      const baseline = doctor().issues;
      open("largest-open");
      open("small-open");
      sized("external/.git/file", 3 * mib);
      s.privateFile(runs + "/largest-open/report.md", "report");
      symlinkSync(join(s.work, "external/.git"), join(s.work, runs, "largest-open/link-dir"));
      symlinkSync(join(s.work, "external/.git/file"), join(s.work, runs, "largest-open/link-file"));
      expect(runIssue()).toBeUndefined();

      sized(runs + "/largest-open/.git/payload", mib);
      sized(runs + "/largest-open/nested/target/payload", 2 * mib);
      sized(runs + "/small-open/node_modules/payload", 1);
      const before = snapshot();
      const total = size(runs);
      const issue = runIssue();
      expect(issue.level).toBe("warn");
      expect(issue.message).toContain("exceeds 2 MiB (" + total + " bytes)");
      expect(issue.message).toContain("Largest terminal tasks (CLOSED, CANCELLED, ABANDONED): none");
      expect(issue.message).toContain("largest-open (" + size(runs + "/largest-open") + " bytes)");
      expect(issue.message).toContain("largest-open/.git");
      expect(issue.message).toContain("largest-open/nested/target");
      expect(issue.message).not.toContain("link-dir");
      expect(issue.message).not.toContain("link-file");
      expect(issue.message).toContain("forge ledger prune --heavy-runs");
      expect(prune().candidates).toEqual([]);
      expect(call("ledger", "prune", "--heavy-runs", "--task", "largest-open").code).not.toBe(0);
      expect(snapshot()).toEqual(before);
      expect(size(runs)).toBe(total);
      expect(s.read(runs + "/largest-open/report.md")).toBe("report");
      expect(lstatSync(join(s.work, "external/.git/file")).size).toBe(3 * mib);

      close("largest-open");
      close("small-open");
      const closed = runIssue();
      expect(closed.message).toMatch(
        /Largest terminal tasks \(CLOSED, CANCELLED, ABANDONED\): largest-open .*small-open/,
      );
      expect(closed.message).toContain("Largest OPEN tasks: none");
      if (process.env.FORGE_TEST_PREBUILT_CLI === "1") {
        console.log(JSON.stringify({ gate: "D01/D02", code: 0, open: issue, closed }));
      }
      for (const path of [".git", "nested", "link-dir", "link-file"])
        rmSync(join(s.work, runs, "largest-open", path), { recursive: true, force: true });
      expect(doctor().issues).toEqual(baseline);
      expect(lstatSync(join(s.work, "external/.git/file")).size).toBe(3 * mib);
    });
  },
  timeout,
);
