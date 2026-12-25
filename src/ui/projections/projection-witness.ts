import {
  accessSync,
  type BigIntStats,
  constants,
  lstatSync,
  readdirSync,
  readFileSync,
  realpathSync,
} from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { physicalFileIdentity, withBoundRegularFile } from "../../shared/fs-safe";
import { createSha256, sha256Hex } from "../../shared/hash";
import { type ReadKind, withReadObserver } from "../../shared/read-observer";
import { missingPath } from "./ledger-reader";

type Program = readonly [string, { cwd?: string; PATH?: string }, string | null];
type FileInput = readonly [string, ReadKind | "git-tree", string];
type Witness = {
  env: string;
  files: FileInput[];
  programs: Program[];
};
const maximumInputs = 24000;
const maximumContent = 8 * 1024 * 1024;

function identity(stat: BigIntStats) {
  return [...physicalFileIdentity(stat), stat.mode].join(":");
}

function revision(stat: BigIntStats) {
  return [identity(stat), stat.size, stat.mtimeNs, stat.ctimeNs].join(":");
}

function absentParent(path: string): string {
  for (let parent = dirname(path); ; parent = dirname(parent)) {
    try {
      const real = realpathSync.native(parent);
      return JSON.stringify([parent, real, identity(lstatSync(real, { bigint: true }))]);
    } catch (error) {
      if (!missingPath(error) || parent === dirname(parent)) throw error;
    }
  }
}

/** Fingerprint metadata trees before Git uses them, including every existing object's identity. */
function gitTree(path: string): string {
  const digest = createSha256();
  let inputs = 0;
  function walk(current: string) {
    if (++inputs > maximumInputs) throw new Error("Git witness budget exceeded");
    const stat = lstatSync(current, { bigint: true });
    if (stat.isSymbolicLink() || (!stat.isDirectory() && !stat.isFile())) throw new Error("Unsafe Git input");
    digest.update(JSON.stringify([current, revision(stat)]));
    if (stat.isDirectory()) {
      for (const name of readdirSync(current).sort()) walk(join(current, name));
    }
  }
  walk(path);
  return digest.digest("hex");
}

/** Identify the spelling, physical target and version of an actual projection input. */
function fingerprint(path: string, kind: FileInput[1]): string {
  let lexical: BigIntStats | undefined;
  let real: string;
  try {
    lexical = lstatSync(path, { bigint: true });
    real = realpathSync.native(path);
  } catch (error) {
    if (!missingPath(error)) throw error;
    return JSON.stringify([lexical && revision(lexical), absentParent(path)]);
  }
  // A bound Git read never authorizes following a replacement symbolic link for its witness.
  if (kind === "bound-content" && path !== real) throw new Error("Bound input changed during inspection");
  const stat = path === real ? lexical : lstatSync(real, { bigint: true });
  const version = kind === "entry" && stat.isDirectory() ? identity(stat) : revision(stat);
  let digest: string | undefined;
  if (kind === "git-tree") {
    if (path !== real || !stat.isDirectory()) throw new Error("Unsafe Git directory");
    digest = gitTree(path);
  } else if (kind === "bound-content" || (kind === "content" && !stat.isDirectory())) {
    if (!stat.isFile() || stat.size > BigInt(maximumContent) || !(stat.mode & 0o444n))
      throw new Error("Input cannot be fingerprinted");
    digest = withBoundRegularFile(real, stat, (fd) => sha256Hex(readFileSync(fd)));
  } else if (kind === "executable") {
    if (!stat.isFile() || !(stat.mode & 0o111n) || !(stat.mode & 0o444n))
      throw new Error("Executable cannot be fingerprinted");
    withBoundRegularFile(real, stat, (_fd, opened) => {
      accessSync(real, constants.X_OK);
      if (revision(opened) !== version) throw new Error("Executable changed during inspection");
    });
  } else if (kind === "directory" && stat.isDirectory()) {
    digest = sha256Hex(
      JSON.stringify(readdirSync(real, { encoding: "buffer" }).map((entry) => entry.toString("hex"))),
    );
  }
  return JSON.stringify([real, version, path !== real && revision(lexical), digest]);
}

function sameFile([path, kind, version]: FileInput): boolean {
  try {
    return fingerprint(path, kind) === version;
  } catch {
    return false;
  }
}

function environment() {
  return sha256Hex(JSON.stringify([process.cwd(), Object.entries(process.env).sort()]));
}

/** Recheck recorded read dependencies without starting a process or rerunning any projection. */
export function verifyWitness(witness: Witness): boolean {
  try {
    return (
      witness.env === environment() &&
      witness.programs.every(([name, options, selected]) => Bun.which(name, options) === selected) &&
      witness.files.every(sameFile)
    );
  } catch {
    return false;
  }
}

let active: ProjectionInputs | undefined;

export class ProjectionInputs {
  private readonly env = environment();
  private readonly files = new Map<string, FileInput>();
  private readonly programs = new Map<string, Program>();
  private reusable = true;
  private touched: Set<string> | undefined;
  private readonly attachments = new Map<string, Set<string>>();
  private readonly failed = new Set<string>();

  constructor(private readonly excluded: ReadonlySet<string> = new Set()) {
    if (excluded.size) this.reusable = false;
  }

  private path(path: string, kind: FileInput[1]) {
    path = isAbsolute(path) ? path : resolve(path);
    const key = JSON.stringify([path, kind]);
    this.touched?.add(key);
    if (this.files.has(key)) return;
    if (this.files.size >= maximumInputs) {
      this.reusable = false;
      return;
    }
    try {
      this.files.set(key, [path, kind, fingerprint(path, kind)]);
    } catch {
      this.reusable = false;
    }
  }

  /** Capture actual inputs without changing existing configuration and gate parsers. */
  collect<T>(read: () => T): T {
    const previous = active;
    active = this;
    try {
      return withReadObserver(
        {
          path: (path, kind) => this.path(path, kind),
          program: (name, options, selected) => {
            const key = JSON.stringify([name, options]);
            const old = this.programs.get(key);
            if (old && old[2] !== selected) this.reusable = false;
            this.programs.set(key, [name, options, selected]);
            if (selected) this.path(selected, "entry");
          },
          incomplete: () => {
            this.reusable = false;
          },
        },
        read,
      );
    } finally {
      active = previous;
    }
  }

  /** Verify versions examined by an attachment before its result can credit readiness. */
  attachment<T>(key: string, read: () => T): T {
    if (this.excluded.has(key)) throw new Error("Attachment inputs changed during the read");
    const touched = new Set<string>();
    this.attachments.set(key, touched);
    this.touched = touched;
    let changed = false;
    let result: T;
    try {
      result = read();
    } finally {
      this.touched = undefined;
      for (const id of touched) {
        const file = this.files.get(id);
        if (file && !sameFile(file)) {
          this.reusable = false;
          this.failed.add(key);
          changed = true;
        }
      }
    }
    if (changed) throw new Error("Attachment inputs changed during the read");
    return result;
  }

  /** Identify previously accepted attachments requiring the existing insufficient outcome. */
  unstable() {
    const affected = new Set(this.failed);
    let stable = this.env === environment();
    for (const [name, options, selected] of this.programs.values()) {
      try {
        if (Bun.which(name, options) !== selected) stable = false;
      } catch {
        stable = false;
      }
    }
    for (const [id, file] of this.files) {
      if (sameFile(file)) continue;
      let scoped = false;
      for (const [key, touched] of this.attachments) {
        if (!touched.has(id)) continue;
        scoped = true;
        affected.add(key);
      }
      if (!scoped) stable = false;
    }
    const retry = [...affected].some((key) => !this.failed.has(key));
    return { stable: stable && !retry, repair: stable && retry ? affected : undefined };
  }

  /** Record a Git metadata subtree as one validation unit, including file versions and members. */
  gitTree(path: string): void {
    this.path(path, "git-tree");
  }

  /** Capture Git layout and indexes without changing the underlying Git read policy. */
  gitLayout(path: string): void {
    this.path(path, "directory");
    try {
      for (const name of readdirSync(path)) {
        if (name.startsWith("sharedindex.")) this.path(join(path, name), "entry");
        if (name === "reftable") this.reusable = false;
      }
    } catch {
      this.reusable = false;
    }
  }

  private current(): Witness {
    return { env: this.env, files: [...this.files.values()], programs: [...this.programs.values()] };
  }

  /** Supply a serializable witness only when every observed input could be proven. */
  complete(): Witness | undefined {
    return this.reusable ? this.current() : undefined;
  }
}

/** Record repository metadata from the Git prepare path, including externally dispatched calls. */
export function observeGitTree(path: string): void {
  active?.gitTree(path);
}

/** Enclose an existing attachment check in a request-local filesystem version check. */
export function withAttachmentInputs<T>(key: string, read: () => T): T {
  return active ? active.attachment(key, read) : read();
}

/** Track split index entries and skip caching for an unsupported reference layout. */
export function observeGitLayout(path: string): void {
  active?.gitLayout(path);
}
