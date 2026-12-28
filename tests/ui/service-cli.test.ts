import { currentVersion } from "../helpers/current-version";
import { afterAll, beforeAll, expect, test } from "bun:test";
import {
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { resolveUiResources } from "../../src/ui/resources";
import { historicalKit, releaseCLI } from "../helpers/historical-kit";
import { sandbox } from "../helpers/sandbox";
import { adminFixture } from "./admin-fixture";
import { checkBrowserDocs } from "./browser-docs-fixture";
import { bookChapter, expectBookChapter } from "./docs-fixture";
import { httpFixture, openTask } from "./http-fixture";

let release: ReturnType<typeof sandbox>;
let packagedEntry: string;
let packageRoot: string;

beforeAll(() => {
  release = sandbox();
  packageRoot = realpathSync(dirname(dirname(releaseCLI(release))));
  packagedEntry = join(packageRoot, "dist/cli.js");
}, 60_000);
afterAll(() => release?.cleanup());

function loopbackPort() {
  const reservation = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const port = reservation.port!;
  reservation.stop(true);
  return port;
}

function cliChild(
  f: ReturnType<typeof adminFixture>,
  entry: string,
  args: string[],
  cwd = f.work,
  env: NodeJS.ProcessEnv = f.env,
) {
  const child = Bun.spawn([process.execPath, "--preload", f.hostGuard, entry, ...args], {
    cwd,
    env,
    stdout: "pipe",
    stderr: "pipe",
  });
  const outcome = Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return { child, outcome };
}

async function serve(
  f: ReturnType<typeof adminFixture>,
  entry: string,
  port: number,
  args: string[] = [],
  cwd = f.work,
) {
  return waitForHealth(cliChild(f, entry, ["ui", "serve", "--port", String(port), ...args], cwd), port);
}

async function waitForHealth(subprocess: ReturnType<typeof cliChild>, port: number) {
  const url = `http://127.0.0.1:${port}`;
  try {
    const end = performance.now() + 6000;
    while (performance.now() < end && subprocess.child.exitCode === null) {
      const response = await fetch(url + "/api/health", { signal: AbortSignal.timeout(500) }).catch(
        () => null,
      );
      if (response?.ok) {
        return { ...subprocess, url, health: await response.json() };
      }
      await Bun.sleep(30);
    }
    throw new Error("No health response from fixture service");
  } catch (error) {
    subprocess.child.kill();
    const [code, stdout, stderr] = await subprocess.outcome;
    throw new Error(`${String(error)}: ${code} ${stdout} ${stderr}`);
  }
}

test("docs B06 and A01 run the actual package without build tools and recover a missing book", async () => {
  const f = adminFixture();
  const workbench = httpFixture();
  const runtimeEnv: NodeJS.ProcessEnv = f.env;
  try {
    function command(argv: string[], cwd = f.work) {
      const result = Bun.spawnSync(argv, { cwd, env: runtimeEnv, timeout: 5_000 });
      expect(result.exitCode, result.stderr.toString()).toBe(0);
      expect(result.stderr.toString()).toBe("");
      return result.stdout.toString();
    }

    const archives = join(f.root, "archives");
    mkdirSync(archives);
    command(["bun", "pm", "pack", "--ignore-scripts", "--destination", archives], packageRoot);
    const [name, ...others] = readdirSync(archives);
    expect(name).toEndWith(".tgz");
    expect(others).toEqual([]);

    function unpack(folder: string) {
      const target = join(f.root, folder);
      mkdirSync(target);
      command(["tar", "-xf", join(archives, name), "-C", target]);
      return join(target, "package");
    }
    const complete = unpack("full-package");
    const old = unpack("old-package");
    const oldDist = join(old, "dist");
    rmSync(join(oldDist, "docs"), { recursive: true });
    for (const tool of ["mdbook", "mdbook-mermaid"])
      expect(Bun.which(tool, { PATH: runtimeEnv.PATH })).toBeNull();

    const launcher = join(complete, "bin/forge");
    const bare = command([launcher, "ui"]);
    expect(bare).toBe(command([launcher, "ui", "--help"]));
    expect(bare).toMatch(/Usage:.*ui/);

    async function checkPackage(root: string, hasBook: boolean, workspace?: string) {
      const dist = join(root, "dist");
      const port = loopbackPort();
      const child = Bun.spawn([join(root, "bin/forge"), "ui", "serve", "--port", String(port)], {
        cwd: f.work,
        env: f.env,
        stdout: "pipe",
        stderr: "pipe",
      });
      const outcome = Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ]);
      const running = await waitForHealth({ child, outcome }, port);
      try {
        expect(running.health).toMatchObject({
          host: "127.0.0.1",
          port,
          status: "running",
          instance_count: workspace ? 1 : 0,
        });
        expect(running.health.pid).not.toBe(child.pid);
        expect(command(["/bin/ps", "-p", String(running.health.pid), "-o", "command="])).toContain(
          join(dist, "ui-server.js"),
        );
        const home = await fetch(running.url);
        expect(home.status).toBe(200);
        expect(Buffer.from(await home.arrayBuffer())).toEqual(readFileSync(join(dist, "ui/index.html")));
        if (hasBook) {
          await expectBookChapter(running.url, dist);
          if (workspace) await checkBrowserDocs(running.url, workspace);
        } else {
          for (const path of ["/docs/", bookChapter]) {
            const response = await fetch(running.url + path);
            expect(response.status, path).toBe(503);
            expect(await response.text()).toMatch(/bun run build|install.*(complete|full).*package/i);
          }
        }
      } finally {
        child.kill();
        await running.outcome;
      }
    }

    expect(existsSync(f.registry)).toBe(false);
    await checkPackage(complete, true);
    await checkPackage(old, false);
    expect(existsSync(f.registry)).toBe(false);
    const workspace = workbench.workspace("docs-workspace");
    openTask(workspace.ledger!, "docs-task");
    command([launcher, "ui", "register", workspace.path]);
    await checkPackage(complete, true, "docs-workspace");
  } finally {
    await workbench.close();
    f.cleanup();
  }
}, 30_000);

test("C04 ordinary packaged commands and all help work without UI assets or runtime activity", () => {
  const f = adminFixture();
  try {
    const cliOnly = join(f.root, "cli-only");
    mkdirSync(join(cliOnly, "dist"), { recursive: true });
    const entry = join(cliOnly, "dist/cli.js");
    cpSync(packagedEntry, entry);
    cpSync(join(packageRoot, "kit.toml"), join(cliOnly, "kit.toml"));
    const script = readFileSync(entry, "utf8");
    expect(script).not.toMatch(/\/api\/(?:events|instances)|text\/event-stream|ResizeObserver/);
    const preload = join(f.root, "deny-unexpected-ui.ts");
    writeFileSync(
      preload,
      `const file = Bun.file.bind(Bun);
       Bun.file = (path, ...args) => {
         if (/ui-server\\.js|[\\/]dist[\\/]ui[\\/]|ui-registry\\.json/.test(String(path))) {
           throw new Error("Unexpected UI file access");
         }
         return file(path, ...args);
       };
       for (const operation of ["build", "spawn", "spawnSync", "serve"]) {
         Bun[operation] = () => { throw new Error("Unexpected runtime operation: " + operation); };
       }`,
    );
    for (const args of [
      ["--help"],
      ["ui", "--help"],
      ...[
        "serve",
        "install",
        "uninstall",
        "restart",
        "status",
        "register",
        "unregister",
        "list",
        "prune",
        "open",
      ].map((command) => ["ui", command, "--help"]),
      ["init", "--help"],
      ["sync", "--help"],
      ["rt", "--help"],
    ]) {
      const help = f.run(args, { entry, preload });
      expect(help.code, help.err).toBe(0);
      expect(help.out).toMatch(/usage/i);
      expect(help.err).toBe("");
      if (["init", "sync", "open"].some((command) => args.includes(command)))
        expect(help.out).toContain("--no-ui-register");
    }
    expect(
      JSON.parse(f.ok(["instance", "contract", "tech_stack", "--json"], { entry, preload })),
    ).toBeTruthy();
    const failed = f.run(["ui", "serve"], { entry });
    expect(failed.code).not.toBe(0);
    expect(failed.err).toMatch(/bun run build|FORGE_KIT_ROOT/);
    expect(existsSync(f.registry)).toBe(false);
    expect(existsSync(join(f.home, "Library"))).toBe(false);
    expect(readdirSync(f.work)).toEqual([]);
    expect(f.calls()).toEqual([]);
  } finally {
    f.cleanup();
  }
}, 20_000);

test("C04 managed sync copies only the CLI and resolves the service in the package lock", async () => {
  const f = adminFixture();
  const history = sandbox();
  try {
    const entry = packagedEntry;
    const older = join(historicalKit(history, "0.7.3"), "bin/forge");
    history.ok([older, "init", f.work]);
    const path = join(f.work, ".workbench/kit-lock.json");
    expect(JSON.parse(readFileSync(path, "utf8")).kit_version).toBe("0.7.3");
    f.ok(["sync", f.work], { entry });
    const dir = join(f.work, ".workbench/bin");
    expect(readdirSync(dir).sort()).toEqual(["cli.js", "forge"]);
    expect(readFileSync(join(dir, "cli.js"))).toEqual(readFileSync(entry));
    expect(JSON.parse(readFileSync(path, "utf8"))).toMatchObject({
      kit_root: packageRoot,
      kit_version: currentVersion,
    });
    const service = await serve(f, join(dir, "cli.js"), loopbackPort());
    try {
      const response = await fetch(service.url + "/api/instances");
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        instances: [expect.objectContaining({ root: realpathSync(f.work), kit_version: currentVersion })],
      });
    } finally {
      service.child.kill();
      await service.outcome;
    }
    expect(f.calls()).toEqual([]);
  } finally {
    history.cleanup();
    f.cleanup();
  }
}, 30_000);

test("C05 installed service uses one LaunchAgent, respects kit priority and observes health", async () => {
  const f = adminFixture();
  let observed: Awaited<ReturnType<typeof serve>> | undefined;
  try {
    const a = f.workspace("first", "First");
    f.ok(["ui", "register", a], { entry: packagedEntry });
    const registryEntries = f.read().instances;
    const alternative = join(f.root, "alternative");
    cpSync(packageRoot, alternative, { recursive: true });
    const kitAlias = join(f.root, "kit-alias");
    symlinkSync(alternative, kitAlias);
    const dev = join(f.root, "dev");
    mkdirSync(join(dev, "src/ui/http"), { recursive: true });
    cpSync(join(alternative, "kit.toml"), join(dev, "kit.toml"));
    writeFileSync(join(dev, "src/ui/http/server.ts"), "");
    expect(resolveUiResources({ env: { FORGE_KIT_ROOT: dev }, cwd: f.work })).toMatchObject({
      root: dev,
      entry: join(dev, "src/ui/http/server.ts"),
    });
    const domain = "gui/" + process.getuid?.();
    const label = "dev.forge-kit.ui";
    const agents = join(f.home, "Library/LaunchAgents");
    const plist = join(agents, label + ".plist");
    const port = loopbackPort();
    const options = { entry: packagedEntry };
    const absent = f.run(["ui", "restart"], options);
    expect(absent.code).not.toBe(0);
    expect(absent.err).toMatch(/install/);
    expect(f.calls()).toEqual([]);
    const install = ["ui", "install", "--port", String(port)];
    f.ok(install, { ...options, env: { ...f.env, FORGE_KIT_ROOT: kitAlias } });
    expect(f.read().service).toMatchObject({
      kit_root: alternative,
      kit_version: currentVersion,
      port,
    });
    const first = readFileSync(plist, "utf8");
    expect(first).toContain(`<key>Label</key><string>${label}</string>`);
    expect(first).toContain(`<string>${realpathSync(process.execPath)}</string>`);
    expect(first).toContain(`<string>${join(alternative, "dist/ui-server.js")}</string>`);
    expect(first).toMatch(
      new RegExp(
        `<string>--host</string>\\s*<string>127\\.0\\.0\\.1</string>\\s*<string>--port</string>\\s*<string>${port}</string>`,
      ),
    );
    expect(first).toContain(join(f.home, "Library/Logs/forge-kit-ui"));
    expect(readdirSync(agents)).toEqual([label + ".plist"]);
    expect(f.calls()).toContainEqual(["launchctl", "bootstrap", domain, plist]);

    f.ok(install, { ...options, cwd: alternative });
    expect(f.read().service.kit_root).toBe(packageRoot);
    expect(readFileSync(plist, "utf8")).toContain(
      `<string>${join(packageRoot, "dist/ui-server.js")}</string>`,
    );
    expect(readdirSync(agents)).toEqual([label + ".plist"]);
    observed = await serve(f, packagedEntry, port);
    await expectBookChapter(observed.url, join(packageRoot, "dist"));
    const health = await (await fetch(observed.url + "/api/health")).json();
    expect(health).toMatchObject({ instance_count: 1, active_sse_clients: 0, rss_bytes: expect.any(Number) });
    const statusEnv = { ...f.env, FAKE_LAUNCHCTL_PID: String(health.pid) };
    const [code, stdout, stderr] = await cliChild(
      f,
      packagedEntry,
      ["ui", "status", "--json"],
      f.work,
      statusEnv,
    ).outcome;
    expect(code, stderr).toBe(0);
    expect(stderr).toBe("");
    expect(JSON.parse(stdout)).toEqual({
      installed: true,
      running: true,
      pid: health.pid,
      url: `http://forge.localhost:${port}`,
      ip_url: `http://127.0.0.1:${port}`,
      instance_count: 1,
      active_sse_clients: 0,
      rss_bytes: expect.any(Number),
    });
    observed.child.kill();
    await observed.outcome;
    observed = undefined;
    expect(JSON.parse(f.ok(["ui", "status", "--json"], { ...options, env: statusEnv }))).toMatchObject({
      installed: true,
      running: true,
      pid: health.pid,
      instance_count: null,
      active_sse_clients: null,
      rss_bytes: null,
    });

    const beforeRestart = f.calls().length;
    f.ok(["ui", "restart"], options);
    expect(f.calls().slice(beforeRestart)).toEqual([["launchctl", "kickstart", "-k", `${domain}/${label}`]]);
    const failed = f.run(["ui", "uninstall"], {
      ...options,
      env: { ...f.env, FAKE_LAUNCHCTL_FAILURE: "bootout" },
    });
    expect(failed.code).not.toBe(0);
    expect(failed.err).toMatch(/present.*loaded.*retry/i);
    expect(existsSync(plist)).toBe(true);
    f.ok(["ui", "uninstall"], options);
    expect(f.calls()).toContainEqual(["launchctl", "bootout", domain, plist]);
    expect(existsSync(plist)).toBe(false);
    expect(f.read().instances).toEqual(registryEntries);

    const beforeUnsupported = f.calls().length;
    const linux = { ...options, env: { ...f.env, FAKE_UI_PLATFORM: "linux" } };
    for (const command of ["install", "uninstall", "restart", "status"]) {
      const unsupported = f.run(["ui", command], linux);
      expect(unsupported.code).not.toBe(0);
      expect(unsupported.err).toMatch(/macOS.*forge ui serve/);
    }
    expect(JSON.parse(f.ok(["ui", "list", "--json"], linux)).instances).toHaveLength(1);
    expect(f.calls().slice(beforeUnsupported)).toEqual([]);
  } finally {
    if (observed) {
      observed.child.kill();
      await observed.outcome;
    }
    f.cleanup();
  }
}, 30_000);

test("C05 frontend service startup is scoped, single-process and reports port conflicts", async () => {
  const f = adminFixture();
  try {
    const first = f.workspace("first", "First");
    const second = f.workspace("second", "Second");
    for (const root of [first, second]) f.ok(["ui", "register", root], { entry: packagedEntry });
    const before = readFileSync(f.registry);
    const port = loopbackPort();
    const service = await serve(f, packagedEntry, port);
    try {
      const instances = await (await fetch(service.url + "/api/instances")).json();
      expect(instances.instances.map((item: { root: string }) => item.root).sort()).toEqual(
        [first, second].sort(),
      );
      const collision = cliChild(f, packagedEntry, ["ui", "serve", "--port", String(port)]);
      let deadline: ReturnType<typeof setTimeout> | undefined;
      try {
        const result = await Promise.race([
          collision.outcome,
          new Promise<null>((resolve) => {
            deadline = setTimeout(() => resolve(null), 2500);
          }),
        ]);
        if (!result) throw new Error("A second Forge UI server did not reject the occupied port.");
        const [code, , diagnostic] = result;
        expect(code).not.toBe(0);
        expect(diagnostic).toMatch(/in use|occupied|EADDRINUSE|端口/i);
      } finally {
        clearTimeout(deadline);
        if (collision.child.exitCode === null) collision.child.kill();
        await collision.outcome;
      }
    } finally {
      service.child.kill();
      const [, output] = await service.outcome;
      expect(output).toContain(String(port));
    }
    const preview = await serve(f, packagedEntry, loopbackPort(), ["--cwd", first]);
    try {
      const response = await fetch(preview.url + "/api/instances");
      expect(await response.json()).toMatchObject({ instances: [{ id: "first", root: first }] });
      expect((await fetch(preview.url + "/api/instances/second/overview")).status).toBe(404);
      await expectBookChapter(preview.url, join(packageRoot, "dist"));
    } finally {
      preview.child.kill();
      await preview.outcome;
    }
    expect(readFileSync(f.registry)).toEqual(before);
    expect(f.calls()).toEqual([]);
  } finally {
    f.cleanup();
  }
}, 30_000);
