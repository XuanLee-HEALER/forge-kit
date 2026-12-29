import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Isolate the injected read so the fs spy cannot affect other test files.
const probe = `
import assert from "node:assert/strict";
import { spyOn } from "bun:test";
import * as fs from "node:fs";
const [file, mutation] = process.argv.slice(1);
const { verificationFileVersion, sameVerificationFile } = await import(${JSON.stringify(import.meta.resolve("../../src/verification-runtime/execution/verification-launch"))});
const originalRead = fs.readSync;
fs.writeFileSync(file, "rules", {mode: 0o600});
fs.utimesSync(file, 4321, 4321);
const initial = fs.statSync(file, {bigint: true});
const baseline = verificationFileVersion(file);
let injections = 0;
let reads = 0;
const spy = spyOn(fs, "readSync").mockImplementation((...args) => {
  const count = originalRead(...args);
  if (count === 0) return count;
  reads++;
  if (injections && mutation !== "persistent") return count;
  injections++;
  if (mutation === "identity") {
    fs.writeFileSync(file + ".new", "rules", {mode: 0o600});
    fs.utimesSync(file + ".new", 4321, 4321);
    fs.renameSync(file + ".new", file);
  } else if (mutation === "bytes") {
    fs.writeFileSync(file, "RULES");
    fs.utimesSync(file, 4321, 4321);
  } else if (mutation === "error") {
    throw Error("injected read error");
  } else {
    const result = Bun.spawnSync(["/usr/bin/xattr", "-w", "com.forge.inspection", String(injections), file]);
    assert.equal(result.exitCode, 0, result.stderr.toString());
  }
  return count;
});
try {
  if (mutation === "ctime") {
    const stable = verificationFileVersion(file);
    assert.ok(sameVerificationFile(stable, baseline));
    assert.equal(stable.ctimeNs, String(fs.statSync(file, {bigint: true}).ctimeNs));
  } else {
    assert.throws(() => verificationFileVersion(file), mutation === "error" ? /injected read error/ : /changed during inspection/);
  }
} finally {
  spy.mockRestore();
}
assert.equal(injections, mutation === "persistent" ? 2 : 1);
assert.equal(reads, ["ctime", "bytes", "persistent"].includes(mutation) ? 2 : 1);
const after = fs.statSync(file, {bigint: true});
if (mutation !== "error") {
  for (const field of ["dev", "mode", "uid", "gid", "size", "mtimeNs"]) assert.equal(after[field], initial[field], field);
  assert.notEqual(after.ctimeNs, initial.ctimeNs);
}
if (mutation === "identity") assert.notEqual(after.ino, initial.ino);
else assert.equal(after.ino, initial.ino);
assert.equal(fs.readFileSync(file, "utf8"), mutation === "bytes" ? "RULES" : "rules");
`;

test.each(["ctime", "identity", "bytes", "persistent", "error"])(
  "T01/T02 verification rejects unproven inspection mutations and recovers only stable ctime changes (%s)",
  (mutation) => {
    const directory = mkdtempSync(join(tmpdir(), "forge-inspection-"));
    try {
      const result = Bun.spawnSync([process.execPath, "-e", probe, join(directory, "input"), mutation], {
        timeout: 10_000,
      });
      expect(result.exitCode, result.stderr.toString() + result.stdout.toString()).toBe(0);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  },
  15_000,
);
