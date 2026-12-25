import { expect, test } from "bun:test";
import { mkdirSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { stringify } from "yaml";
import { digest } from "../helpers/historical-kit";
import { withWorkspace, repo, commit, card, apply, register, contains, omits } from "./live-map-fixture";

test(
  "INV-05 doctor diagnoses map structure without reporting ordinary Git drift",
  () =>
    withWorkspace((s) => {
      const checkout = repo(s, ".");
      const base = commit(s, ".", "initial tracked path", { "src/focus/a.ts": "1;\n" });
      register(s, checkout);
      const warehouse = ".workbench/root-repo.md";
      const initialCard = s.read(warehouse).split(/^## Domain Index/m)[0]!;
      const doctor = () => {
        const result = s.run([s.forge, "doctor", s.work, "--json"]);
        const data = JSON.parse(result.out) as {
          ok: boolean;
          issues: { level: "warn" | "error"; message: string }[];
        };
        return { code: result.code, ...data };
      };
      const issue = (result: ReturnType<typeof doctor>, level: "warn" | "error", marker: string) =>
        result.issues.some((item) => item.level === level && JSON.stringify(item).includes(marker));

      s.privateFile(warehouse, initialCard);
      expect(doctor().code).toBe(0);
      card(s, ".", "focus", base, ["src/focus"]);
      commit(s, ".", "normal drift belongs to the probe", { "src/focus/a.ts": "2;\n" });
      contains(apply(s, "check", "--domain", "focus"), ["CHANGED"]);
      const validDoctor = doctor();
      expect(validDoctor.code).toBe(0);
      omits(validDoctor, ["CHANGED", "normal drift belongs to the probe"]);

      const outside = join(s.root, "outside-doctor");
      mkdirSync(outside);
      symlinkSync(outside, join(checkout, "src/escape"));
      const domainDirectory = ".workbench/domains/root/";
      for (const [name, data] of [
        ["bad-yaml", "repo: [\n"],
        ["missing-sha", stringify({ repo: ".", domain: "missing-sha", anchored_paths: ["src"] })],
        [
          "empty-anchors",
          stringify({ repo: ".", domain: "empty-anchors", anchored_paths: [], last_verified_sha: base }),
        ],
        [
          "bad-status",
          stringify({
            repo: ".",
            domain: "bad-status",
            anchored_paths: ["src"],
            last_verified_sha: base,
            status: "unknown",
          }),
        ],
        [
          "wrong-repo",
          stringify({
            repo: "alien",
            domain: "wrong-repo",
            anchored_paths: ["src"],
            last_verified_sha: base,
          }),
        ],
        [
          "parent-path",
          stringify({
            repo: ".",
            domain: "parent-path",
            anchored_paths: ["../outside-doctor"],
            last_verified_sha: base,
          }),
        ],
        [
          "outside-link",
          stringify({
            repo: ".",
            domain: "outside-link",
            anchored_paths: ["src/escape"],
            last_verified_sha: base,
          }),
        ],
      ]) {
        const filename = name + ".md";
        const malformed = s.privateFile(domainDirectory + filename, "---\n" + data + "---\n");
        const before = digest(malformed);
        const result = doctor();
        expect(result.code).not.toBe(0);
        expect(issue(result, "error", filename), JSON.stringify(result)).toBe(true);
        expect(digest(malformed)).toBe(before);
        rmSync(malformed);
      }

      const styled = (count: number) => "# Map\n" + "contract entry\n".repeat(count - 1);
      s.privateFile(warehouse, styled(150));
      const path = card(s, ".", "border", base, ["src"]);
      const text = readFileSync(path, "utf8");
      const padding = "additional body\n".repeat(150 - text.trimEnd().split("\n").length);
      s.privateFile(domainDirectory + "border.md", text + padding);
      const atThreshold = doctor();
      expect(atThreshold.code).toBe(0);
      expect(issue(atThreshold, "warn", "root-repo.md")).toBe(false);
      expect(issue(atThreshold, "warn", "border.md")).toBe(false);
      s.privateFile(warehouse, styled(151));
      s.privateFile(domainDirectory + "border.md", text + padding + "one too many\n");
      const oversized = doctor();
      expect(oversized.code).toBe(0);
      expect(issue(oversized, "warn", "root-repo.md")).toBe(true);
      expect(issue(oversized, "warn", "border.md")).toBe(true);

      // The doctor length warning has no effect on the card's committed-change state.
      const oversizedCheck = apply(s, "check", "--domain", "border");
      expect(oversizedCheck.cards[0]).toMatchObject({ domain: "border", status: "CHANGED" });
      omits(oversizedCheck, ["STALE"]);

      s.privateFile(
        warehouse,
        initialCard + "\n## Domain Index\n\n- [focus](domains/root/focus.md) — fixture coverage\n",
      );
      expect(issue(doctor(), "warn", "focus.md")).toBe(false);
      rmSync(join(checkout, domainDirectory, "focus.md"));
      const stale = doctor();
      expect(stale.code).toBe(0);
      expect(issue(stale, "warn", "focus.md")).toBe(true);
    }),
  30_000,
);
