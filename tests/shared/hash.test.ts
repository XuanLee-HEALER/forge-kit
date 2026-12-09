import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sha256File, sha256Hex } from "../../src/shared/hash";

const binary = new Uint8Array([0, 0xff, 0x80, 1, 10, 0]);
const binaryDigest = "06a2cd26a443b666e188cffca6c1904efbe4b885cae9f599fd295f1a4baff91f";

test("SHA-256 returns lowercase hexadecimal for empty, UTF-8 and binary inputs", () => {
  expect(sha256Hex("")).toBe("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
  expect(sha256Hex("你好，世界")).toBe("46932f1e6ea5216e77f58b1908d72ec9322ed129318c6d4bd4450b5eaab9d7e7");
  expect(sha256Hex(binary)).toBe(binaryDigest);
  expect(sha256Hex(new Uint8Array([9, ...binary, 9]).subarray(1, -1))).toBe(binaryDigest);
});

test("SHA-256 hashes original file bytes and reports unavailable reads", () => {
  const fixture = mkdtempSync(join(tmpdir(), "forge-hash-"));
  try {
    const file = join(fixture, "bytes.bin");
    writeFileSync(file, binary);
    expect(sha256File(file)).toBe(binaryDigest);
    expect(sha256File(file)).toBe(sha256Hex(binary));
    expect(sha256File(join(fixture, "missing"))).toBeNull();
    expect(sha256File(fixture)).toBeNull();
  } finally {
    rmSync(fixture, { recursive: true, force: true });
  }
});
