import { createHash } from "node:crypto";
import { lstatSync, readdirSync, readFileSync, rmdirSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { backupLegacyBook, docsManifestName, inspectDocsOutput, inspectStandaloneBook } from "./build-docs";
import { inspectBuildOutput } from "./build-ui";

type Entries = Map<string, "file" | "directory">;

function unknown(path: string): never {
  throw new Error("Unexpected build output. Inspect before cleaning: " + path);
}

/** Enumerate only the explicitly recognized distribution outputs, in deletion order. */
function distributionEntries(dist: string): Entries {
  const entries: Entries = new Map();
  if (!lstatSync(dist, { throwIfNoEntry: false })) return entries;
  const legacyJavaScript = inspectBuildOutput(dist, false);
  if (legacyJavaScript.length) unknown(legacyJavaScript[0]);
  const book = inspectDocsOutput(dist);
  if (book) {
    for (const [path, type] of book) entries.set(join(dist, "docs", path), type);
    entries.set(join(dist, "docs"), "directory");
    entries.set(join(dist, docsManifestName), "file");
  }
  const ui = join(dist, "ui");
  if (lstatSync(ui, { throwIfNoEntry: false })) {
    for (const name of ["index.html", "app.js", "app.css"]) {
      const path = join(ui, name);
      if (lstatSync(path, { throwIfNoEntry: false })) entries.set(path, "file");
    }
    entries.set(ui, "directory");
  }
  for (const name of ["cli.js", "ui-server.js"]) {
    const path = join(dist, name);
    if (lstatSync(path, { throwIfNoEntry: false })) entries.set(path, "file");
  }
  entries.set(dist, "directory");
  return entries;
}

/** Recognize published release files by the packager's archive/checksum pairs and installer. */
function releaseEntries(root: string): Entries {
  const output = join(root, "dist-release");
  const entries: Entries = new Map();
  const status = lstatSync(output, { throwIfNoEntry: false });
  if (!status) return entries;
  if (!status.isDirectory()) unknown(output);
  const names = readdirSync(output);
  if (names.length) {
    const archives = names.filter((name) =>
      /^forge-kit-v(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)-darwin\.tar\.gz$/.test(name),
    );
    const expected = new Set([
      "install.sh",
      "SHA256SUMS.txt",
      ...archives.flatMap((name) => [name, name + ".sha256"]),
    ]);
    for (const name of names) {
      const path = join(output, name);
      if (!expected.has(name) || !lstatSync(path).isFile()) unknown(path);
    }
    if (!archives.length || expected.size !== names.length) unknown(output);
    const checksums = new Set<string>();
    for (const archive of archives) {
      const digest = createHash("sha256")
        .update(readFileSync(join(output, archive)))
        .digest("hex");
      const checksum = `${digest}  ${archive}\n`;
      const path = join(output, archive + ".sha256");
      if (readFileSync(path, "utf8") !== checksum) unknown(path);
      checksums.add(checksum);
    }
    const summary = join(output, "SHA256SUMS.txt");
    if (!checksums.has(readFileSync(summary, "utf8"))) unknown(summary);
    const installer = join(output, "install.sh");
    if (!readFileSync(installer).equals(readFileSync(join(root, "scripts", "install.sh"))))
      unknown(installer);
    for (const name of names) entries.set(join(output, name), "file");
  }
  entries.set(output, "directory");
  return entries;
}

/** Preflight every output tree before deleting any entries; never recursively remove unknown files. */
function clean(root: string): void {
  const standalone = inspectStandaloneBook(root);
  const entries = [distributionEntries(join(root, "dist")), releaseEntries(root), standalone.entries];
  if (standalone.legacy) backupLegacyBook(standalone.legacy);
  for (const tree of entries) {
    for (const [path, type] of tree) {
      if (type === "directory") rmdirSync(path);
      else unlinkSync(path);
    }
  }
}

try {
  clean(join(import.meta.dir, ".."));
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
