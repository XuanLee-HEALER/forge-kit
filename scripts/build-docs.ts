import {
  lstatSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { delimiter, join, resolve, win32 } from "node:path";
import { withBoundRegularFile } from "../src/shared/fs-safe";

export const docsManifestName = ".docs-output.json";
const manifestVersion = 1;
const maxDepth = 32;
type EntryType = "file" | "directory";

function unexpectedOutput(path: string): Error {
  return new Error("Unexpected build output. Inspect before rebuilding: " + path);
}

/** Match the document route's depth and use slash-separated relative paths in the manifest. */
function isOutputPath(path: string): boolean {
  if (win32.isAbsolute(path) || /^[A-Za-z]:/.test(path) || path.includes("\\") || path.includes("\0"))
    return false;
  const segments = path.split("/");
  return segments.length <= maxDepth && segments.every((part) => part && part !== "." && part !== "..");
}

/** Check types before descending into directories. Return children before parents for cleanup. */
function inspectTree(root: string, owned?: ReadonlyMap<string, EntryType>): Map<string, EntryType> {
  if (!lstatSync(root, { throwIfNoEntry: false })?.isDirectory()) throw unexpectedOutput(root);
  const entries = new Map<string, EntryType>();
  function visit(directory: string, parent: string): void {
    for (const name of readdirSync(directory).sort()) {
      const path = join(directory, name);
      const relative = parent ? `${parent}/${name}` : name;
      const status = lstatSync(path);
      const type = status.isDirectory() ? "directory" : status.isFile() ? "file" : null;
      if (!type || !isOutputPath(relative) || (owned && owned.get(relative) !== type))
        throw unexpectedOutput(path);
      if (type === "directory") visit(path, relative);
      entries.set(relative, type);
    }
  }
  visit(root, "");
  return entries;
}

/** Treat a malformed or incompatible manifest as unknown output. */
function readManifest(path: string, status: { dev: number; ino: number }): Map<string, EntryType> {
  const error = unexpectedOutput(path);
  const contents = withBoundRegularFile(path, status, (fd) => readFileSync(fd, "utf8"), error.message);
  let manifest: { version?: unknown; entries?: unknown } | null;
  try {
    manifest = JSON.parse(contents);
  } catch {
    throw error;
  }
  if (
    !manifest ||
    manifest.version !== manifestVersion ||
    !Array.isArray(manifest.entries) ||
    Object.keys(manifest).length !== 2
  )
    throw error;

  const entries = new Map<string, EntryType>();
  for (const entry of manifest.entries) {
    if (
      !entry ||
      typeof entry.path !== "string" ||
      !isOutputPath(entry.path) ||
      (entry.type !== "file" && entry.type !== "directory") ||
      Object.keys(entry).length !== 2 ||
      entries.has(entry.path)
    )
      throw error;
    entries.set(entry.path, entry.type);
  }
  if (entries.get("index.html") !== "file") throw error;
  for (const path of entries.keys()) {
    const separator = path.lastIndexOf("/");
    if (separator >= 0 && entries.get(path.slice(0, separator)) !== "directory") throw error;
  }
  return entries;
}

/** Require a paired book and manifest. Missing owned entries may be rebuilt. */
export function inspectDocsOutput(dist: string): Map<string, EntryType> | undefined {
  if (!lstatSync(dist).isDirectory()) throw unexpectedOutput(dist);
  const book = join(dist, "docs");
  const manifest = join(dist, docsManifestName);
  const rootStatus = lstatSync(book, { throwIfNoEntry: false });
  const manifestStatus = lstatSync(manifest, { throwIfNoEntry: false });
  if (!rootStatus && !manifestStatus) return undefined;
  if (!rootStatus?.isDirectory()) throw unexpectedOutput(book);
  if (!manifestStatus?.isFile()) throw unexpectedOutput(manifest);
  return inspectTree(book, readManifest(manifest, manifestStatus));
}

/** Discover both build tools using the same search path passed to the preprocessor. */
function docsBuildTools(): { mdbook: string; path: string } {
  const search = process.env.PATH?.split(delimiter).map((entry) => resolve(entry)) ?? [];
  const cargoHome = process.env.CARGO_HOME;
  if (cargoHome) search.push(resolve(cargoHome, "bin"));
  search.push(join(homedir(), ".cargo", "bin"));
  const path = search.join(delimiter);
  const mdbook = Bun.which("mdbook", { PATH: path });
  const mermaid = Bun.which("mdbook-mermaid", { PATH: path });
  const hint = " Add the tool to PATH or install it in $CARGO_HOME/bin or ~/.cargo/bin.";
  if (!mdbook) throw new Error("Missing build tool: mdbook." + hint);
  if (!mermaid) throw new Error("Missing build tool: mdbook-mermaid." + hint);
  return { mdbook, path };
}

/** Publish the validated book, then remove only known old entries from private staging. */
function publishDocs(dist: string, staging: string): void {
  const book = join(dist, "docs");
  const previous = join(staging, "previous");
  const owned = inspectDocsOutput(dist);
  if (owned) renameSync(book, previous);
  renameSync(join(staging, "docs"), book);
  renameSync(join(staging, docsManifestName), join(dist, docsManifestName));
  if (owned) {
    for (const [relative, type] of inspectTree(previous, owned)) {
      const path = join(previous, relative);
      if (type === "directory") rmdirSync(path);
      else unlinkSync(path);
    }
    rmdirSync(previous);
  }
}

/** Build the book beside its destination so publication can use same-filesystem renames. */
export async function buildDocs(root: string, dist: string): Promise<void> {
  const { mdbook, path } = docsBuildTools();
  const staging = mkdtempSync(join(dist, ".docs-build-"));
  const book = join(staging, "docs");
  const manifest = join(staging, docsManifestName);
  try {
    const child = Bun.spawn([mdbook, "build", join(root, "docs"), "--dest-dir", book], {
      env: { ...process.env, PATH: path },
      stdout: "inherit",
      stderr: "inherit",
    });
    if ((await child.exited) !== 0) throw new Error("mdbook build failed");
    const entries = inspectTree(book);
    if (entries.get("index.html") !== "file") throw unexpectedOutput(join(book, "index.html"));

    // mdBook's 404 fallback sets a site-wide base URL. Here it is served as an ordinary page at /docs/404.html.
    if (entries.get("404.html") === "file") {
      const fallback = join(book, "404.html");
      const html = readFileSync(fallback, "utf8");
      writeFileSync(fallback, html.replace(/^\s*<base href="\/">\r?\n/m, ""));
    }

    const recorded = Array.from(entries, ([path, type]) => ({ path, type }));
    writeFileSync(manifest, JSON.stringify({ version: manifestVersion, entries: recorded }) + "\n", {
      flag: "wx",
    });
    publishDocs(dist, staging);
  } finally {
    // Only discard the candidate generated by this call. Preserve any old book left after a failed switch.
    rmSync(book, { recursive: true, force: true });
    rmSync(manifest, { force: true });
    if (!lstatSync(join(staging, "previous"), { throwIfNoEntry: false })) rmdirSync(staging);
  }
}
