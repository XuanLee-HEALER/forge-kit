import { currentVersion } from "../helpers/current-version";
import { expect, test } from "bun:test";
import { existsSync, readFileSync, renameSync } from "node:fs";
import { dirname, join } from "node:path";
import { digest, historicalKit, releaseCLI } from "../helpers/historical-kit";
import { sandbox } from "../helpers/sandbox";

test("D2 sync installs the API documentation rubric, reports drift and restores the released bytes", () => {
  const s = sandbox();
  const relative = ".agents/skills/review/references/api-doc-rubric.md";
  const installed = join(s.work, relative);
  try {
    const old = join(historicalKit(s, "0.7.3"), "bin/forge");
    expect(JSON.parse(s.ok([old, "init", s.work])).lock.kit_version).toBe("0.7.3");
    expect(existsSync(installed)).toBe(false);

    const release = releaseCLI(s);
    const released = join(dirname(dirname(release)), "core", relative);
    const expected = readFileSync(released);
    const sha256 = digest(released);
    const sync = [release, "sync", s.work];
    const doctor = [s.forge, "doctor", s.work, "--json"];

    const upgraded = s.run(sync);
    expect(upgraded.code, upgraded.out + upgraded.err).toBe(0);
    expect(JSON.parse(upgraded.out)).toMatchObject({
      lock: { kit_version: currentVersion, managed_files: { [relative]: sha256 } },
    });
    expect(readFileSync(installed)).toEqual(expected);
    expect(JSON.parse(s.ok(doctor)).ok).toBe(true);

    const changed = "Locally edited documentation rubric.\n";
    s.privateFile(relative, changed);
    const drift = s.run(doctor);
    expect(drift.code, drift.out + drift.err).toBe(1);
    const report = JSON.parse(drift.out);
    expect(report.ok).toBe(false);
    expect(report.issues).toContainEqual(
      expect.objectContaining({
        level: "error",
        check: "projection",
        message: expect.stringContaining(relative),
      }),
    );
    expect(drift.out).toMatch(/move the edited file aside.*forge sync/i);

    const conflict = s.run(sync);
    expect(conflict.code, conflict.out + conflict.err).toBe(1);
    expect(conflict.out + conflict.err).toContain(relative);
    expect(conflict.out + conflict.err).toMatch(/conflict|冲突/i);
    expect(s.read(relative)).toBe(changed);

    const backup = join(s.work, ".workbench", "edited-api-doc-rubric.md");
    renameSync(installed, backup);
    const repaired = s.run(sync);
    expect(repaired.code, repaired.out + repaired.err).toBe(0);
    expect(JSON.parse(repaired.out)).toMatchObject({
      lock: { kit_version: currentVersion, managed_files: { [relative]: sha256 } },
    });
    expect(readFileSync(backup, "utf8")).toBe(changed);
    expect(readFileSync(installed)).toEqual(expected);
    const clean = s.run(doctor);
    expect(clean.code, clean.out + clean.err).toBe(0);
    expect(JSON.parse(clean.out)).toMatchObject({ ok: true });
    expect(clean.out + clean.err).not.toContain(relative);
  } finally {
    s.cleanup();
    expect(existsSync(s.root)).toBe(false);
  }
}, 30_000);
