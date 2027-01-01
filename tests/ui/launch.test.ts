import { currentVersion } from "../helpers/current-version";
import { afterAll, beforeAll, expect, test } from "bun:test";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { delimiter, dirname, join } from "node:path";
import { parse, stringify } from "yaml";
import { sandbox } from "../helpers/sandbox";
import { launchBuild, launchdPath, launchFixture, launchReceipts } from "./launch-fixture";

let buildSandbox: ReturnType<typeof sandbox>;
let bundle: ReturnType<typeof launchBuild>;

beforeAll(() => {
  buildSandbox = sandbox();
  bundle = launchBuild(buildSandbox);
}, 60_000);
afterAll(() => buildSandbox?.cleanup());

test("C01 independently built artifacts keep service, session indexing and browser code outside the managed CLI", () => {
  expect(readdirSync(bundle.dist).sort()).toEqual([
    ".docs-output.json",
    "cli.js",
    "docs",
    "ui",
    "ui-server.js",
  ]);
  expect(readdirSync(join(bundle.dist, "ui")).sort()).toEqual(["app.css", "app.js", "index.html"]);
  const server = bundle.graphs.get("src/ui/http/server.ts");
  expect(server).toContain("src/ui/http/server.ts");
  expect(server?.some((path) => path.startsWith("src/ui/sessions/"))).toBe(true);
  expect(bundle.graphs.get("ui/src/main.tsx")).toContain("ui/src/main.tsx");
  const cli = bundle.graphs.get("src/bin/cli.ts");
  expect(cli).toContain("src/bin/cli.ts");
  expect(cli?.filter((path) => /^(?:docs\/|scripts\/build)/.test(path))).toEqual([]);
  expect(cli?.filter((path) => /(?:^|\/)node_modules\/(?:react|react-dom|preact)\//.test(path))).toEqual([]);
  // The CLI may launch and register the independent service using these shared entry modules.
  expect(cli?.filter((path) => /^(?:src\/)?ui\//.test(path)).sort()).toEqual([
    "src/ui/cli.ts",
    "src/ui/resources.ts",
    "src/ui/service.ts",
  ]);
  expect(cli?.filter((path) => /^src\/instance-registry\//.test(path)).sort()).toEqual([
    "src/instance-registry/auto-register.ts",
    "src/instance-registry/registry.ts",
    "src/instance-registry/response-redaction.ts",
  ]);
  const cliOutput = readFileSync(bundle.cli, "utf8");
  const serviceOutput = readFileSync(bundle.service, "utf8");
  const applicationOutput = readFileSync(join(bundle.dist, "ui/app.js"), "utf8");
  for (const marker of ["Forge UI listening on", "text/event-stream"]) {
    expect(serviceOutput).toContain(marker);
    expect(cliOutput).not.toContain(marker);
  }
  expect(applicationOutput).toContain("/api/instances");
  expect(cliOutput).not.toContain("/api/instances");
  expect(cli?.filter((path) => /^src\/ui\/(?:http|sessions)\//.test(path))).toEqual([]);
  expect(cliOutput).not.toMatch(/forge-kit 设计与架构档案|mdbook-mermaid|path_to_searchindex_js/);
  expect(cliOutput).not.toContain("ForgeKit：AI 时代的确定性开发工作流");
  const manifest = Bun.TOML.parse(readFileSync(join(bundle.root, "kit.toml"), "utf8")) as {
    kit: { version: string };
    managed: { bin_bundles: string[] };
  };
  const packageJson = JSON.parse(readFileSync(join(bundle.root, "package.json"), "utf8"));
  expect(manifest.kit.version).toBe(currentVersion);
  expect(manifest.managed.bin_bundles).toEqual(["cli.js"]);
  expect(packageJson.version).toBe(currentVersion);
});

test("C01 packaged CLI cold start performs no UI reads, observations or service startup", () => {
  const f = sandbox();
  try {
    const fixtureRoot = realpathSync(f.root);
    const root = join(fixtureRoot, "cli-only");
    const entry = join(root, "dist/cli.js");
    mkdirSync(dirname(entry), { recursive: true });
    copyFileSync(bundle.cli, entry);
    copyFileSync(join(bundle.root, "kit.toml"), join(root, "kit.toml"));
    const codex = join(fixtureRoot, "home/.codex/sessions");
    const registry = join(fixtureRoot, "fixture/ui-registry.json");
    const marker = join(fixtureRoot, "unexpected-ui-operation");
    const preload = join(fixtureRoot, "probe-cold-start.ts");
    mkdirSync(codex, { recursive: true });
    writeFileSync(
      preload,
      `import {mock} from "bun:test";
import * as fs from "node:fs";
const {appendFileSync} = fs;
const forbidden = ${JSON.stringify([dirname(codex), registry, join(root, "dist/ui"), join(root, "dist/docs"), join(root, "dist/ui-server.js")])};
const mark = (operation) => appendFileSync(${JSON.stringify(marker)}, operation + "\\n");
const watchPath = (original, operation) => function (path, ...rest) {
  const candidate = String(path);
  if (forbidden.some((root) => candidate === root || candidate.startsWith(root + "/"))) mark(operation);
  return original.call(this, path, ...rest);
};
const instrumented = {...fs};
for (const operation of ["lstatSync", "openSync", "opendirSync", "readFileSync", "readdirSync", "watch"])
  instrumented[operation] = watchPath(fs[operation], operation);
mock.module("node:fs", () => ({...instrumented, default: instrumented}));
Bun.file = watchPath(Bun.file, "file");
const serve = Bun.serve;
Bun.serve = (...args) => {
  mark("serve");
  return serve(...args);
};`,
    );
    f.env.FORGE_UI_REGISTRY = registry;
    f.env.FORGE_CODEX_SESSIONS_DIR = codex;
    const run = [process.execPath, "--preload", preload];
    f.ok([
      ...run,
      "-e",
      `import { lstatSync, opendirSync, watch } from "node:fs";
const path = ${JSON.stringify(codex)};
void Bun.file(path);
lstatSync(path);
opendirSync(path).closeSync();
watch(path, () => {}).close();
Bun.serve({hostname: "127.0.0.1", port: 0, fetch: () => new Response()}).stop(true);`,
    ]);
    expect(readFileSync(marker, "utf8").trim().split("\n")).toEqual([
      "file",
      "lstatSync",
      "opendirSync",
      "watch",
      "serve",
    ]);
    unlinkSync(marker);
    const result = f.run([...run, entry, "instance", "contract", "tech_stack", "--json"]);
    expect(result.code, result.err).toBe(0);
    expect(result.err).toBe("");
    expect(JSON.parse(result.out)).toBeTruthy();
    expect(existsSync(marker)).toBe(false);
  } finally {
    f.cleanup();
  }
});

test.skipIf(process.platform !== "darwin")(
  "C02 macOS LaunchAgent and independent service preserve action resolution with a minimal PATH",
  async () => {
    const f = await launchFixture();
    try {
      const label = "dev.forge-kit.ui";
      const plistPath = join(f.admin.home, "Library/LaunchAgents", label + ".plist");
      const rejected = [
        "relative/bin",
        "",
        join(f.admin.root, "tab\tpath"),
        join(f.admin.root, "bad\x01path"),
      ];
      const installPath = [f.installBin, ...rejected, f.installBin, "/usr/bin"].join(delimiter);
      const installEnv = { ...f.env, FAKE_UI_PLATFORM: "", PATH: installPath };
      const install = [
        f.bun,
        "--preload",
        f.admin.hostGuard,
        bundle.cli,
        "ui",
        "install",
        "--port",
        String(f.port),
      ];
      const result = Bun.spawnSync(install, { cwd: f.path, env: installEnv, timeout: 15_000 });
      expect(result.exitCode, result.stderr.toString()).toBe(0);
      const parsed = Bun.spawnSync(["/usr/bin/plutil", "-convert", "json", "-o", "-", plistPath], {
        env: f.env,
        timeout: 5000,
      });
      expect(parsed.exitCode, parsed.stderr.toString()).toBe(0);
      const plist = JSON.parse(parsed.stdout.toString()) as {
        Label: string;
        ProgramArguments: string[];
        EnvironmentVariables: { PATH: string; FORGE_UI_REGISTRY: string };
      };
      expect(plist.Label).toBe(label);
      expect(plist.ProgramArguments).toEqual([
        f.bun,
        bundle.service,
        "--host",
        "127.0.0.1",
        "--port",
        String(f.port),
      ]);
      expect(plist.EnvironmentVariables.FORGE_UI_REGISTRY).toBe(f.env.FORGE_UI_REGISTRY);
      const plistPathEntries = plist.EnvironmentVariables.PATH.split(delimiter);
      expect(plistPathEntries.toSorted()).toEqual(
        [
          f.installBin,
          dirname(f.bun),
          "/opt/homebrew/bin",
          "/usr/local/bin",
          "/usr/bin",
          "/bin",
          "/usr/sbin",
          "/sbin",
        ].toSorted(),
      );
      expect(f.admin.calls()).toContainEqual([
        "launchctl",
        "bootstrap",
        `gui/${process.getuid?.()}`,
        plistPath,
      ]);

      const argv = plist.ProgramArguments;
      const fullPath = [
        f.installBin,
        dirname(f.bun),
        "/opt/homebrew/bin",
        "/usr/local/bin",
        launchdPath,
      ].join(delimiter);
      const installedAction = f.action(f.installBin);
      const fromPlist = await launchReceipts(f, argv, { ...f.env, ...plist.EnvironmentVariables });
      const installControl = await launchReceipts(f, argv, { ...f.env, PATH: fullPath });
      expect(fromPlist).toEqual(installControl);
      unlinkSync(installedAction);

      const fallbackAction = f.action(dirname(f.bun));
      const control = await launchReceipts(f, argv, { ...f.env, PATH: fullPath });
      const minimal = { ...f.env, PATH: launchdPath };
      const direct = await launchReceipts(f, argv, minimal);
      expect(direct).toEqual(control);
      expect(fromPlist).toEqual(direct);
      expect(control.doctor).toEqual({ status: "healthy", issues: [] });
      expect(control.readiness!.attachments).toMatchObject([
        { head_sha: f.head, reason: null, result: expect.any(Object) },
      ]);
      expect(control.verify?.missing).toEqual([
        expect.stringMatching(/Missing completed verification for the configured environment and stages/),
      ]);

      unlinkSync(fallbackAction);
      const missing = await launchReceipts(f, argv, minimal);
      expect(missing.doctor).toEqual({
        status: "unavailable",
        issues: [
          {
            level: "error",
            check: "configuration",
            message: "Workbench configuration could not be verified. Check it locally and retry.",
          },
        ],
      });
      expect(missing.readiness).toEqual(direct.readiness);
      expect(missing.verify).toEqual(direct.verify);

      f.action(dirname(f.bun));
      const configPath = join(f.path, ".workbench/workbench.yaml");
      const config = parse(readFileSync(configPath, "utf8"));
      config.extensions.verification.stages = ["unknown-stage"];
      writeFileSync(configPath, stringify(config));
      const invalid = await launchReceipts(f, argv, minimal);
      const invalidReason = "The attached checkout or its locked inputs could not be verified safely.";
      expect(invalid.readiness!.attachments).toMatchObject([
        { head_sha: f.head, reason: invalidReason, result: null, state: "insufficient" },
      ]);
      expect(invalid.verify).toMatchObject({ state: "insufficient", missing: [invalidReason] });
      expect(existsSync(f.calls)).toBe(false);
      console.log(
        "C02 " +
          JSON.stringify({
            plistPathEntries,
            plistLaunchPath: plist.EnvironmentVariables.PATH,
            directLaunchPath: launchdPath,
            controlPath: fullPath,
            doctor: direct.doctor,
            verify: direct.verify?.missing,
            missingDoctor: missing.doctor.issues,
            missingVerify: missing.verify?.missing,
            invalidVerify: invalid.verify?.missing,
          }),
      );
    } finally {
      await f.close();
    }
  },
  60_000,
);
