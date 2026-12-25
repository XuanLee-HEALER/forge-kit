import { expect, test } from "bun:test";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { withWorkspace, repo, commit, card, apply, register, contains, omits } from "./live-map-fixture";

test(
  "INV-03/04 probe distinguishes all four states and follows committed anchored changes",
  () =>
    withWorkspace((s) => {
      const checkout = repo(s, ".");
      const base = commit(s, ".", "initial files", {
        "src/api/changed.ts": "1;\n",
        "src/api/deleted.ts": "delete me\n",
        "src/api-extra/similar.ts": "different directory\n",
        "src/stable/index.ts": "stable\n",
        "src/gone/index.ts": "gone soon\n",
      });
      expect(register(s, checkout)).toMatchObject({ repoName: ".", registered: true });
      expect(s.read(".workbench/root-repo.md")).toContain("## Domain Index");
      const mappedPath = card(s, ".", "api", base, ["src/api"]);
      card(s, ".", "stable", base, ["src/stable", "old-partial-missing"]);
      card(s, ".", "gone", base, ["src/gone/index.ts"]);
      expect(s.git(checkout, "check-ignore", ".workbench/domains/root/api.md").trim()).toBe(
        ".workbench/domains/root/api.md",
      );
      expect(readFileSync(mappedPath, "utf8")).toContain("repo: .");

      s.git(checkout, "switch", "-c", "independent");
      const divergent = commit(s, ".", "unmerged branch", { "src/api/changed.ts": "divergent\n" });
      s.git(checkout, "switch", "main");
      card(s, ".", "divergent", divergent, ["src/api"]);
      card(s, ".", "missing-sha", "b".repeat(40), ["src/stable"]);
      const updated = commit(
        s,
        ".",
        "second anchored change",
        {
          "src/api/changed.ts": "1;\n2;\n",
          "src/api/deleted.ts": null,
          "src/api/new.ts": "export {};\n",
          "src/gone/index.ts": "committed mutation\n",
          "src/api-extra/similar.ts": "different changes\n",
        },
        1,
      );
      s.privateFile("src/stable/index.ts", "dirty but uncommitted\n");
      rmSync(join(checkout, "src/gone/index.ts"));
      const changed = apply(s, "check", "--repo", ".", "--domain", "api");
      contains(changed, [
        "CHANGED",
        "second anchored change",
        "src/api/changed.ts",
        "src/api/deleted.ts",
        "src/api/new.ts",
      ]);
      expect(changed.cards[0]).toMatchObject({
        repo: ".",
        domain: "api",
        status: "CHANGED",
        commit_count: 1,
        truncated: false,
        numstat: { files_changed: 3, insertions: 2, deletions: 1, binary_files: 0 },
        commits: [{ subject: "second anchored change" }],
      });
      omits(changed, ["src/api-extra/similar.ts", "unmerged branch", "dirty but uncommitted"]);
      const expectedStatus = s.git(checkout, "diff", "--name-status", base + ".." + updated, "--", "src/api");
      expect(expectedStatus.split("\n").filter(Boolean).sort()).toEqual([
        "A\tsrc/api/new.ts",
        "D\tsrc/api/deleted.ts",
        "M\tsrc/api/changed.ts",
      ]);
      expect(
        changed.cards[0].name_status.map(
          ({ status, path }: { status: string; path: string }) => status + "\t" + path,
        ),
      ).toEqual(expectedStatus.trim().split("\n"));
      expect(
        s
          .git(checkout, "diff", "--numstat", base + ".." + updated, "--", "src/api")
          .trim()
          .split("\n"),
      ).toEqual(["1\t0\tsrc/api/changed.ts", "0\t1\tsrc/api/deleted.ts", "1\t0\tsrc/api/new.ts"]);
      for (const domain of ["gone", "divergent", "missing-sha"])
        contains(apply(s, "check", "--domain", domain), ["BROKEN"]);
      contains(apply(s, "check", "--domain", "stable"), ["UNCHANGED"]);

      const direct = apply(
        s,
        "check",
        "--path",
        "src/api/changed.ts",
        "--path",
        "src/api-extra",
        "--path",
        "other",
      );
      expect(direct.unmapped).toEqual(
        ["other", "src/api-extra"].map((path) => ({
          repo: ".",
          path,
          status: "UNMAPPED",
          hint: "forge apply --repo . --focus " + path,
        })),
      );
      expect(
        direct.cards.map(({ domain, status }: { domain: string; status: string }) => ({ domain, status })),
      ).toEqual([
        { domain: "api", status: "CHANGED" },
        { domain: "divergent", status: "BROKEN" },
      ]);
      const ancestor = apply(s, "check", "--path", "src");
      contains(ancestor, ["api", "stable", "CHANGED", "UNCHANGED"]);
      const total = apply(s, "status");
      expect(total.totals).toEqual({ CHANGED: 1, UNCHANGED: 1, BROKEN: 3 });
      expect(total.cards.find((entry: { domain: string }) => entry.domain === "api").commit_count).toBe(1);
      expect(
        total.cards.find((entry: { domain: string }) => entry.domain === "missing-sha").commit_count,
      ).toBeNull();

      card(s, ".", "api", updated, ["src/api"]);
      contains(apply(s, "check", "--domain", "api"), ["UNCHANGED"]);
      card(s, ".", "api", updated, ["src/api"], { status: "archived" });
      rmSync(join(checkout, ".workbench/domains/root/divergent.md"));
      contains(apply(s, "check", "--path", "src/api"), ["UNMAPPED"]);
      for (const domain of ["stable", "gone", "missing-sha"])
        rmSync(join(checkout, ".workbench/domains/root", domain + ".md"));
      expect(apply(s, "status")).toMatchObject({
        cards: [],
        totals: { UNCHANGED: 0, CHANGED: 0, BROKEN: 0 },
      });
    }),
  30_000,
);

test(
  "INV-02/04 large committed change keeps full statistics and bounded ranked/details output",
  () =>
    withWorkspace((s) => {
      const checkout = repo(s, ".");
      const base = commit(s, ".", "baseline anchor", { "src/bulk/base.ts": "export {};\n" }, 2);
      card(s, ".", "bulk", base, ["src/bulk"]);
      const changedFiles = 80;
      const additions = Object.fromEntries(
        Array.from({ length: changedFiles }, (_, index) => [
          "src/bulk/file-" + String(index).padStart(2, "0") + ".ts",
          "export {};\n",
        ]),
      );
      const head = commit(s, ".", "wide anchored change", additions, 1);
      const raw = s.git(checkout, "diff", "--name-status", base + ".." + head, "--", "src/bulk");
      expect(raw.trim().split("\n")).toHaveLength(changedFiles);

      const changed = apply(s, "check", "--domain", "bulk").cards[0];
      expect(changed).toMatchObject({
        status: "CHANGED",
        commit_count: 1,
        truncated: true,
        numstat: { files_changed: changedFiles, insertions: changedFiles, deletions: 0 },
      });
      expect(changed.name_status.length).toBeGreaterThan(0);
      expect(changed.name_status.length).toBeLessThan(changedFiles);
      const scan = apply(s, "--focus", "src/bulk");
      const { hotspots, cochanges } = scan.repos[0];
      expect(hotspots.length).toBeGreaterThan(0);
      expect(hotspots.length).toBeLessThan(changedFiles);
      const names = hotspots.map((item: { path: string }) => item.path);
      expect(names).toEqual(names.slice().sort());
      expect(cochanges.length).toBeGreaterThan(0);
      expect(cochanges.length).toBeLessThan((changedFiles * (changedFiles - 1)) / 2);
      expect(apply(s, "--focus", "src/bulk")).toEqual(scan);
    }),
  30_000,
);
