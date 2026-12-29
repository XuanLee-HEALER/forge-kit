import { expect, test } from "bun:test";
import { readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  sameVerificationFile,
  verificationFileVersion,
} from "../../src/verification-runtime/execution/verification-launch";
import { prepareFixture, verifyFail, verifyPass } from "./prepare-fixture";

const launcher = '#!/bin/sh\nexec "$@"\n';

test("T01 saves successful evidence after xattr-only changes to program and declared input", () => {
  const f = prepareFixture({ "rules.txt": "rules" });
  try {
    const program = join(f.s.bin, "witness-launcher");
    writeFileSync(program, launcher, { mode: 0o755 });
    const check = f.probe(
      "check",
      `
      const {statSync} = await import("node:fs");
      for (const file of [${JSON.stringify(program)}, join(checkout, "rules.txt")]) {
        const before = statSync(file, {bigint:true});
        const bytes = readFileSync(file);
        const result = Bun.spawnSync(["/usr/bin/xattr", "-w", "com.forge.fixture", "changed", file]);
        if (result.exitCode !== 0) throw Error(result.stderr.toString());
        const after = statSync(file, {bigint:true});
        for (const key of ["dev","ino","mode","uid","gid","size","mtimeNs"])
          if (before[key] !== after[key]) throw Error("unexpected mutation of " + key);
        if (before.ctimeNs === after.ctimeNs || !bytes.equals(readFileSync(file))) throw Error("invalid xattr fixture");
      }
    `,
      "null",
      "verify",
    );
    check.argv.unshift(program);
    check.inputs = ["rules.txt"];
    f.configure({ check }, { environment: "isolated" });
    f.open();
    verifyPass(f.verify());
    expect(f.steps()).toHaveLength(1);
    expect(f.receipts()).toHaveLength(1);
    expect(f.receipts()[0]).toMatchObject({
      status: "pass",
      meta: { stages: [{ stage: "check", exit_code: 0 }] },
    });
  } finally {
    f.s.cleanup();
  }
}, 30_000);

test.each([
  [
    "program",
    "inode",
    'const temp = file + ".new"; writeFileSync(temp, readFileSync(file), {mode:0o755}); renameSync(temp,file);',
  ],
  ["program", "mode", "chmodSync(file, 0o700);"],
  ["program", "size", 'appendFileSync(file, "# changed\\n");'],
  ["program", "mtime", "utimesSync(file, 1234, 1234);"],
  [
    "program",
    "content with restored mtime",
    'writeFileSync(file, readFileSync(file, "utf8").replace("exec", "exit")); utimesSync(file, 4321, 4321);',
  ],
  [
    "input",
    "inode",
    'const temp = file + ".new"; writeFileSync(temp, readFileSync(file)); renameSync(temp,file);',
  ],
  ["input", "mode", "chmodSync(file, 0o000);"],
  ["input", "size", 'appendFileSync(file, "more");'],
  ["input", "mtime", "utimesSync(file, 1234, 1234);"],
  ["input", "content", 'writeFileSync(file, "RULES");'],
  ["input", "missing", "rmSync(file);"],
] as const)(
  "T02 rejects saving after %s %s changes, then accepts stable rerun",
  (target, mutation, change) => {
    const f = prepareFixture({ "rules.txt": "rules" });
    try {
      const program = join(f.s.bin, "witness-launcher");
      const trigger = join(f.s.root, "change");
      writeFileSync(program, launcher, { mode: 0o755 });
      writeFileSync(trigger, "");
      utimesSync(program, 4321, 4321);
      const check = f.probe(
        "check",
        `
      const {renameSync, chmodSync, utimesSync} = await import("node:fs");
      if (existsSync(${JSON.stringify(trigger)})) {
        const file = ${target === "program" ? JSON.stringify(program) : 'join(checkout,"rules.txt")'};
        ${change}
      }
    `,
        "null",
        "verify",
      );
      check.argv.unshift(program);
      check.inputs = ["rules.txt"];
      f.configure({ check }, { environment: "isolated" });
      f.open();
      const before = statSync(program, { bigint: true });
      verifyFail(f.verify(), /changed|drift|cannot|verification file|input|program/i);
      expect(f.steps()).toHaveLength(1);
      if (target === "program" && mutation === "content with restored mtime") {
        const after = statSync(program, { bigint: true });
        for (const field of ["dev", "ino", "mode", "uid", "gid", "size", "mtimeNs"] as const)
          expect(after[field]).toBe(before[field]);
        expect(readFileSync(program, "utf8")).not.toBe(launcher);
      }
      expect(f.receipts().filter(({ status }) => status === "pass")).toEqual([]);
      rmSync(trigger);
      writeFileSync(program, launcher, { mode: 0o755 });
      verifyPass(f.verify());
      expect(f.receipts().at(-1)?.status).toBe("pass");
    } finally {
      f.s.cleanup();
    }
  },
  30_000,
);

test("T02 refuses partial-failure evidence when a declared input changes", () => {
  const f = prepareFixture({ "rules.txt": "rules" });
  try {
    const trigger = join(f.s.root, "partial-failure");
    writeFileSync(trigger, "");
    const a = f.probe("a", "", "null", "verify");
    a.inputs = ["rules.txt"];
    const b = f.probe(
      "b",
      `if (existsSync(${JSON.stringify(trigger)})) { writeFileSync(join(checkout,"rules.txt"),"RULES"); process.exit(17); }`,
      "null",
      "verify",
    );
    f.configure({ a, b }, { environment: "isolated" });
    f.open();
    verifyFail(f.verify(), /changed|drift|cannot|input/i);
    expect(f.steps().map(({ id }) => id)).toEqual(["a", "b"]);
    for (const receipt of f.receipts()) {
      expect(receipt.status).toBe("fail");
      expect(receipt.meta.failed_phase).toBeDefined();
    }
    rmSync(trigger);
    verifyPass(f.verify());
    expect(f.steps().map(({ id }) => id)).toEqual(["a", "b", "a", "b"]);
    expect(f.receipts().at(-1)?.status).toBe("pass");
  } finally {
    f.s.cleanup();
  }
}, 30_000);

test("T02 stable identity and digest reject owner, group, device and nanosecond timestamp differences", () => {
  const f = prepareFixture();
  try {
    const file = join(f.s.bin, "witness-launcher");
    writeFileSync(file, launcher, { mode: 0o755 });
    const stat = statSync(file, { bigint: true });
    const original = verificationFileVersion(file);
    const attributes = [stat.dev, stat.ino, stat.mode, stat.uid, stat.gid, stat.size, stat.mtimeNs];
    expect(original.version).toBe(attributes.join(":"));
    for (const index of [0, 3, 4, 6]) {
      const changed = [...attributes];
      changed[index] += 1n;
      expect(sameVerificationFile(original, { ...original, version: changed.join(":") })).toBe(false);
    }
    expect(sameVerificationFile(original, { ...original, sha256: "0".repeat(64) })).toBe(false);
    expect(sameVerificationFile(original, { ...original, ctimeNs: String(stat.ctimeNs + 1n) })).toBe(true);
  } finally {
    f.s.cleanup();
  }
}, 30_000);
