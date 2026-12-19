import { expect, test } from "bun:test";
import { existsSync, lstatSync, readFileSync, readlinkSync, symlinkSync } from "node:fs";
import { Ledger } from "../../src/ledger/ledger";
import { runs, withCleanupFixture } from "./heavy-runs-extension-fixture";

const scenarios = [
  { title: "direct symlink", linkViaModules: false },
  { title: "symlink chain inside an otherwise eligible node_modules tree", linkViaModules: true },
];

for (const { title, linkViaModules } of scenarios) {
  test(`registered report paths survive two cleanup runs via a ${title}`, () => {
    withCleanupFixture(({ s, configure, open, close, prune }) => {
      const task = "linked-report";
      const run = runs + "/" + task;
      const dist = run + "/dist";
      const modules = run + "/node_modules";
      const intermediate = dist + "/deep/sub";
      const links = [{ path: dist + "/alias", target: "deep/sub" }];
      const disposable = [
        { path: dist + "/safe", file: dist + "/safe/leaf", contents: "safe" },
        { path: intermediate + "/anchor", file: intermediate + "/anchor", contents: "temporary" },
      ];
      configure({
        runs_cleanup: { extra_globs: ["dist", "node_modules/temporary.bin"] },
      });
      open(task);
      if (linkViaModules) {
        links[0].target = "../node_modules/bridge";
        links.push({ path: modules + "/bridge", target: "../dist/deep/sub" });
        s.privateFile(modules + "/unselected.bin", "unselected module file");
        const selectedModuleFile = modules + "/temporary.bin";
        disposable.push({
          path: selectedModuleFile,
          file: selectedModuleFile,
          contents: "selected module file",
        });
      }
      for (const { file, contents } of disposable) s.privateFile(file, contents);
      for (const { path, target } of links) symlinkSync(target, s.work + "/" + path);

      const absoluteContents = "absolute evidence\n";
      const relativeContents = "relative evidence\n";
      s.privateFile(dist + "/deep/proof.ndjson", absoluteContents);
      s.privateFile(dist + "/deep/receipt.ndjson", relativeContents);
      const absoluteReport = s.work + "/" + dist + "/alias/../proof.ndjson";
      const relativeReport = dist + "/alias/../receipt.ndjson";
      // Concatenate the instance root so the OS resolves the link before the ".." segment.
      const registeredFiles = [absoluteReport, s.work + "/" + relativeReport];
      const readIfPresent = (path: string) => (existsSync(path) ? readFileSync(path, "utf8") : null);
      const readRegistered = () => registeredFiles.map(readIfPresent);
      expect(readRegistered()).toEqual([absoluteContents, relativeContents]);

      const db = new Ledger(s.work);
      try {
        for (const report of [absoluteReport, relativeReport]) {
          db.recordEvidence({
            task_id: task,
            kind: "review",
            status: "pass",
            source: "tool",
            summary: "Fixture evidence",
            meta: { report_path: report },
          });
        }
      } finally {
        db.closeDb();
      }
      close(task);

      // Collect both rounds before asserting so the retry runs even if the first round breaks a path.
      const runCleanup = () => {
        const result = prune("--apply");
        return {
          ...result,
          candidates: result.candidates.sort(),
          deleted: result.deleted.sort(),
          evidence: readRegistered(),
          intermediate: lstatSync(s.work + "/" + intermediate, { throwIfNoEntry: false })?.isDirectory(),
          targets: links.map(({ path }) => {
            const fullPath = s.work + "/" + path;
            return lstatSync(fullPath, { throwIfNoEntry: false })?.isSymbolicLink()
              ? readlinkSync(fullPath)
              : null;
          }),
          unselectedModule: linkViaModules && readIfPresent(s.work + "/" + modules + "/unselected.bin"),
          remainingDisposable: disposable
            .filter(({ file }) => existsSync(s.work + "/" + file))
            .map(({ file }) => file),
        };
      };
      const rounds = [runCleanup(), runCleanup()];
      const paths = disposable.map(({ path }) => path).sort();
      const bytes = disposable.reduce((sum, { contents }) => sum + Buffer.byteLength(contents), 0);
      const retained = [
        dist,
        dist + "/deep",
        intermediate,
        dist + "/deep/proof.ndjson",
        dist + "/deep/receipt.ndjson",
        ...links.map(({ path }) => path),
      ];
      if (linkViaModules) retained.push(modules);
      const preserved = {
        apply: true,
        failed: [],
        evidence: [absoluteContents, relativeContents],
        intermediate: true,
        targets: links.map(({ target }) => target),
        unselectedModule: linkViaModules && "unselected module file",
        remainingDisposable: [],
      };
      expect(rounds).toMatchObject([
        { ...preserved, candidates: paths, deleted: paths, estimated_bytes: bytes, deleted_bytes: bytes },
        { ...preserved, candidates: [], deleted: [], estimated_bytes: 0, deleted_bytes: 0 },
      ]);
      for (const round of rounds) expect(round.retained).toEqual(expect.arrayContaining(retained));
    });
  }, 60_000);
}
