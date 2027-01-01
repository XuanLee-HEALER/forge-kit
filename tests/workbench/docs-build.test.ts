import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { testDocsTool } from "../helpers/docs-build";
import { kit, sandbox } from "../helpers/sandbox";

const toolNames = ["mdbook", "mdbook-mermaid"] as const;

test("B01 CLI-only builds and commands need no book tool, service or browser bundle", () => {
  const s = sandbox();
  try {
    s.env.PATH = s.bin;
    s.env.CARGO_HOME = join(s.root, "empty-cargo-home");
    const run = (dist: string) => s.ok([process.execPath, "scripts/build.ts", dist, "--cli-only"], kit);
    const toolFree = join(s.root, "tool-free");
    for (const name of toolNames) expect(Bun.which(name, { PATH: s.env.PATH })).toBeNull();
    run(toolFree);
    expect(readdirSync(toolFree)).toEqual(["cli.js"]);

    for (const name of toolNames) {
      writeFileSync(join(s.bin, name), '#!/bin/sh\nprintf "%s\\n" "$0" >> "$PROBE_LOG"\nexit 93\n', {
        mode: 0o755,
      });
    }
    const poisonTools = join(s.root, "poison-tools");
    run(poisonTools);
    expect(readdirSync(poisonTools)).toEqual(["cli.js"]);
    expect(existsSync(s.probeLog)).toBe(false);

    const argv = [process.execPath, join(toolFree, "cli.js")];
    const contract = JSON.parse(s.ok([...argv, "instance", "contract", "tech_stack", "--json"]));
    expect(contract).toBeTruthy();
    const bareUi = Bun.spawnSync([...argv, "ui"], { cwd: s.work, env: s.env, timeout: 5_000 });
    expect(bareUi.exitCode, bareUi.stderr.toString()).toBe(0);
    expect(bareUi.stderr.toString()).toBe("");
    const help = bareUi.stdout.toString();
    expect(help).toBe(s.ok([...argv, "ui", "--help"]));
    expect(help).toContain("Usage: forge ui [options] [command]");
    expect(help).toContain("Run the loopback UI in the foreground");
    expect(help).toContain("Example: forge ui serve --cwd .");
    expect(readdirSync(s.work)).toEqual([]);
  } finally {
    s.cleanup();
  }
}, 30_000);

test("B03 complete build finds both tools across PATH and Cargo homes and recovers missing tools", () => {
  const s = sandbox();
  try {
    s.env.PATH = s.bin;
    s.env.CARGO_HOME = join(s.root, "configured-cargo");
    const cargoBin = join(s.env.CARGO_HOME, "bin");
    const homeCargoBin = join(s.home, ".cargo/bin");
    mkdirSync(cargoBin, { recursive: true });
    mkdirSync(homeCargoBin, { recursive: true });
    const calls = join(s.root, "docs-tool-calls");
    s.env.DOCS_TOOL_CALLS = calls;
    s.env.REAL_MDBOOK = testDocsTool("mdbook");
    s.env.REAL_MDBOOK_MERMAID = testDocsTool("mdbook-mermaid");
    const install = (directory: string, name: (typeof toolNames)[number]) => {
      const command = name === "mdbook" ? "REAL_MDBOOK" : "REAL_MDBOOK_MERMAID";
      const path = join(directory, name);
      writeFileSync(
        path,
        `#!/bin/sh\nprintf '%s %s\\n' "$0" "$*" >> "$DOCS_TOOL_CALLS"\nexec "$${command}" "$@"\n`,
        { mode: 0o755 },
      );
      return path;
    };
    const run = (dist: string) => s.run([process.execPath, "scripts/build.ts", dist], kit);
    const missing = (dist: string, name: (typeof toolNames)[number]) => {
      const result = run(dist);
      expect(result.code, result.out + result.err).not.toBe(0);
      expect(result.err).toMatch(new RegExp(`missing[^\\n]*\\b${name}(?![\\w-])`, "i"));
      expect(result.err).toMatch(/PATH|(?:CARGO_HOME|\.cargo\/bin)/);
    };
    const build = (dist: string, bookTool: string, mermaidTool: string) => {
      writeFileSync(calls, "");
      const result = run(dist);
      expect(result.code, result.out + result.err).toBe(0);
      const log = readFileSync(calls, "utf8").split("\n");
      expect(log.some((line) => line.startsWith(`${bookTool} build `))).toBe(true);
      expect(log).toContain(`${mermaidTool} supports html`);
      expect(log).toContain(`${mermaidTool} `);
      expect(readFileSync(join(dist, "docs/index.html"), "utf8")).toContain(
        "ForgeKit：AI 时代的确定性开发工作流",
      );
      expect(readFileSync(join(dist, "docs/03-control-plane/observatory.html"), "utf8")).toContain(
        '<pre class="mermaid">',
      );
    };

    const cargoBook = install(cargoBin, "mdbook");
    const first = join(s.root, "configured-cargo-dist");
    missing(first, "mdbook-mermaid");
    const homeMermaid = install(homeCargoBin, "mdbook-mermaid");
    build(first, cargoBook, homeMermaid);

    unlinkSync(cargoBook);
    const retry = join(s.root, "path-dist");
    missing(retry, "mdbook");
    build(retry, install(s.bin, "mdbook"), homeMermaid);
  } finally {
    s.cleanup();
  }
}, 60_000);
