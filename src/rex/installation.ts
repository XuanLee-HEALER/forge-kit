import {
  accessSync,
  chmodSync,
  constants,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  unlinkSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import bundledLua from "../../core/rex/forge_kit.lua" with { type: "text" };
import { atomicWriteFile } from "../shared/fs-safe";
import { sha256Hex } from "../shared/hash";
import { runRex } from "./process";

const owner = "-- forge-kit managed Rex integration";
const begin = "-- BEGIN forge-kit managed Rex integration";
const appendedBegin = begin + " (added separator)";
const appendedAfterCrBegin = begin + " (added separator after CR)";
const end = "-- END forge-kit managed Rex integration";
const requireLine = 'pcall(require, "forge_kit")';
const defaultLauncher = 'local forge = "forge"';

/** Verify the portable installer's ownership record for the executable and its release manifest. */
function portableLauncher(cli: string): string | undefined {
  const root = dirname(dirname(cli));
  const tag = basename(root);
  if (!/^v\d+\.\d+\.\d+$/.test(tag) || basename(dirname(cli)) !== "dist") return;
  const marker = join(root, ".forge-install.json");
  const markerStat = lstatSync(marker);
  if (!markerStat.isFile() || markerStat.nlink !== 1) return;
  const record = JSON.parse(readFileSync(marker, "utf8"));
  if (
    record?.format !== 1 ||
    record.tag !== tag ||
    typeof record.sha256 !== "string" ||
    !/^[a-f0-9]{64}$/.test(record.sha256) ||
    !record.files ||
    typeof record.files !== "object" ||
    Array.isArray(record.files)
  )
    return;
  for (const directory of ["bin", "dist"]) {
    if (record.files[directory] !== "directory" || !lstatSync(join(root, directory)).isDirectory()) return;
  }
  for (const relative of ["bin/forge", "dist/cli.js", "kit.toml"]) {
    const file = join(root, relative);
    const stat = lstatSync(file);
    if (
      !stat.isFile() ||
      stat.nlink !== 1 ||
      stat.size === 0 ||
      record.files[relative] !== `file:${stat.mode & 0o777}:${sha256Hex(readFileSync(file))}`
    )
      return;
  }
  const manifest = Bun.TOML.parse(readFileSync(join(root, "kit.toml"), "utf8")) as {
    kit?: { name?: unknown; version?: unknown };
  };
  if (manifest.kit?.name !== "forge-kit" || manifest.kit.version !== tag.slice(1)) return;
  const launcher = join(root, "bin/forge");
  accessSync(launcher, constants.X_OK);
  return launcher;
}

/** Resolve the launcher belonging to the real CLI entry, independent of Action directories. */
function installationLauncher(entry: string): string | undefined {
  try {
    if (!isAbsolute(entry)) return;
    const cli = realpathSync.native(entry);
    const bin = dirname(cli);
    if (basename(cli) !== "cli.js") return;
    if (basename(bin) !== "bin" || basename(dirname(bin)) !== ".workbench") return portableLauncher(cli);
    const launcher = join(bin, "forge");
    if (!lstatSync(cli).isFile() || !lstatSync(launcher).isFile()) return;
    accessSync(launcher, constants.X_OK);
    return launcher;
  } catch {
    return;
  }
}

function renderLua(launcher?: string): string {
  if (!launcher) return bundledLua;
  // Lua decimal byte escapes encode every path byte without injecting syntax or shell text.
  const literal = Array.from(Buffer.from(launcher), (byte) => `\\${String(byte).padStart(3, "0")}`).join("");
  return bundledLua.replace(defaultLauncher, `local forge = "${literal}"`);
}

/** Recognize a rendered asset across CLI entry points, validating its installed launcher. */
function installedLauncher(content: string): string | undefined {
  const encoded = /^local forge = "((?:\\\d{3})+)"$/m.exec(content)?.[1];
  if (!encoded) return;
  const bytes = encoded.slice(1).split("\\").map(Number);
  if (bytes.some((byte) => byte > 255 || byte === 0)) return;
  const buffer = Buffer.from(bytes);
  const launcher = buffer.toString("utf8");
  if (!Buffer.from(launcher).equals(buffer) || !isAbsolute(launcher)) return;
  if (
    (installationLauncher(join(dirname(launcher), "cli.js")) === launcher ||
      installationLauncher(join(dirname(dirname(launcher)), "dist/cli.js")) === launcher) &&
    renderLua(launcher) === content
  )
    return launcher;
}

export function configDir(path?: string): string {
  return resolve(path ?? join(homedir(), ".config", "rex"));
}

function readRegular(path: string): { content: string; mode: number } | null {
  try {
    const stat = lstatSync(path);
    if (!stat.isFile()) throw new Error("Expected a regular Rex configuration file");
    const bytes = readFileSync(path);
    const content = bytes.toString("utf8");
    if (!Buffer.from(content, "utf8").equals(bytes)) throw new Error("Rex configuration must be UTF-8");
    return { content, mode: stat.mode & 0o777 };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

function inspect(dir: string) {
  const initPath = join(dir, "init.lua");
  const luaPath = join(dir, "forge_kit.lua");
  const init = readRegular(initPath);
  const lua = readRegular(luaPath);
  const content = init?.content ?? "";
  const lines = content.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  const starts = lines.flatMap((line, index) =>
    [begin, appendedBegin, appendedAfterCrBegin].includes(line.trimEnd()) ? [index] : [],
  );
  const ends = lines.flatMap((line, index) => (line.trimEnd() === end ? [index] : []));
  const startCount = content.split(begin).length - 1;
  const endCount = content.split(end).length - 1;
  const hasMarkers = startCount > 0 || endCount > 0;
  const managedBlock =
    starts.length === 1 &&
    ends.length === 1 &&
    startCount === 1 &&
    endCount === 1 &&
    ends[0] === starts[0] + 2 &&
    lines[starts[0] + 1]?.trimEnd() === requireLine;
  const managedLua = !!lua && lua.content.split(/\r?\n/, 1)[0] === owner;
  const unmanagedContent = lines
    .filter(
      (line, index) =>
        (!managedBlock || index < starts[0] || index > ends[0]) && !line.trimStart().startsWith("--"),
    )
    .join("");
  const unmanagedRequire = /\brequire\s*(?:[,(]\s*)?(?:["']forge_kit["']|\[\[forge_kit\]\])/.test(
    unmanagedContent,
  );
  const conflict = (hasMarkers && !managedBlock) || (!!lua && !managedLua) || unmanagedRequire;
  return { initPath, luaPath, init, lua, lines, starts, ends, managedBlock, managedLua, conflict };
}

/** Inspect ownership and wiring without modifying user configuration. */
export function managedStatus(dir = configDir()) {
  try {
    const { lua, managedBlock, managedLua, conflict } = inspect(dir);
    const current =
      !!lua && managedLua && (lua.content === bundledLua || installedLauncher(lua.content) !== undefined);
    return {
      file: lua ? (managedLua ? "managed" : "unmanaged") : "missing",
      wiring: managedBlock ? "managed" : "missing",
      current,
      complete: managedBlock && current && !conflict,
      conflict,
    };
  } catch {
    return { file: "unreadable", wiring: "unreadable", current: false, complete: false, conflict: true };
  }
}

function replace(path: string, content: string, previous: { mode: number } | null) {
  atomicWriteFile(path, content, { mode: previous?.mode ?? 0o600 });
  if (previous) chmodSync(path, previous.mode);
}

/** Install or remove only the owned wiring and Lua asset. */
export function modifyInstallation(install: boolean, dir: string, reload: boolean) {
  const state = inspect(dir);
  if (state.conflict)
    throw new Error("Rex configuration ownership conflict; resolve forge_kit.lua or init.lua manually");
  const changes: string[] = [];
  try {
    if (install) {
      if (!bundledLua.startsWith(owner + "\n")) throw new Error("Invalid embedded Rex asset");
      const launcher =
        installationLauncher(Bun.main) ?? (state.lua ? installedLauncher(state.lua.content) : undefined);
      const asset = renderLua(launcher);
      mkdirSync(dir, { recursive: true });
      if (state.lua?.content !== asset) {
        replace(state.luaPath, asset, state.lua);
        changes.push("forge_kit.lua");
      }
      if (!state.managedBlock) {
        const original = state.init?.content ?? "";
        const newline = original.includes("\r\n") ? "\r\n" : "\n";
        const endsWithCr = original.endsWith("\r");
        const separator = endsWithCr ? "\n" : original && !original.endsWith("\n") ? newline : "";
        const start = endsWithCr ? appendedAfterCrBegin : separator ? appendedBegin : begin;
        replace(
          state.initPath,
          original + separator + [start, requireLine, end, ""].join(newline),
          state.init,
        );
        changes.push("init.lua");
      }
    } else {
      if (state.managedBlock) {
        const before = state.lines.slice(0, state.starts[0]).join("");
        const after = state.lines.slice(state.ends[0] + 1).join("");
        const startLine = state.lines[state.starts[0]];
        const added = [appendedBegin, appendedAfterCrBegin].includes(startLine.trimEnd());
        // A legacy LF marker may follow the user's own lone CR. Preserve that ambiguous byte.
        const ownedCr = startLine.trimEnd() === appendedBegin && startLine.endsWith("\r\n");
        const separatorLength = ownedCr && before.endsWith("\r\n") ? 2 : before.endsWith("\n") ? 1 : 0;
        const content =
          (added && !after && separatorLength ? before.slice(0, -separatorLength) : before) + after;
        replace(state.initPath, content, state.init);
        changes.push("init.lua");
      }
      if (state.managedLua) {
        unlinkSync(state.luaPath);
        changes.push("forge_kit.lua");
      }
    }
  } catch {
    throw new Error(
      `Rex configuration update failed (updated: ${changes.join(", ") || "none"}); observed: ${JSON.stringify(managedStatus(dir))}; inspect forge rex status and retry`,
    );
  }
  const reloadResult = changes.length && reload ? runRex(["config", "reload"]) : null;
  return {
    changed: changes.length > 0,
    files: changes,
    reload: reloadResult ? (reloadResult.status === "ok" ? "succeeded" : "failed") : "skipped",
    managed: managedStatus(dir),
  };
}
