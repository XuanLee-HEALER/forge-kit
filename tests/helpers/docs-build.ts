import { homedir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import type { Sandbox } from "./sandbox";

/** Locate real tools in the test runner's environment before a build uses a sandbox home. */
export function testDocsTool(name: "mdbook" | "mdbook-mermaid") {
  const search = [
    process.env.PATH,
    process.env.CARGO_HOME && join(process.env.CARGO_HOME, "bin"),
    join(homedir(), ".cargo/bin"),
  ];
  const path = Bun.which(name, { PATH: search.filter(Boolean).join(delimiter) });
  if (!path) throw new Error(`Test build requires ${name} on PATH or in a Cargo bin directory`);
  return path;
}

/** Preserve the sandbox's home and carry only the document tool directories into its build. */
export function runDocsBuild(s: Sandbox, args: string[], cwd: string) {
  const entries = [testDocsTool("mdbook"), testDocsTool("mdbook-mermaid")].map(dirname);
  const env = { ...s.env, PATH: [...new Set(entries), s.env.PATH].join(delimiter) };
  const result = Bun.spawnSync([process.execPath, ...args], { cwd, env, timeout: 60_000 });
  if (result.exitCode !== 0) throw new Error(result.stdout.toString() + result.stderr.toString());
}
