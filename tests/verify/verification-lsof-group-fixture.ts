import { spyOn } from "bun:test";
import * as childProcess from "node:child_process";
import { appendFileSync } from "node:fs";

// The parent creates every candidate. Only the detached fixture group uses this synthetic table.
const [sameUid, otherUid, changingIdentity] = JSON.parse(process.env.FORGE_TEST_HOLDER_PIDS!) as number[];
const trace = process.env.FORGE_TEST_HOLDER_TRACE!;
const uid = process.getuid!();
const original = childProcess.spawnSync;
let table = 0;
spyOn(childProcess, "spawnSync").mockImplementation(((
  command: string,
  args: string[],
  options: childProcess.SpawnSyncOptionsWithStringEncoding,
) => {
  if (command === "/bin/ps" && args[1] === "pid=,ppid=,pgid=,uid=,stat=,lstart=") {
    table++;
    return {
      status: 0,
      stdout: `${sameUid} 1 ${sameUid} ${uid} S stable\n${otherUid} 1 ${otherUid} ${uid + 1} S stable\n${changingIdentity} 1 ${changingIdentity} ${uid} S changed-${table}\n`,
      stderr: "",
      signal: null,
    };
  }
  if (command === "/bin/sh")
    appendFileSync(
      trace,
      JSON.stringify({ candidates: args[args.indexOf("-p") + 1].split(",").map(Number) }) + "\n",
    );
  return original(command, args, options);
}) as typeof original);
const kill = process.kill.bind(process);
spyOn(process, "kill").mockImplementation((pid, signal) => {
  if (pid === sameUid || pid === otherUid || pid === changingIdentity) {
    appendFileSync(trace, JSON.stringify({ pid, signal }) + "\n");
    return true;
  }
  // The ordinary group cancellation signal still targets the fixture's own detached group.
  return kill(pid, signal);
});
