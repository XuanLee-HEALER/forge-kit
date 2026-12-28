import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, lstatSync, readFileSync, readlinkSync } from "node:fs";
import { join } from "node:path";
import { type Sandbox, sandbox } from "../helpers/sandbox";
import {
  entries,
  executable,
  portableFixture,
  type PortableFixture,
  requireSuccess,
  version,
} from "./fixture";

const build = sandbox();
let fixture: PortableFixture;
beforeAll(() => {
  fixture = portableFixture(build);
}, 120_000);
afterAll(() => build.cleanup());

function setup(env: Sandbox) {
  const prefix = join(env.root, "portable");
  const bin = join(env.root, "installed-bin");
  const forge = join(bin, "forge");
  const skill = join(env.home, ".codex/skills/forge-kit");
  const calls = join(env.root, "codex-calls");
  env.env.CODEX_CALL_LOG = calls;
  executable(
    join(env.bin, "codex"),
    '#!/bin/bash\nprintf "called\\n" >> "$CODEX_CALL_LOG"\nprintf "codex-cli 1.2.3\\n"\n',
  );
  const command = ["/bin/bash", fixture.installer, "--prefix", prefix, "--bin-dir", bin];
  return { forge, skill, calls, prefix, bin, command, install: [...command, "--local", fixture.archive] };
}

// Send precisely one interruption once the controlling terminal has received the prompt.
// The post-signal deadline is independent of the time needed to install the portable package.
const interruptTerminal = `
import errno, os, pty, re, select, signal, sys, time
kind, *argv = sys.argv[1:]
pid, terminal = pty.fork()
if pid == 0:
    os.execvpe(argv[0], argv, os.environ)
output = bytearray()
sent = False
status = None
deadline = time.monotonic() + 35
try:
    while time.monotonic() < deadline:
        readable, _, _ = select.select([terminal], [], [], 0.05)
        if readable:
            try:
                data = os.read(terminal, 65536)
            except OSError as error:
                if error.errno != errno.EIO:
                    raise
                data = b""
            if data:
                output.extend(data)
            else:
                done, received = os.waitpid(pid, os.WNOHANG)
                if done:
                    status = received
                    break
                time.sleep(0.05)
        if not sent and re.search(rb"(?i)\\[y/n\\]", output):
            if kind == "SIGINT":
                os.write(terminal, b"\\x03")
            else:
                os.kill(pid, signal.SIGTERM)
            sent = True
            deadline = time.monotonic() + 5
finally:
    sys.stdout.buffer.write(output)
    os.close(terminal)
    if status is None:
        try:
            os.killpg(pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        os.waitpid(pid, 0)
if not sent:
    sys.exit("Expected installer prompt was absent")
if status is None:
    sys.exit("Installer did not exit after interruption")
sys.exit(os.waitstatus_to_exitcode(status))
`;

for (const signal of ["SIGINT", "SIGTERM"]) {
  test(`T03 regression: ${signal} cancels default selection and releases the installation locks`, () => {
    const env = sandbox();
    try {
      const { forge, skill, calls, prefix, bin, install } = setup(env);
      const result = env.run(["/usr/bin/python3", "-c", interruptTerminal, signal, ...install]);
      const output = result.out + result.err;
      expect(result.code, output).not.toBe(0);
      expect(output).toMatch(/\[y\/n\]/i);
      expect(output).toContain(`Interrupted by ${signal}`);
      expect(output).not.toMatch(/did not exit|prompt was absent/);
      expect(existsSync(skill)).toBe(false);
      expect(existsSync(calls)).toBe(false);
      expect(existsSync(join(prefix, ".forge-install-lock"))).toBe(false);
      expect(existsSync(join(bin, ".forge-install-lock"))).toBe(false);
      expect(env.ok([forge, "--version"]).trim()).toBe(version);

      // Retry the original command and accept its prompt normally.
      requireSuccess(
        env.run([
          "/usr/bin/python3",
          join(import.meta.dir, "terminal.py"),
          "tty",
          "y",
          forge,
          version,
          ...install,
        ]),
      );
      expect(existsSync(join(skill, "SKILL.md"))).toBe(true);
      expect(existsSync(calls)).toBe(true);
      expect(env.ok([forge, "--version"]).trim()).toBe(version);
    } finally {
      env.cleanup();
    }
  }, 120_000);
}

test("T08 regression: explicit skip on uninstall preserves every managed Skill file", () => {
  const env = sandbox();
  try {
    const { command, forge, prefix, skill, calls, install } = setup(env);
    requireSuccess(env.run([...install, "--install-codex-skill"]));
    expect(existsSync(join(skill, "SKILL.md"))).toBe(true);
    const snapshot = () =>
      [".", ...entries(skill)].map((path) => {
        const fullPath = join(skill, path);
        const stat = lstatSync(fullPath);
        return [
          path,
          stat.mode,
          stat.isSymbolicLink() ? readlinkSync(fullPath) : stat.isDirectory() ? null : readFileSync(fullPath),
        ];
      });
    const before = snapshot();
    const probeLog = readFileSync(calls);
    requireSuccess(env.run([...command, "--uninstall", "--skip-codex-skill"]));
    expect(existsSync(forge)).toBe(false);
    expect(existsSync(join(prefix, "current"))).toBe(false);
    expect(snapshot()).toEqual(before);
    expect(readFileSync(calls)).toEqual(probeLog);
  } finally {
    env.cleanup();
  }
}, 120_000);
