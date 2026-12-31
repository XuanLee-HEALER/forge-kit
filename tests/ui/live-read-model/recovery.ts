import { existsSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import { basename, dirname, join } from "node:path";

function members(group: number) {
  const p = Bun.spawnSync(["/bin/ps", "-axo", "pid=,pgid=,stat="]);
  if (p.exitCode !== 0) throw new Error("process group inspection failed");
  return p.stdout
    .toString()
    .trim()
    .split("\n")
    .map((line) => line.trim().split(/\s+/))
    .filter(([, pgid, state]) => Number(pgid) === group && !state.startsWith("Z"))
    .map(([pid]) => Number(pid));
}

/** Recover only a corroborated fixture process group. An ambiguous lease is retained. */
export async function recoverStage(root: string, stage: string) {
  const normal = join(stage, "normal.json");
  if (existsSync(normal)) {
    const { path, token } = JSON.parse(readFileSync(normal, "utf8"));
    if (existsSync(path)) {
      const real = realpathSync(path);
      if (
        dirname(real) !== realpathSync(userInfo().homedir) ||
        !basename(real).startsWith(".forge-live-fixture-") ||
        token !== readFileSync(join(root, "live-owner"), "utf8") ||
        readFileSync(join(real, "live-owner"), "utf8") !== token
      )
        throw new Error("normal fixture ownership ambiguous");
      rmSync(real, { recursive: true });
    }
    rmSync(normal);
  }
  const path = join(stage, "process.json");
  const receipt = join(stage, "process-exit.json");
  if (!existsSync(path) || existsSync(receipt)) return;
  const { pid, port, started } = JSON.parse(readFileSync(path, "utf8"));
  if (!Number.isSafeInteger(pid) || pid <= 1 || !Number.isInteger(port) || port < 1 || port > 65535)
    throw new Error("invalid process lease");
  const active = members(pid);
  if (active.length) {
    const identity = Bun.spawnSync(["/bin/ps", "-o", "lstart=,command=", "-p", String(pid)]);
    const line = identity.stdout.toString().trim();
    const location = Bun.spawnSync(["/usr/sbin/lsof", "-a", "-p", String(pid), "-d", "cwd", "-Fn"]);
    if (
      !active.includes(pid) ||
      identity.exitCode !== 0 ||
      !line.startsWith(started + " ") ||
      !line.includes("dist/ui-server.js --port " + port) ||
      location.exitCode !== 0 ||
      !location.stdout
        .toString()
        .split("\n")
        .includes("n" + root)
    )
      throw new Error("process group ownership ambiguous");
    process.kill(-pid, "SIGTERM");
    const deadline = performance.now() + 5000;
    while (members(pid).length && performance.now() < deadline) await Bun.sleep(40);
    if (members(pid).length) throw new Error("owned group did not terminate");
  }
  const socket = Bun.serve({ hostname: "127.0.0.1", port, fetch: () => new Response() });
  socket.stop(true);
  writeFileSync(receipt, JSON.stringify({ recovered: true, portReleased: true }));
}
