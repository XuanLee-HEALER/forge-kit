import {
  captureReadPaths,
  existsSync,
  observePath,
  readFileSync,
  readdirSync,
  realpathSync,
  statSync,
} from "../../shared/read-observer";
import { isAbsolute, join, resolve } from "node:path";
import { relativePathWithin } from "../../shared/fs-safe";
import { sha256Hex, sha256File } from "../../shared/hash";
import { assumptionsGateEnabled, readSpecAssumptions } from "./spec-assumptions";
import { specReconfirmationTarget } from "./spec-confirmation";
import { readSpecOnce } from "./spec-read-scope";
import { usesV05, type TaskReadAccess, type TaskSpecState } from "../base/types";

/** Return the recorded relative spelling allowed by the spec directory policy. */
function relativeSpecPath(root: string, path: string): string | null {
  const rel = relativePathWithin(root, path)?.replace(/\\/g, "/");
  return rel && !rel.startsWith("..") && !isAbsolute(rel) ? rel : null;
}

/** Resolve a specification directory and return its canonical workbench-relative spelling. */
export function resolveSpecDirectory(wbReal: string, rawDir: string) {
  const absDir = resolve(wbReal, rawDir);
  if (!existsSync(absDir)) {
    throw new Error(`Spec directory does not exist: ${rawDir}`);
  }
  const realDir = realpathSync(absDir);
  if (!statSync(realDir).isDirectory()) {
    throw new Error(`Spec path is not a directory: ${rawDir}`);
  }
  const relDir = relativeSpecPath(wbReal, realDir);
  if (!relDir) {
    throw new Error(`Spec directory must reside inside workbench root: ${rawDir}`);
  }

  return { realDir, relDir };
}

/** Read a regular document whose resolved path stays inside the selected specification directory. */
function readSpecDocument(realDir: string, relDir: string, name: string) {
  const docPath = relDir + "/" + name;
  const absFile = join(realDir, name);
  if (!existsSync(absFile)) {
    throw new Error(`Missing required spec document: ${docPath}`);
  }
  const realFile = realpathSync(absFile);
  if (!statSync(realFile).isFile()) {
    throw new Error(`Spec document is not a regular file: ${docPath}`);
  }
  if (!relativeSpecPath(realDir, realFile)) {
    throw new Error(`Spec document resolves outside selected spec directory (${relDir}): ${docPath}`);
  }
  return readFileSync(realFile);
}

/** Read the standalone SSOT from the initial or recorded frozen specification directory. */
export function readInitialSsot(ledger: TaskReadAccess, taskId: string, specDir?: string) {
  const { realDir, relDir } = resolveSpecDirectory(
    realpathSync(ledger.workbenchRoot),
    specDir ?? join(".workbench", "specs", taskId),
  );
  if (specDir && relDir !== specDir) throw new Error("Frozen specification directory changed: " + specDir);
  const docPath = relDir + "/ssot.md";
  const bytes = readSpecDocument(realDir, relDir, "ssot.md");
  if (!bytes.toString("utf8").trim()) throw new Error(`Spec document is empty: ${docPath}`);
  return { relDir, docPath, bytes };
}

/** Read and hash the required documents using the task's previous layout and recorded directory policy. */
export function readFreezeDocuments(
  ledger: TaskReadAccess,
  params: { task_id: string; spec_dir?: string },
  task: NonNullable<ReturnType<TaskReadAccess["getTask"]>>,
  wbReal: string,
  previous: TaskSpecState,
) {
  const target =
    task.verification_depth === "targeted"
      ? null
      : specReconfirmationTarget(ledger, params.task_id, previous);
  const pending = target?.pending ? target : null;
  const rawDir = pending
    ? (params.spec_dir ?? pending.specDir)
    : params.spec_dir?.trim() || previous.spec_dir || join(".workbench", "specs", params.task_id);
  const { realDir, relDir } = resolveSpecDirectory(wbReal, rawDir);
  if (pending && relDir !== pending.specDir)
    throw new Error(
      "Refreeze specification directory must match the amendment confirmation target; use amend --spec-dir before reconfirming",
    );

  const lightweight = previous.files
    ? Object.hasOwn(previous.files, "scope")
    : task.verification_depth === "targeted" && usesV05(ledger, params.task_id);
  const fileNames: Record<string, string> = lightweight
    ? { scope: "scope.md" }
    : { ssot: "ssot.md", tech_spec: "tech-spec.md", test_spec: "test-spec.md" };
  const hasAddendum = readdirSync(realDir).includes("addendum.md");
  const frozenAddendum = previous.files?.addendum !== undefined;
  if (frozenAddendum || (hasAddendum && !lightweight && previous.amend_scopes.includes("addendum"))) {
    fileNames.addendum = "addendum.md";
  } else if (hasAddendum) {
    throw new Error("addendum.md requires an already frozen full specification and an addendum amendment");
  }
  // Existing tasks retain the directory policy they opened or last froze with.
  const policy = ledger.db
    .query<{ payload_json: string }, [string, number | null]>(
      "SELECT payload_json FROM events WHERE task_id=? AND (event_type='TASK_OPENED' OR seq=?) ORDER BY seq DESC LIMIT 1",
    )
    .get(params.task_id, previous.freeze_seq ?? null);
  const specsOnly = !!policy && JSON.parse(policy.payload_json).specs_only === true;
  if (specsOnly) {
    const allowed = new Set(Object.values(fileNames));
    const extras = readdirSync(realDir).filter((name) => !allowed.has(name));
    if (extras.length)
      throw new Error(
        "Move non-specification files to .workbench/runs/" + params.task_id + ": " + extras.join(", "),
      );
  }
  const files: Record<string, string> = {};
  const hashes: Record<string, string> = {};
  const assumptionsDocument = assumptionsGateEnabled(ledger, params.task_id)
    ? lightweight
      ? "scope"
      : "ssot"
    : null;
  let assumptionsBytes: Buffer | undefined;
  let addendumBytes: Buffer | undefined;
  const stackDocument = lightweight ? "scope" : "tech_spec";
  let stackBytes = Buffer.alloc(0);
  for (const [key, fname] of Object.entries(fileNames)) {
    files[key] = relDir + "/" + fname;
    const bytes = readSpecDocument(realDir, relDir, fname);
    if (key === assumptionsDocument) assumptionsBytes = bytes;
    if (key === "addendum") addendumBytes = bytes;
    if (!bytes.toString("utf8").trim()) {
      if (key === assumptionsDocument) readSpecAssumptions(bytes, files[key]);
      throw new Error(`Spec document is empty: ${files[key]}`);
    }
    hashes[key] = sha256Hex(bytes);
    if (key === stackDocument) stackBytes = bytes;
  }

  return {
    relDir,
    reconfirmationSeq: pending?.seq,
    lightweight,
    specsOnly,
    files,
    hashes,
    assumptionsDocument,
    assumptionsBytes,
    addendumBytes,
    stackDocument,
    stackBytes,
  };
}

/** Compare frozen documents against their recorded real directory and report drift in scan order. */
export function findSpecDocumentDrift(
  root: string,
  specDir: string | null,
  specsOnly: boolean,
  files: Record<string, string>,
  hashes: Record<string, string>,
) {
  const { value, paths } = readSpecOnce(
    () => JSON.stringify(["documents", root, specDir, specsOnly, files, hashes]),
    () => captureReadPaths(() => inspectSpecDocumentDrift(root, specDir, specsOnly, files, hashes)),
  );
  for (const [path, kind] of paths) observePath(path, kind);
  return value;
}

function inspectSpecDocumentDrift(
  root: string,
  specDir: string | null,
  specsOnly: boolean,
  files: Record<string, string>,
  hashes: Record<string, string>,
) {
  const driftedFiles: string[] = [];
  const wbReal = existsSync(root) ? realpathSync(root) : resolve(root);
  let realSpecDir: string | null = null;
  if (specDir) {
    const specDirAbs = resolve(wbReal, specDir);
    if (existsSync(specDirAbs)) {
      try {
        const candidateReal = realpathSync(specDirAbs);
        const relRealDir = relativeSpecPath(wbReal, candidateReal);
        if (statSync(candidateReal).isDirectory() && relRealDir === specDir) {
          realSpecDir = candidateReal;
        }
      } catch {
        realSpecDir = null;
      }
    }
  }
  if (specsOnly && realSpecDir && specDir) {
    const allowed = new Set(Object.values(files));
    for (const name of readdirSync(realSpecDir)) {
      const rel = join(specDir, name);
      if (!allowed.has(rel)) driftedFiles.push(rel);
    }
  }
  for (const key of Object.keys(files)) {
    const relPath = files[key];
    const expectedHash = hashes[key];
    const absFile = resolve(wbReal, relPath);
    if (!existsSync(absFile) || !realSpecDir) {
      driftedFiles.push(relPath);
      continue;
    }
    let realFile: string;
    try {
      realFile = realpathSync(absFile);
    } catch {
      driftedFiles.push(relPath);
      continue;
    }
    if (!relativeSpecPath(realSpecDir, realFile)) {
      driftedFiles.push(relPath);
      continue;
    }
    const actualHash = sha256File(realFile);
    if (!actualHash || actualHash !== expectedHash) {
      driftedFiles.push(relPath);
    }
  }

  return driftedFiles;
}
