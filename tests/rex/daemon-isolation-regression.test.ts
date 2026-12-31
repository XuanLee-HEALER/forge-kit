import { expect, test } from "bun:test";
import { constants, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { rexFixture } from "./fixture";
import { directPs, parentPid, stamp } from "./runtime-fixture";
import { candidate, discoveryFixture } from "./session-discovery-fixture";

const permissionFrame = `\x1b]7501;state=blocked:kind=permission:app=forge:msg=${Buffer.from("Forge requires operator attention").toString("base64")}\x1b\\`;

/** Reuse the frozen notify probe's same-identity snapshots and actual device payload capture. */
function notificationFixture() {
  const f = rexFixture();
  f.env.REX_BLOCK = "fixture-block";
  f.env.REX_SESSION = "fixture-session";
  f.env.REX_SERVER = "local";
  f.setMock(`
    const [command,verb] = args.filter(a => a !== "--autostart=false");
    if (command === "whoami") console.log(JSON.stringify({principal:{kind:"peer",transport:"unix",uid:process.getuid()},block_id:"fixture-block",session_id:"fixture-session"}));
    else if (command === "block" && verb === "inspect") console.log(JSON.stringify({session_id:"fixture-session",block:{block_id:"fixture-block"}}));
    else if (command === "block" && verb === "call" && args.includes("process")) console.log(process.env.NOTIFY_PROCESS);
    else process.exit(1);
  `);
  const probe = (argv: string[]) => {
    writeFileSync(
      join(f.bin, "ps"),
      `#!/bin/sh
case "$*" in
  "-ww -axo uid=,pid=,ppid=,pgid=,tpgid=,tty=,stat=,lstart=,comm=") cat "${f.root}/ps-table-before"; exit 0;;
esac
[ "$#" = 19 ] && [ "$1 $2" = "-ww -p" ] || exit 1
awk -v pid="$3" '$2 == pid { sub(/^[^ ]+ /, ""); print; found=1 } END { if (!found) exit 1 }' "${f.root}/ps-table-before"
`,
      { mode: 0o755 },
    );
    f.env.NOTIFY_SCENARIO = JSON.stringify({
      failure: "unused",
      noTTY: "??",
      proofs: true,
      ordinaryArgv: argv,
    });
    f.clearCalls();
    const result = f.run([process.execPath, join(import.meta.dir, "notify-probe.ts")]);
    expect(result.code).toBe(0);
    expect(result.err).toBe("");
    expect(result.out).not.toContain("\x1b]7501;");
    expect(
      f.calls().every((args) => !args.some((arg) => ["do", "focus", "write", "send"].includes(arg))),
    ).toBe(true);
    return JSON.parse(result.out);
  };
  return { ...f, probe };
}

test("B-01/B-02/Q-1: attached image values and accepted alias preserve argv command boundaries", () => {
  const f = notificationFixture();
  const session = rexFixture();
  try {
    directPs(session);
    const diagnostic = session.privateFile(
      "../ancestry.ts",
      `
      import {codexAncestry} from ${JSON.stringify(join(import.meta.dir, "../../src/rex/process-identity.ts"))};
      console.log(JSON.stringify(codexAncestry(5000)));
    `,
    );
    const root = { pid: parentPid, started: stamp, tty: "ttys999" };
    const check = (argv: string[], daemon: boolean) => {
      session.env.REX_FIXTURE_ARGV = JSON.stringify({ [parentPid]: ["/fixture/codex", ...argv] });
      const ancestry = session.run([process.execPath, diagnostic]);
      expect(ancestry.code).toBe(0);
      expect(ancestry.err).toBe("");
      expect(JSON.parse(ancestry.out)).toEqual({ root: daemon ? null : root, daemon });
      const result = f.probe(argv);
      expect(result.proofs).toEqual({
        before: !daemon,
        after: !daemon,
        target: daemon ? null : "/dev/ttys998",
      });
      expect(result.frames).toEqual(daemon ? [] : [permissionFrame]);
      const flags = constants.O_NOFOLLOW | constants.O_WRONLY | constants.O_NOCTTY | constants.O_NONBLOCK;
      expect(result.calls).toEqual(
        daemon
          ? []
          : [
              ["lstat", "/dev/ttys998"],
              ["open", "/dev/ttys998", flags],
              ["fstat", 910],
              ["write", 910],
              ["close", 910],
            ],
      );
    };
    check([], false);
    for (const option of ["--image=/tmp/image.png", "-i/tmp/image.png", "-i=/tmp/image.png", "--yolo"]) {
      check([option, "ordinary prompt"], false);
      check([option, "app-server"], true);
      check([option, "app-server", "--listen", "stdio://"], true);
    }
  } finally {
    f.cleanup();
    session.cleanup();
  }
}, 30_000);

test("Q-2: either unknown foreground leaves two same-workbench candidates unresolved", async () => {
  const f = discoveryFixture();
  const a = candidate(1);
  const b = candidate(2);
  try {
    f.processes([a, b]);
    f.roster([f.observe(a), f.observe(b)]);
    const ps = join(f.bin, "ps");
    const original = readFileSync(ps, "utf8");
    writeFileSync(
      ps,
      original.replace(
        "#!/bin/sh\n",
        `#!/bin/sh
if [ "$1 $2" = "-ww -p" ] && [ "$3" = "\${REX_FIXTURE_DRIFT_PID:-}" ]; then
  awk -v pid="$3" '$1 == pid { $5="ttys987"; print; found=1 } END { if (!found) exit 1 }' "${f.root}/ps-table"
  exit $?
fi
`,
      ),
    );
    const diagnostic = f.privateFile(
      "../available.ts",
      `
      import {daemonTargets,availableTarget} from ${JSON.stringify(join(import.meta.dir, "../../src/rex/session-target.ts"))};
      const root=${JSON.stringify(f.rootDir)};
      const [pid,kind]=process.argv.slice(2);
      const deadline=()=>Date.now()+5000;
      const targets=daemonTargets(root,deadline());
      if (!targets) throw new Error("baseline candidates unavailable");
      const baseline=availableTarget(targets,[],"diagnostic",deadline());
      if (kind === "unreadable") process.env.REX_FIXTURE_ARGV=JSON.stringify({[pid]:null});
      else process.env.REX_FIXTURE_DRIFT_PID=pid;
      const rechecked=availableTarget(targets,[],"diagnostic",deadline());
      const enumerated=daemonTargets(root,deadline());
      delete process.env.REX_FIXTURE_ARGV;
      delete process.env.REX_FIXTURE_DRIFT_PID;
      const recovered=daemonTargets(root,deadline());
      const recoveredAvailable=availableTarget(recovered ?? [],[],"diagnostic",deadline());
      console.log(JSON.stringify({targets,baseline,rechecked,enumerated,recovered,recoveredAvailable}));
    `,
    );
    const targets = [a, b].map(({ block, selector, identity }) => ({
      block,
      selector,
      identity,
      label: "shell",
    }));
    for (const target of [a, b]) {
      for (const kind of ["unreadable", "drift"]) {
        const pid = String(target.identity.pid);
        const result = f.run([process.execPath, diagnostic, pid, kind]);
        expect(result.code).toBe(0);
        expect(result.err).toBe("");
        expect(JSON.parse(result.out)).toEqual({
          targets,
          baseline: null,
          rechecked: null,
          enumerated: null,
          recovered: targets,
          recoveredAvailable: null,
        });
        if (kind === "unreadable") f.env.REX_FIXTURE_ARGV = JSON.stringify({ [pid]: null });
        else f.env.REX_FIXTURE_DRIFT_PID = pid;
        f.assertTarget(await f.start(`${target.block}-${kind}`), undefined);
        delete f.env.REX_FIXTURE_ARGV;
        delete f.env.REX_FIXTURE_DRIFT_PID;
      }
    }
    f.roster([f.observe(a)]);
    f.assertTarget(await f.start("recovered-single"), a);
  } finally {
    f.cleanup();
  }
}, 30_000);
