import { spyOn } from "bun:test";
import * as fs from "node:fs";
import { join } from "node:path";
import { row } from "./runtime-fixture";

interface Scenario {
  direct?: boolean;
  failure?: string;
  path?: string;
  observation?: string;
  guard?: boolean;
  boundary?: { node: number; path?: string; argv?: string[] | null };
  snapshot?: "before" | "after";
  noTTY?: "?" | "??";
  ordinaryArgv?: string[];
  proofs?: boolean;
}
const scenario: Scenario = JSON.parse(process.env.NOTIFY_SCENARIO!);
const uid = process.getuid!();
const tty = "ttys998";
const childPid = process.pid;
const parent = process.ppid;
const foreground = parent + 1_000_000;
const terminal = foreground + 1;
const unrelated = foreground + 2;

const rows = [
  row(childPid, parent, scenario.noTTY ?? "??", "/fixture/bun"),
  row(parent, foreground, scenario.noTTY ?? tty, "/fixture/shell", foreground, foreground),
  row(foreground, terminal, tty, "/fixture/codex", foreground, foreground),
  row(terminal, 1, tty, "/fixture/sh", terminal, foreground),
  row(unrelated, 1, "ttys997", "/fixture/sh"),
];
if (
  ["root-login", "root-child-mismatch", "root-login-fake-path", "root-login-fake-command"].includes(
    scenario.observation ?? "",
  )
)
  rows[3] = row(terminal, 1, tty, "/usr/bin/login", terminal, foreground);
if (scenario.observation === "unknown") rows[1] = row(parent, 1, "??", "/fixture/shell");
if (scenario.observation === "conflict") rows[1] = row(parent, foreground, "ttys997", "/fixture/shell");
if (scenario.observation === "bad-tty")
  rows[1] = row(parent, foreground, "ttys998/../ttys999", "/fixture/shell");
if (scenario.observation === "root-login-fake-command")
  rows[3] = row(terminal, 1, tty, "/fixture/sh", terminal, foreground);
const rootChild = ["root-login", "root-login-fake-path", "root-login-fake-command"].includes(
  scenario.observation ?? "",
);
const ids = [childPid, parent, foreground, terminal];
const phaseFile = join(process.env.TMPDIR!, "ps-phase");
const resetSnapshots = () => fs.writeFileSync(phaseFile, "after\n");
const evidence: Record<string, Record<number, string[] | null>> = {};
for (const phase of ["before", "after"]) {
  const snapshot = [...rows];
  const boundary = scenario.boundary;
  const overrides: Record<number, string[] | null> = {
    [foreground]: ["/fixture/codex", ...(scenario.ordinaryArgv ?? [])],
    [parent]: ["/fixture/shell", ...(scenario.ordinaryArgv ?? [])],
  };
  if (boundary && (!scenario.snapshot || scenario.snapshot === phase)) {
    const pid = ids[boundary.node];
    if (boundary.path)
      snapshot[boundary.node] = snapshot[boundary.node].replace(/\/fixture\/[^ ]+$/, boundary.path);
    if (boundary.argv !== undefined) overrides[pid] = boundary.argv;
  }
  const table = snapshot.map(
    (value, index) =>
      `${(index === 3 && rootChild) || (index === 2 && scenario.observation === "root-foreground") ? 0 : uid} ${value}`,
  );
  fs.writeFileSync(join(process.env.TMPDIR!, `ps-table-${phase}`), table.join("\n") + "\n");
  evidence[phase] = overrides;
}
process.env.REX_FIXTURE_ARGV = JSON.stringify(evidence);
resetSnapshots();

process.env.NOTIFY_PROCESS = JSON.stringify({
  child: ["root-login", "root-child-mismatch", "root-login-fake-path", "root-login-fake-command"].includes(
    scenario.observation ?? "",
  )
    ? {
        pid: terminal,
        user_id: 0,
        name: "login",
        path: scenario.observation === "root-login-fake-path" ? "/fixture/login" : "/usr/bin/login",
      }
    : { pid: terminal, user_id: uid, name: "sh", path: "/fixture/sh" },
  foreground: {
    pid: foreground,
    user_id: scenario.observation === "root-foreground" ? 0 : uid,
    name: "codex",
    argv0: "codex",
    cwd: process.cwd(),
  },
  ancestors: [{ pid: parent, user_id: uid, name: "shell", argv0: "shell", cwd: process.cwd() }],
});
process.env.NOTIFY_UNRELATED = JSON.stringify({
  child: { pid: unrelated, user_id: uid, name: "sh", path: "/fixture/sh" },
  foreground: { pid: unrelated, user_id: uid, name: "sh", argv0: "sh", cwd: process.cwd() },
  ancestors: [],
});

const fd = 910;
const calls: unknown[][] = [];
const frames: string[] = [];
const failure = scenario.failure;
const original = {
  lstat: fs.lstatSync,
  open: fs.openSync,
  fstat: fs.fstatSync,
  write: fs.writeSync,
  close: fs.closeSync,
};
const base = fs.statSync(process.cwd(), { bigint: true });
function device(fstat: boolean) {
  const stats = Object.create(base);
  Object.assign(stats, {
    uid: BigInt(uid) + BigInt(failure === (fstat ? "fstat-uid" : "lstat-uid")),
    ino: base.ino + BigInt(fstat && failure === "replaced"),
    mode: failure === (fstat ? "fstat-file" : "lstat-file") ? 0o100600n : 0o020600n,
  });
  if (!fstat && failure === "symlink") stats.mode = 0o120777n;
  stats.isSymbolicLink = () => !fstat && failure === "symlink";
  stats.isCharacterDevice = () =>
    failure !== (fstat ? "fstat-file" : "lstat-file") && (fstat || failure !== "symlink");
  return stats;
}
function fail(point: string) {
  if (failure === point) throw Object.assign(new Error("fixture I/O diagnostic"), { code: "EIO" });
}
const spies = [
  spyOn(fs, "lstatSync").mockImplementation(((path, options) => {
    if (!String(path).startsWith("/dev/") && scenario.path === undefined)
      return original.lstat(path, options);
    calls.push(["lstat", String(path)]);
    fail("lstat-error");
    return device(false);
  }) as typeof fs.lstatSync),
  spyOn(fs, "openSync").mockImplementation((path, flags, mode) => {
    if (!String(path).startsWith("/dev/") && scenario.path === undefined)
      return original.open(path, flags, mode);
    calls.push(["open", String(path), flags]);
    fail("open-error");
    return fd;
  }),
  spyOn(fs, "fstatSync").mockImplementation(((actual, options) => {
    if (actual !== fd) return original.fstat(actual, options);
    calls.push(["fstat", actual]);
    fail("fstat-error");
    return device(true);
  }) as typeof fs.fstatSync),
  spyOn(fs, "writeSync").mockImplementation(((actual, buffer, ...args) => {
    if (actual !== fd && actual !== 2) return Reflect.apply(original.write, fs, [actual, buffer, ...args]);
    calls.push(["write", actual]);
    fail("write-error");
    if (failure === "eagain") throw Object.assign(new Error("fixture would block"), { code: "EAGAIN" });
    const frame =
      typeof buffer === "string"
        ? buffer
        : Buffer.from(buffer.buffer, buffer.byteOffset, buffer.byteLength).toString();
    frames.push(frame);
    if (failure === "zero") return 0;
    if (failure === "short") return Buffer.byteLength(frame) - 1;
    return Buffer.byteLength(frame);
  }) as typeof fs.writeSync),
  spyOn(fs, "closeSync").mockImplementation((actual) => {
    if (actual !== fd) return original.close(actual);
    calls.push(["close", actual]);
    fail("close-error");
  }),
];
let proofs: { before: boolean; after: boolean; target: string | null } | undefined;
if (scenario.proofs) {
  const { notificationAncestry, notificationProcessSnapshot } = await import(
    "../../src/rex/process-identity"
  );
  const { resolveNotifyTarget } = await import("../../src/rex/notify-target");
  const prove = () => {
    const snapshot = notificationProcessSnapshot(1000);
    if (!snapshot) throw new Error("fixture snapshot missing");
    return notificationAncestry(snapshot, foreground, terminal, uid, false) !== null;
  };
  const before = prove();
  const after = prove();
  resetSnapshots();
  const target = resolveNotifyTarget();
  proofs = { before, after, target };
  resetSnapshots();
}
const ttyDescriptor = Object.getOwnPropertyDescriptor(process.stderr, "isTTY");
Object.defineProperty(process.stderr, "isTTY", { configurable: true, value: Boolean(scenario.direct) });
try {
  const { notifyRex } = await import("../../src/rex/notify");
  const { writeNotifyDevice } = await import("../../src/rex/notify-device");
  if (scenario.path !== undefined) {
    writeNotifyDevice(scenario.path, Buffer.from("fixture frame"));
  } else if (scenario.guard) {
    process.argv = [process.execPath, join(import.meta.dir, "../../src/bin/cli.ts"), "guard"];
    const { runForgeCli } = await import("../../src/cli/cli");
    await runForgeCli();
  } else {
    notifyRex("blocked", "permission");
    if (!scenario.failure) {
      notifyRex("blocked");
      notifyRex("blocked", "question");
      notifyRex("working");
      notifyRex("clear");
      // A synthetic credential, C0/C1/DEL, and oversized payload exercise message normalization.
      notifyRex(
        "blocked",
        "question",
        "token=fixture-only-secret \u0001\u007f\u009b \x1b]7501;evil " + "x".repeat(300),
      );
    }
  }
} finally {
  for (const spy of spies) spy.mockRestore();
  if (ttyDescriptor) Object.defineProperty(process.stderr, "isTTY", ttyDescriptor);
  else Reflect.deleteProperty(process.stderr, "isTTY");
}
console.log(JSON.stringify({ calls, frames, proofs }));
