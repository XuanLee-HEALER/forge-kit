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
import { homedir, tmpdir } from "node:os";
import { delimiter, join, resolve, win32 } from "node:path";
import { withBoundRegularFile } from "../src/shared/fs-safe";

export const docsManifestName = ".docs-output.json";
const standaloneManifestName = ".book-output.json";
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
  return inspectBookOutput(dist, "docs", docsManifestName);
}

/** Standalone and bundled books have distinct sibling manifests. */
function inspectBookOutput(
  parent: string,
  bookName: string,
  manifestName: string,
): Map<string, EntryType> | undefined {
  if (!lstatSync(parent).isDirectory()) throw unexpectedOutput(parent);
  const book = join(parent, bookName);
  const manifest = join(parent, manifestName);
  const rootStatus = lstatSync(book, { throwIfNoEntry: false });
  const manifestStatus = lstatSync(manifest, { throwIfNoEntry: false });
  if (!rootStatus && !manifestStatus) return undefined;
  if (!rootStatus?.isDirectory()) throw unexpectedOutput(book);
  if (bookName === "book" && !manifestStatus) {
    if (readdirSync(book).length === 0) return new Map();
    throw new Error(
      `Unexpected build output without ownership manifest: ${book}. Move the existing book to a backup outside docs before rebuilding or cleaning.`,
    );
  }
  if (!manifestStatus?.isFile()) throw unexpectedOutput(manifest);
  return inspectTree(book, readManifest(manifest, manifestStatus));
}

/** Recognize old mdBook output without guessing ownership of individual files. */
function inspectLegacyBook(parent: string): string | undefined {
  if (!lstatSync(parent).isDirectory()) throw unexpectedOutput(parent);
  const book = join(parent, "book");
  const status = lstatSync(book, { throwIfNoEntry: false });
  if (!status || lstatSync(join(parent, standaloneManifestName), { throwIfNoEntry: false })) return undefined;
  if (!status.isDirectory()) throw unexpectedOutput(book);
  const entries = inspectTree(book);
  if (!entries.size) return undefined;
  if (entries.get("index.html") !== "file") throw unexpectedOutput(book);
  return book;
}

/** Keep every legacy file intact in a uniquely named sibling before replacing the old output. */
export function backupLegacyBook(book: string): void {
  const backup = mkdtempSync(join(book, "..", ".book-backup-"));
  const saved = join(backup, "book");
  renameSync(book, saved);
  console.error(`Preserved existing unmanifested book at ${saved}`);
}

/** Discover both build tools using the same search path passed to the preprocessor. */
function docsBuildTools(requireMermaid = true): { mdbook: string; path: string } {
  const search = process.env.PATH?.split(delimiter).map((entry) => resolve(entry)) ?? [];
  const cargoHome = process.env.CARGO_HOME;
  if (cargoHome) search.push(resolve(cargoHome, "bin"));
  search.push(join(homedir(), ".cargo", "bin"));
  const path = search.join(delimiter);
  const mdbook = Bun.which("mdbook", { PATH: path });
  const mermaid = Bun.which("mdbook-mermaid", { PATH: path });
  const hint = " Add the tool to PATH or install it in $CARGO_HOME/bin or ~/.cargo/bin.";
  if (!mdbook) throw new Error("Missing build tool: mdbook." + hint);
  if (requireMermaid && !mermaid) throw new Error("Missing build tool: mdbook-mermaid." + hint);
  return { mdbook, path };
}

function writeManifest(path: string, entries: ReadonlyMap<string, EntryType>, flag: "w" | "wx"): void {
  const recorded = Array.from(entries, ([path, type]) => ({ path, type }));
  writeFileSync(path, JSON.stringify({ version: manifestVersion, entries: recorded }) + "\n", { flag });
}

/** Publish the validated book, then remove only known old entries from private staging. */
function publishDocs(dist: string, staging: string, bookName: string, manifestName: string): void {
  const book = join(dist, bookName);
  const previous = join(staging, "previous");
  const legacy = bookName === "book" && inspectLegacyBook(dist);
  if (legacy) backupLegacyBook(legacy);
  const owned = inspectBookOutput(dist, bookName, manifestName);
  if (owned) renameSync(book, previous);
  renameSync(join(staging, bookName), book);
  renameSync(join(staging, manifestName), join(dist, manifestName));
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
  await buildBook(root, dist, "docs", docsManifestName);
}

/** Validate the standalone parent and book before building or cleaning. */
export function inspectStandaloneBook(root: string): { entries: Map<string, EntryType>; legacy?: string } {
  const parent = join(root, "docs");
  const entries = new Map<string, EntryType>();
  if (!lstatSync(parent, { throwIfNoEntry: false })) return { entries };
  const legacy = inspectLegacyBook(parent);
  if (legacy) return { entries, legacy };
  const owned = inspectBookOutput(parent, "book", standaloneManifestName);
  if (owned) {
    for (const [path, type] of owned) entries.set(join(parent, "book", path), type);
    entries.set(join(parent, "book"), "directory");
    const manifest = join(parent, standaloneManifestName);
    if (lstatSync(manifest, { throwIfNoEntry: false })) entries.set(manifest, "file");
  }
  return { entries };
}

async function buildBook(root: string, dist: string, bookName: string, manifestName: string): Promise<void> {
  if (bookName !== "book" || !inspectLegacyBook(dist)) inspectBookOutput(dist, bookName, manifestName);
  const { mdbook, path } = docsBuildTools();
  const staging = mkdtempSync(join(dist, ".docs-build-"));
  const book = join(staging, bookName);
  const manifest = join(staging, manifestName);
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
    if (bookName === "docs" && entries.get("404.html") === "file") {
      const fallback = join(book, "404.html");
      const html = readFileSync(fallback, "utf8");
      writeFileSync(fallback, html.replace(/^\s*<base href="\/">\r?\n/m, ""));
    }

    writeManifest(manifest, entries, "wx");
    publishDocs(dist, staging, bookName, manifestName);
  } finally {
    // Only discard the candidate generated by this call. Preserve any old book left after a failed switch.
    rmSync(book, { recursive: true, force: true });
    rmSync(manifest, { force: true });
    if (!lstatSync(join(staging, "previous"), { throwIfNoEntry: false })) rmdirSync(staging);
  }
}

/** Delegate non-default invocations to mdBook's own parser and return its precise exit status. */
async function runStandaloneCommand(root: string, command: "build" | "serve", args: string[]): Promise<void> {
  const { mdbook, path } = docsBuildTools(false);
  const preview = command === "serve";
  const output =
    preview && !process.env.MDBOOK_BUILD__BUILD_DIR
      ? mkdtempSync(join(tmpdir(), "forge-book-preview-"))
      : undefined;
  const docs = join(root, "docs");
  // Native --open must use the final location so the opened file remains accessible.
  const opensDefaultBook =
    !preview &&
    args.length === 1 &&
    ["--open", "-o"].includes(args[0]) &&
    !process.env.MDBOOK_BUILD__BUILD_DIR;
  if (opensDefaultBook) {
    const { legacy } = inspectStandaloneBook(root);
    if (legacy) backupLegacyBook(legacy);
  }
  try {
    const child = Bun.spawn([mdbook, command, docs, ...(preview ? ["--open"] : []), ...args], {
      env: { ...process.env, PATH: path, ...(output ? { MDBOOK_BUILD__BUILD_DIR: output } : {}) },
      stdout: "inherit",
      stderr: "inherit",
    });
    const interrupt = () => child.kill("SIGINT");
    const terminate = () => child.kill("SIGTERM");
    if (preview) {
      process.on("SIGINT", interrupt);
      process.on("SIGTERM", terminate);
    }
    try {
      process.exitCode = await child.exited;
      if (process.exitCode === 0 && opensDefaultBook) {
        const entries = inspectTree(join(docs, "book"));
        if (entries.get("index.html") !== "file") throw unexpectedOutput(join(docs, "book", "index.html"));
        writeManifest(join(docs, standaloneManifestName), entries, "w");
      }
    } finally {
      if (preview) {
        process.off("SIGINT", interrupt);
        process.off("SIGTERM", terminate);
      }
    }
  } finally {
    if (output) rmSync(output, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const root = join(import.meta.dir, "..");
  const [command, ...args] = process.argv.slice(2);
  if (command === "serve" || (command === "build" && (args.length || process.env.MDBOOK_BUILD__BUILD_DIR)))
    await runStandaloneCommand(root, command, args);
  else if (command && command !== "build") await runStandaloneCommand(root, "build", [command, ...args]);
  else await buildBook(root, join(root, "docs"), "book", standaloneManifestName);
}
