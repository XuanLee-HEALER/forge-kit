import { expect } from "bun:test";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { kit, sandbox } from "../helpers/sandbox";

export const cli = join(kit, "src/bin/cli.ts");

/** Every process gets a private account and a PATH that never falls through to the host Rex. */
export function rexFixture() {
  const s = sandbox();
  const config = join(s.home, ".config", "rex");
  const log = join(s.root, "rex-calls.jsonl");
  s.env.XDG_CONFIG_HOME = join(s.home, "xdg-config");
  s.env.XDG_DATA_HOME = join(s.home, "xdg-data");
  s.env.REX_LOG = log;
  s.env.BUN_OPTIONS = `--preload=${join(import.meta.dir, "argv-preload.ts")}`;
  s.env.CODEX_HOME = join(s.home, ".codex");
  mkdirSync(config, { recursive: true });
  mkdirSync(s.env.XDG_CONFIG_HOME);
  mkdirSync(s.env.XDG_DATA_HOME);
  const ps = join(s.bin, "ps");
  writeFileSync(ps, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  const mock = join(s.bin, "rex");
  const script = join(s.root, "mock-rex.ts");
  writeFileSync(mock, '#!/bin/sh\nexec bun "$REX_MOCK_SCRIPT" "$@"\n');
  chmodSync(mock, 0o755);
  s.env.REX_MOCK_SCRIPT = script;
  // Darwin may delay the first launch of a newly written executable beyond the
  // real Rex/ps deadlines. Launch empty fixture programs before installing any
  // scenario behavior or call logging, retaining the sandbox's private files.
  try {
    writeFileSync(script, "");
    s.ok([mock]);
    s.ok([ps]);
  } catch (error) {
    s.cleanup();
    throw error;
  }
  writeFileSync(ps, "#!/bin/sh\nexit 1\n");
  const setMock = (body: string) =>
    writeFileSync(
      script,
      `import { appendFileSync } from "node:fs";\nconst args = process.argv.slice(2);\nappendFileSync(process.env.REX_LOG!, JSON.stringify(args) + "\\n");\n${body}\n`,
    );
  writeFileSync(log, "");
  setMock('if (args.join(" ") === "config reload") process.exit(0); else process.exit(1);');
  const call = (...args: string[]) => s.run([process.execPath, cli, ...args]);
  const ok = (...args: string[]) => {
    const result = call(...args);
    expect(result.code, result.err + result.out).toBe(0);
    return result.out;
  };
  const install = () => ok("rex", "install", "--config-dir", config, "--no-reload");
  const calls = () =>
    readFileSync(log, "utf8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as string[]);
  const clearCalls = () => writeFileSync(log, "");
  return { ...s, config, log, mock, script, setMock, call, ok, install, calls, clearCalls };
}

export type RexFixture = ReturnType<typeof rexFixture>;
