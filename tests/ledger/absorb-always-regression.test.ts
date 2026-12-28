import { expect, test } from "bun:test";
import { stringify } from "yaml";
import { child, childSession, parent, parentSession, withAbsorbFixture } from "./absorb-fixture";

for (const [always, merge] of [
  [false, "--no-ff"],
  [true, "--no-ff"],
  [true, "--ff-only"],
] as const) {
  test(`R1 Q1 absorb verifies always=${always} at ${merge} candidates`, async () => {
    await withAbsorbFixture((f) => {
      f.s.privateFile(
        ".workbench/workbench.yaml",
        stringify({
          ...f.config,
          extensions: {
            ...f.config.extensions,
            stages: { ...f.config.extensions.stages, check: { action: "check", always } },
          },
        }),
      );
      const app = f.repo("app");
      f.task(parentSession, parent);
      app.git("switch", "-c", app.branch("parent"));
      f.attach("parent", app, app.base, app.base);
      f.freeze(parentSession, parent);
      f.task(childSession, child, "--parent", parent);
      app.startChild(app.base);
      const childHead = app.childCommit("reviewed.txt", "Child verified change");
      f.attach("child", app, app.base, childHead);
      f.freeze(childSession, child);
      f.review("child", app, app.base, childHead);
      f.verify("child", app);
      f.closeChild();
      app.merge(merge);
      expect(app.tree(app.head())).toBe(app.tree(childHead));
      expect(app.head() === childHead).toBe(merge === "--ff-only");
      const expected = !always || app.head() === childHead;
      expect(f.absorb().results[0].verification.inherited).toBe(expected);
      expect(f.readiness(app.name).ready).toBe(expected);
      if (!expected) {
        f.verify("parent", app);
        expect(f.readiness(app.name).ready).toBe(true);
      }
    });
  }, 45_000);
}
