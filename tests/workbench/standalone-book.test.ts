import { expect, test } from "bun:test";
import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from "node:fs";
import { delimiter, dirname, join } from "node:path";
import { testDocsTool } from "../helpers/docs-build";
import { kit, sandbox } from "../helpers/sandbox";
import { entries, sha256 } from "../portable/fixture";

function bookFixture() {
  const s = sandbox();
  mkdirSync(join(s.work, "docs"));
  for (const part of [
    "package.json",
    "justfile",
    "scripts",
    "src",
    "docs/book.toml",
    "docs/src",
    "docs/mermaid.min.js",
    "docs/mermaid-init.js",
  ]) {
    cpSync(join(kit, part), join(s.work, part), {
      recursive: true,
    });
  }
  const mdbook = testDocsTool("mdbook");
  const mermaid = testDocsTool("mdbook-mermaid");
  s.env.PATH = [s.bin, dirname(mdbook), dirname(mermaid), s.env.PATH].join(delimiter);
  return {
    ...s,
    mdbook,
    docs: join(s.work, "docs"),
    book: join(s.work, "docs/book"),
    manifest: join(s.work, "docs/.book-output.json"),
  };
}

function snapshot(root: string) {
  return entries(root).map((path) => {
    const file = join(root, path);
    return [path, lstatSync(file).isDirectory() ? "directory" : sha256(file)];
  });
}

function legacyBackup(s: ReturnType<typeof bookFixture>) {
  const backups = readdirSync(s.docs)
    .map((name) => join(s.docs, name, "book"))
    .filter((path) => existsSync(join(path, "operator.txt")));
  expect(backups).toHaveLength(1);
  return backups[0];
}

test("B4 an old standalone Book can be built repeatedly and cleaned without losing files", () => {
  const s = bookFixture();
  try {
    s.ok([s.mdbook, "build", "docs"]);
    expect(existsSync(s.manifest)).toBe(false);
    writeFileSync(join(s.book, "operator.txt"), "preserve old Book data");
    const before = snapshot(s.book);
    s.ok(["bun", "run", "docs:build"]);
    expect(existsSync(s.manifest)).toBe(true);
    expect(readFileSync(join(s.book, "index.html"), "utf8")).toContain("ForgeKit：AI 时代的确定性开发工作流");
    const backup = legacyBackup(s);
    expect(snapshot(backup)).toEqual(before);
    const managed = snapshot(s.book);
    const manifest = readFileSync(s.manifest, "utf8");
    s.ok(["bun", "run", "docs:build"]);
    expect(snapshot(s.book)).toEqual(managed);
    expect(readFileSync(s.manifest, "utf8")).toBe(manifest);
    expect(legacyBackup(s)).toBe(backup);
    expect(snapshot(backup)).toEqual(before);
    s.ok(["bun", "scripts/clean.ts"]);
    expect(existsSync(s.book)).toBe(false);
    expect(existsSync(s.manifest)).toBe(false);
    expect(snapshot(backup)).toEqual(before);

    // A user may clean a legacy checkout directly, without an intermediate managed build.
    s.ok([s.mdbook, "build", "docs"]);
    writeFileSync(join(s.book, "legacy-clean.txt"), "preserve before clean");
    const old = snapshot(s.book);
    s.ok(["bun", "scripts/clean.ts"]);
    expect(existsSync(s.book)).toBe(false);
    const cleanBackup = readdirSync(s.docs)
      .map((name) => join(s.docs, name, "book"))
      .find((path) => existsSync(join(path, "legacy-clean.txt")));
    expect(cleanBackup).toBeDefined();
    expect(snapshot(cleanBackup!)).toEqual(old);
    expect(snapshot(backup)).toEqual(before);
  } finally {
    s.cleanup();
  }
}, 60_000);

test("B4 docs:build forwards explicit destination, help and invalid arguments", () => {
  const s = bookFixture();
  try {
    const custom = join(s.root, "custom book");
    s.ok(["bun", "run", "docs:build", "--dest-dir", custom]);
    expect(readFileSync(join(custom, "index.html"), "utf8")).toContain("ForgeKit：AI 时代的确定性开发工作流");
    expect(existsSync(s.book)).toBe(false);
    expect(existsSync(s.manifest)).toBe(false);
    const built = snapshot(custom);
    const help = s.ok(["bun", "run", "docs:build", "--help"]);
    expect(help).toContain("Usage: mdbook build");
    expect(help).toContain("--dest-dir");
    const direct = s.run([s.mdbook, "build", "docs", "--no-such-option"]);
    const invalid = s.run(["bun", "run", "docs:build", "--no-such-option"]);
    expect(direct.code).not.toBe(0);
    expect(invalid.code).toBe(direct.code);
    expect(invalid.err).toContain("--no-such-option");
    expect(existsSync(s.book)).toBe(false);
    expect(existsSync(s.manifest)).toBe(false);
    expect(snapshot(custom)).toEqual(built);
  } finally {
    s.cleanup();
  }
}, 60_000);

test("B4 a preview session can be followed by repeated managed Book builds", async () => {
  const s = bookFixture();
  const reserved = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() });
  const port = reserved.port;
  await reserved.stop(true);
  const pidFile = join(s.root, "preview-pid");
  const tool = join(s.bin, "mdbook");
  // Retain a real mdBook preview while suppressing browser launch in the test sandbox.
  const preview = `#!/bin/sh
if [ "$1" = serve ]; then
  [ "$3" = --open ] || exit 91
  printf '%s' "$$" > "$PREVIEW_PID"
  exec "$REAL_MDBOOK" serve "$2" --hostname 127.0.0.1 --port "$PREVIEW_PORT"
fi
exec "$REAL_MDBOOK" "$@"
`;
  writeFileSync(tool, preview);
  chmodSync(tool, 0o755);
  Object.assign(s.env, { REAL_MDBOOK: s.mdbook, PREVIEW_PID: pidFile, PREVIEW_PORT: String(port) });
  const child = Bun.spawn([process.execPath, "run", "docs:serve"], {
    cwd: s.work,
    env: s.env,
    stdout: "ignore",
    stderr: "ignore",
  });
  const stop = async () => {
    if (existsSync(pidFile)) {
      const pid = Number(readFileSync(pidFile, "utf8"));
      try {
        process.kill(pid, "SIGTERM");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
      }
    }
    await child.exited;
  };
  try {
    const deadline = performance.now() + 15_000;
    let page = "";
    while (!page && child.exitCode === null && performance.now() < deadline) {
      try {
        const response = await fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(500) });
        if (response.ok) page = await response.text();
      } catch {
        // The preview is still starting.
      }
      if (!page) await Bun.sleep(50);
    }
    expect(page).toContain("ForgeKit：AI 时代的确定性开发工作流");
    expect(existsSync(s.book)).toBe(false);
    expect(existsSync(s.manifest)).toBe(false);
    await stop();
    s.ok(["bun", "run", "docs:build"]);
    expect(existsSync(s.manifest)).toBe(true);
    const before = snapshot(s.book);
    s.ok(["bun", "run", "docs:build"]);
    expect(snapshot(s.book)).toEqual(before);
  } finally {
    if (child.exitCode === null) {
      if (!existsSync(pidFile)) child.kill();
      await stop();
    }
    s.cleanup();
  }
}, 60_000);
