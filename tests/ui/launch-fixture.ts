import { currentVersion } from "../helpers/current-version";
import { expect } from "bun:test";
import { constants, copyFileSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { stringify } from "yaml";
import { sha256Hex } from "../../src/shared/hash";
import { CORE_SKILLS } from "../../src/assets/skills";
import { skillDocument } from "../../src/assets/skills";
import type { Overview, TaskDetail } from "../../ui/src/contracts";
import { runDocsBuild } from "../helpers/docs-build";
import { kit, type Sandbox } from "../helpers/sandbox";
import { adminFixture } from "./admin-fixture";
import { expectBookChapter } from "./docs-fixture";
import { httpFixture, instancePath, taskPath, writeFixtureFile } from "./http-fixture";

/** Run the production build with a passive source-loading probe for each entry point. */
export function launchBuild(s: Sandbox) {
  const root = join(realpathSync(s.root), "candidate");
  const dist = join(root, "dist");
  mkdirSync(root);
  for (const name of ["kit.toml", "package.json"]) copyFileSync(join(kit, name), join(root, name));
  const graphPath = join(s.root, "entry-sources.jsonl");
  const preload = join(s.root, "record-entry-sources.ts");
  writeFileSync(
    preload,
    `import {appendFileSync} from "node:fs";
import {relative} from "node:path";
const build = Bun.build.bind(Bun);
Bun.build = async (options) => {
  const project = ${JSON.stringify(kit)};
  const sources = new Set();
  const result = await build({
    ...options,
    plugins: [...(options.plugins ?? []), {
      name: "fixture-entry-sources",
      setup(builder) {
        builder.onLoad({filter: /\\.[cm]?[jt]sx?$/}, ({path}) => {
          sources.add(relative(project, path));
        });
      },
    }],
  });
  appendFileSync(${JSON.stringify(graphPath)}, JSON.stringify({
    entry: relative(project, options.entrypoints[0]),
    sources: [...sources],
  }) + "\\n");
  return result;
};`,
  );
  runDocsBuild(s, ["--preload", preload, join(kit, "scripts/build.ts"), dist], kit);
  const graphs = new Map<string, string[]>();
  for (const line of readFileSync(graphPath, "utf8").trim().split("\n")) {
    const { entry, sources } = JSON.parse(line) as { entry: string; sources: string[] };
    graphs.set(entry, sources);
  }
  return { root, dist, graphs, cli: join(dist, "cli.js"), service: join(dist, "ui-server.js") };
}

function loopbackPort() {
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const port = server.port!;
  server.stop(true);
  return port;
}

const instance = "launch-fixture";
const taskId = "launch-fixture";
const branch = "feature";
const commandName = "forge-ui-launch-fixture-action";
export const launchdPath = "/usr/bin:/bin:/usr/sbin:/sbin";

/** Prepare one registered, attached task whose verification action resolves only by name. */
export async function launchFixture() {
  const admin = adminFixture();
  const http = httpFixture();
  const bun = join(admin.root, "bun-copy/bun");
  const codex = join(admin.root, "codex");
  const installBin = join(admin.root, "install & <tools> \"quoted\" 'path'");
  const calls = join(admin.root, "unexpected-launch-action");
  const env = {
    ...admin.env,
    CODEX_HOME: codex,
    FORGE_CODEX_SESSIONS_DIR: join(codex, "sessions"),
    FORGE_UI_REGISTRY: http.registryPath,
  };
  try {
    mkdirSync(dirname(bun));
    copyFileSync(process.execPath, bun, constants.COPYFILE_FICLONE);
    expect(realpathSync(bun)).toBe(bun);
    mkdirSync(env.FORGE_CODEX_SESSIONS_DIR, { recursive: true });
    mkdirSync(installBin);

    const { path, ledger } = http.workspace(instance);
    const installedSkills: Record<string, string> = {};
    for (const skill of CORE_SKILLS) {
      const document = skillDocument(skill);
      const bytes = readFileSync(join(kit, "core", document));
      writeFixtureFile(join(path, document), bytes);
      installedSkills[document] = sha256Hex(bytes);
    }
    writeFixtureFile(
      join(path, ".workbench/kit-lock.json"),
      JSON.stringify({ kit_version: currentVersion, managed_files: installedSkills }),
    );
    const repo = join(path, "app");
    mkdirSync(repo);
    const git = (...args: string[]) => {
      const result = Bun.spawnSync(["git", "-C", repo, ...args], { cwd: repo, env });
      expect(result.exitCode, result.stderr.toString()).toBe(0);
      return result.stdout.toString();
    };
    git("init", "-b", branch);
    git("config", "user.name", "Fixture");
    git("config", "user.email", "fixture@example.invalid");
    writeFixtureFile(join(repo, "README.txt"), "Fixture input\n");
    git("add", "--", "README.txt");
    git("commit", "-m", "Fixture commit");
    const head = git("rev-parse", "HEAD").trim();
    writeFixtureFile(
      join(path, ".workbench/workbench.yaml"),
      stringify({
        name: instance,
        repos: ["app"],
        extensions: {
          verification: { environment: "isolated", stages: ["check"] },
          stages: { check: { action: "check" } },
          actions: { check: { purpose: "verify", argv: [commandName], cwd: "app", inputs: ["README.txt"] } },
        },
      }),
    );
    ledger!.openTask({
      task_id: taskId,
      workflow_version: "0.5",
      title: "Launch PATH fixture",
      endpoint: "pr",
      depth: "targeted",
    });
    ledger!.attachRepo({
      task_id: taskId,
      repo: "app",
      branch,
      worktree: repo,
      base_sha: head,
      head_sha: head,
    });
    http.registry();
    const port = loopbackPort();

    function action(directory: string) {
      const path = join(directory, commandName);
      writeFileSync(path, `#!/bin/sh\nprintf '%s\\n' invoked >> "${calls}"\nexit 93\n`, { mode: 0o755 });
      return path;
    }
    return {
      admin,
      bun,
      env,
      installBin,
      path,
      port,
      calls,
      action,
      head,
      async close() {
        await http.close();
        admin.cleanup();
      },
    };
  } catch (error) {
    await http.close();
    admin.cleanup();
    throw error;
  }
}

async function response<T>(url: string): Promise<T> {
  const result = await fetch(url, { signal: AbortSignal.timeout(15_000) });
  expect(result.status, new URL(url).pathname).toBe(200);
  return result.json() as Promise<T>;
}

/** Check the distributed chapter and read both gate projections from the installed service entry. */
export async function launchReceipts(
  fixture: Awaited<ReturnType<typeof launchFixture>>,
  argv: string[],
  env: NodeJS.ProcessEnv,
) {
  const child = Bun.spawn(argv, {
    cwd: fixture.path,
    env,
    stdout: "pipe",
    stderr: "pipe",
  });
  const stdout = new Response(child.stdout).text();
  const stderr = new Response(child.stderr).text();
  const base = `http://127.0.0.1:${fixture.port}`;
  try {
    const deadline = performance.now() + 8000;
    while (child.exitCode === null && performance.now() < deadline) {
      const health = await fetch(base + "/api/health", { signal: AbortSignal.timeout(300) })
        .then((response) => response.json())
        .catch(() => null);
      if (health?.pid === child.pid && health.status === "running") {
        const [overview, detail] = await Promise.all([
          response<Overview>(base + instancePath(instance) + "/overview"),
          response<TaskDetail>(base + taskPath(instance, taskId)),
          expectBookChapter(base, dirname(argv[1])),
        ]);
        expect(detail.task.task_id).toBe(taskId);
        expect(overview.active_tasks).toHaveLength(1);
        expect(overview.active_tasks[0].readiness).toEqual(detail.readiness!);
        const { status, issues } = overview.doctor;
        return {
          doctor: { status, issues },
          readiness: detail.readiness,
          verify: detail.stages.find((stage) => stage.id === "verify"),
        };
      }
      await Bun.sleep(30);
    }
    child.kill();
    throw new Error(`No fixture health response: ${await stdout}${await stderr}`);
  } finally {
    if (child.exitCode === null) child.kill();
    await Promise.all([child.exited, stdout, stderr]);
  }
}
