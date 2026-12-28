import { expect, test } from "bun:test";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { kit, sandbox } from "../helpers/sandbox";

const cli = [process.execPath, join(kit, "src/bin/cli.ts"), "skill"];
const lockName = ".forge-skill-install-lock";
const stagePrefix = ".forge-skill-stage-";

// Pause only the subprocess at a real cancellation checkpoint while the lock is
// physically present. The parent sends an OS signal; the preload only releases
// its pause on delivery, and never changes publication or cancellation logic.
function interruptionPreload(codex: string, ready: string, signal: string, staged: boolean) {
  return `
    import { existsSync, readdirSync, writeFileSync } from "node:fs";
    const root = ${JSON.stringify(codex)};
    const sleep = Bun.sleep;
    let paused = false;
    Bun.sleep = async (delay) => {
      const lock = existsSync(root + "/skills/${lockName}");
      const staged = lock && readdirSync(root).some(name => name.startsWith("${stagePrefix}"));
      if (!paused && lock && staged === ${staged}) {
        paused = true;
        await new Promise(resolve => {
          const keepalive = setInterval(() => {}, 1000);
          process.once(${JSON.stringify(signal)}, () => {
            clearInterval(keepalive);
            resolve();
          });
          writeFileSync(${JSON.stringify(ready)}, "lock held");
        });
      }
      await sleep(delay);
    };
  `;
}

for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
  for (const staged of [false, true]) {
    test(`S06 standalone skill ${signal} with ${staged ? "staged candidate" : "lock only"} releases its lock and allows retry`, async () => {
      const s = sandbox();
      const codex = join(realpathSync(s.home), ".codex");
      const skills = join(codex, "skills");
      const target = join(skills, "forge-kit");
      const lock = join(skills, lockName);
      const neighbor = join(skills, "neighbor");
      const ready = join(s.root, "ready");
      const preload = join(s.root, "pause.ts");
      let child: Bun.Subprocess<"ignore", "pipe", "pipe"> | undefined;
      try {
        s.env.CODEX_HOME = codex;
        mkdirSync(neighbor, { recursive: true });
        writeFileSync(join(neighbor, "SKILL.md"), "user-owned neighbor");
        const install = [...cli, "install", "--json"];
        expect(JSON.parse(s.ok(install)).status).toBe("installed");
        const paths = [
          target,
          join(target, "SKILL.md"),
          join(target, ".forge-skill-install.json"),
          neighbor,
          join(neighbor, "SKILL.md"),
        ];
        const snapshot = () =>
          paths.map((path) => {
            const stat = lstatSync(path, { bigint: true });
            return [stat.dev, stat.ino, stat.mode, stat.isFile() ? readFileSync(path) : null];
          });
        const before = snapshot();

        writeFileSync(preload, interruptionPreload(codex, ready, signal, staged));
        child = Bun.spawn([process.execPath, "--preload", preload, ...install.slice(1), "--force"], {
          cwd: s.work,
          env: s.env,
          stdin: "ignore",
          stdout: "pipe",
          stderr: "pipe",
          timeout: 15_000,
        });
        const deadline = Date.now() + 5_000;
        while (!existsSync(ready) && child.exitCode === null && Date.now() < deadline) await Bun.sleep(10);
        expect(existsSync(ready)).toBe(true);
        const lockBefore = lstatSync(lock, { bigint: true });
        expect(lockBefore.isDirectory()).toBe(true);
        expect(readdirSync(codex).some((name) => name.startsWith(stagePrefix))).toBe(staged);
        expect(snapshot()).toEqual(before);

        // A concurrent force install must preserve the live owner's lock and files.
        const concurrent = s.run([...install, "--force"]);
        expect(concurrent.code).not.toBe(0);
        expect(concurrent.err).toMatch(/lock|create/i);
        expect(lstatSync(lock, { bigint: true }).ino).toBe(lockBefore.ino);
        expect(snapshot()).toEqual(before);

        child.kill(signal);
        expect(await child.exited).not.toBe(0);
        expect(await new Response(child.stderr).text()).toContain(`Interrupted by ${signal}`);
        expect(await new Response(child.stdout).text()).toBe("");
        expect(snapshot()).toEqual(before);
        expect(readdirSync(codex)).toEqual(["skills"]);
        expect(readdirSync(skills).sort()).toEqual(["forge-kit", "neighbor"]);

        expect(JSON.parse(s.ok([...cli, "status", "--json"])).status).toBe("current");
        expect(JSON.parse(s.ok([...install, "--force"])).status).toBe("updated");
        expect(JSON.parse(s.ok(install)).status).toBe("unchanged");
        expect(snapshot().slice(3)).toEqual(before.slice(3));
        expect(readdirSync(codex)).toEqual(["skills"]);
        expect(readdirSync(skills).sort()).toEqual(["forge-kit", "neighbor"]);
      } finally {
        if (child) {
          if (child.exitCode === null) child.kill("SIGKILL");
          await child.exited;
        }
        s.cleanup();
      }
    }, 30_000);
  }
}
