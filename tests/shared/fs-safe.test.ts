import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import {
  closeSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  atomicWriteFile,
  isPathWithin,
  realpathWithin,
  samePhysicalFile,
  withBoundRegularFile,
} from "../../src/shared/fs-safe";

let fixture: string;
let root: string;

beforeEach(() => {
  fixture = realpathSync(mkdtempSync(join(tmpdir(), "forge-fs-safe-")));
  root = join(fixture, "root");
  mkdirSync(root);
});

afterEach(() => rmSync(fixture, { recursive: true, force: true }));

test("resolved paths include the root and its descendants and exclude similarly named siblings", () => {
  const nested = join(root, "nested");
  const local = join(nested, "rules.md");
  const localAlias = join(root, "local.md");
  const rootAlias = join(fixture, "root-alias");
  const sibling = join(fixture, "root-sibling");
  const foreign = join(sibling, "rules.md");
  const foreignAlias = join(root, "foreign.md");
  mkdirSync(nested);
  mkdirSync(sibling);
  writeFileSync(local, "local");
  writeFileSync(foreign, "foreign");
  symlinkSync(local, localAlias);
  symlinkSync(root, rootAlias);
  symlinkSync(foreign, foreignAlias);

  expect(isPathWithin(root, root)).toBe(true);
  expect(isPathWithin(root, local)).toBe(true);
  expect(isPathWithin(root, foreign)).toBe(false);
  expect(realpathWithin(root, root)).toBe(root);
  expect(realpathWithin(root, local)).toBe(local);
  expect(realpathWithin(root, localAlias)).toBe(local);
  expect(realpathWithin(rootAlias, join(rootAlias, "nested", "rules.md"))).toBe(local);
  expect(realpathWithin(root, foreign)).toBeNull();
  expect(realpathWithin(root, foreignAlias)).toBeNull();
  expect(() => realpathWithin(root, join(root, "missing"))).toThrow();
});

test("bound reads require both identity fields and a regular file", () => {
  const path = join(root, "rules.md");
  writeFileSync(path, "expected bytes\n");
  const expected = lstatSync(path, { bigint: true });

  const result = withBoundRegularFile(path, expected, (fd) => {
    const { dev, ino } = fstatSync(fd, { bigint: true });
    expect({ dev, ino }).toEqual({ dev: expected.dev, ino: expected.ino });
    return { fd, contents: readFileSync(fd, "utf8") };
  });
  expect(result.contents).toBe("expected bytes\n");
  expect(() => fstatSync(result.fd)).toThrow(expect.objectContaining({ code: "EBADF" }));

  const read = mock(() => undefined);
  for (const identity of [
    { dev: expected.dev + 1n, ino: expected.ino },
    { dev: expected.dev, ino: expected.ino + 1n },
  ]) {
    expect(() => withBoundRegularFile(path, identity, read)).toThrow();
  }
  expect(() => withBoundRegularFile(root, lstatSync(root), read)).toThrow();
  expect(() => withBoundRegularFile(join(root, "missing"), expected, read)).toThrow();
  expect(read).not.toHaveBeenCalled();
});

test("bound reads close the descriptor when the reader throws", () => {
  const path = join(root, "rules.md");
  writeFileSync(path, "bytes");
  const error = new Error("reader failed");
  let opened = -1;
  expect(() =>
    withBoundRegularFile(path, lstatSync(path), (fd) => {
      opened = fd;
      throw error;
    }),
  ).toThrow(error);
  expect(opened).toBeGreaterThanOrEqual(0);
  expect(() => fstatSync(opened)).toThrow(expect.objectContaining({ code: "EBADF" }));
});

test("atomic writes publish complete bytes by replacing the target", () => {
  const path = join(root, "data");
  const replacement = Buffer.from([0, 255, 4, 10]);
  writeFileSync(path, "original");
  const previous = openSync(path, "r");
  try {
    atomicWriteFile(path, replacement);
    expect(readFileSync(path)).toEqual(replacement);
    expect(readFileSync(previous, "utf8")).toBe("original");
    expect(readdirSync(root)).toEqual(["data"]);
  } finally {
    closeSync(previous);
  }
});

test("atomic writes preserve existing contents and clean the temporary file on replacement failure", () => {
  const path = join(root, "data");
  mkdirSync(path);
  writeFileSync(join(path, "original"), "original bytes");

  expect(() => atomicWriteFile(path, "replacement")).toThrow();
  expect(readFileSync(join(path, "original"), "utf8")).toBe("original bytes");
  expect(readdirSync(path)).toEqual(["original"]);
  expect(readdirSync(root)).toEqual(["data"]);
});

test("atomic writes leave the target and a colliding temporary path intact", () => {
  const path = join(root, "data");
  const temporaryPath = join(root, "data.tmp");
  writeFileSync(path, "old bytes");
  writeFileSync(temporaryPath, "other writer's bytes");

  expect(() => atomicWriteFile(path, "replacement", { temporaryPath })).toThrow();
  expect(readFileSync(path, "utf8")).toBe("old bytes");
  expect(readFileSync(temporaryPath, "utf8")).toBe("other writer's bytes");
  expect(readdirSync(root).sort()).toEqual(["data", "data.tmp"]);
});

test("S3-03 physical file identity preserves both bigint fields at full precision", () => {
  const identity = { dev: 1n << 60n, ino: 1n << 62n };
  expect(samePhysicalFile(identity, { ...identity })).toBe(true);
  expect(samePhysicalFile(identity, { ...identity, dev: identity.dev + 1n })).toBe(false);
  expect(samePhysicalFile(identity, { ...identity, ino: identity.ino + 1n })).toBe(false);
});
