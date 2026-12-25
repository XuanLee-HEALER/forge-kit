import { expect, test } from "bun:test";
import { realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { snapshot } from "../helpers/ledger-snapshot";
import { approvalFixture, mainSession, openSpec, setupWorkbench } from "./approval-fixture";
import { cli, rexFixture } from "./fixture";
import { actionMock } from "./action-mock";

type Navigation = { workbench_root: string; observatory: string | null; tasks: Task[]; parents: Task[] };
type Task = {
  task_id: string;
  title: string;
  status: string;
  parent_task_id: string | null;
  gaps: string[];
  resources: { label: string; target: string }[];
};
const timeout = 90_000;

test(
  "T04-1/2 navigation is read-only, exposes only this workbench, and returns task gaps and existing resources",
  () => {
    const base = rexFixture();
    const other = rexFixture();
    try {
      const f = approvalFixture(base);
      setupWorkbench(other);
      openSpec(other, f.existingSpec);
      openSpec(other, "foreign-parent");
      const closed = "closed-parent";
      openSpec(f, closed);
      f.ok("ledger", "close", closed, "--force-incomplete", "--reason", "Fixture cleanup", "--no-archive");
      const candidate = f.existingSpec;
      const child = "fixture-child";
      f.ok(
        "ledger",
        "open",
        "--id",
        child,
        "--parent",
        candidate,
        "--title",
        "Child",
        "--depth",
        "targeted",
        "--endpoint",
        "local",
        "--session-id",
        "fixture-other-session",
      );
      const before = snapshot(f.work);
      const beforeBranches = f.git("branch", "--list");
      const nav = () => JSON.parse(f.ok("rex", "navigation", "--json")) as Navigation;
      const view = nav();
      expect(view.workbench_root).toBe(realpathSync(f.work));
      expect(view.observatory).toBeNull();
      expect(view.tasks.map(({ task_id }) => task_id).sort()).toEqual([f.task, candidate, child].sort());
      expect(view.parents.map(({ task_id }) => task_id).sort()).toEqual([f.task, candidate].sort());
      expect(view.tasks.find((t) => t.task_id === child)?.parent_task_id).toBe(candidate);
      const spec = view.tasks.find((t) => t.task_id === candidate)!;
      expect(spec.title).toBe(`Spec ${candidate}`);
      expect(spec.status).toBe("OPEN");
      expect(spec.gaps.length).toBeGreaterThan(0);
      expect(spec).toMatchObject({ brief: { child_count: 1, pending_absorb: 0, repos: [] } });
      const guidance = f.read(".agents/skills/subtask/SKILL.md");
      expect(guidance).toContain("rex do forge_select_parent --args");
      expect(guidance).toMatch(
        /原生面板选择则按返回的 task_id 同样重查[\s\S]*等待操作者确认增量要求与范围[\s\S]*收到这两次输入后才建独立短分支并开子账/,
      );
      expect(spec.resources.map((r) => r.target)).toContain(realpathSync(f.ssotPath));
      expect(spec.resources.map((r) => r.target)).not.toContain(
        realpathSync(join(other.work, ".workbench/specs", candidate, "ssot.md")),
      );
      const delivery = view.tasks.find((t) => t.task_id === f.task)!;
      expect(delivery.gaps.length).toBeGreaterThan(0);
      expect(delivery).toMatchObject({
        brief: {
          repos: [
            expect.objectContaining({
              repo: "service",
              branch: "feature",
              fat: expect.any(Object),
              reviews: expect.any(Array),
            }),
          ],
          child_count: 0,
          pending_absorb: 0,
        },
      });
      expect(delivery.resources.map((r) => r.target)).toContain(
        realpathSync(join(f.work, ".workbench/runs", f.task, "review.md")),
      );
      expect(f.git("branch", "--list")).toBe(beforeBranches);
      expect(snapshot(f.work)).toEqual(before);
      expect(f.calls()).toEqual([]);
      // A same-session split still fails through the ordinary ledger entry point.
      const refused = f.call(
        "ledger",
        "open",
        "--id",
        "invalid-split",
        "--parent",
        f.task,
        "--title",
        "Invalid split",
        "--depth",
        "targeted",
        "--endpoint",
        "local",
        "--session-id",
        mainSession,
      );
      expect(refused.code).not.toBe(0);
      expect(snapshot(f.work)).toEqual(before);
      // Simulate the parent disappearing from eligibility while its displayed selection is stale.
      f.ok("ledger", "close", f.task, "--force-incomplete", "--reason", "Fixture cleanup", "--no-archive");
      expect(nav().parents.map((t) => t.task_id)).not.toContain(f.task);
      const afterClose = snapshot(f.work);
      const stale = f.call(
        "ledger",
        "open",
        "--id",
        "stale-split",
        "--parent",
        f.task,
        "--title",
        "Stale split",
        "--depth",
        "targeted",
        "--endpoint",
        "local",
        "--session-id",
        "other-session",
      );
      expect(stale.code).not.toBe(0);
      expect(snapshot(f.work)).toEqual(afterClose);
      expect(f.git("branch", "--list")).toBe(beforeBranches);
    } finally {
      base.cleanup();
      other.cleanup();
    }
  },
  timeout,
);

test(
  "T04-3 empty navigation and invalid or missing Observatory registry report unavailable without opening a resource",
  () => {
    const f = rexFixture();
    try {
      setupWorkbench(f);
      const read = () => JSON.parse(f.ok("rex", "navigation", "--json")) as Navigation;
      expect(read()).toMatchObject({ tasks: [], parents: [], observatory: null });
      const registry = f.privateFile("../registry.json", "not a registry");
      f.env.FORGE_UI_REGISTRY = registry;
      expect(read()).toMatchObject({ tasks: [], parents: [], observatory: null });
      writeFileSync(registry, "{}");
      expect(read()).toMatchObject({ tasks: [], parents: [], observatory: null });
      expect(f.calls()).toEqual([]);
    } finally {
      f.cleanup();
    }
  },
  timeout,
);

test(
  "T04-1/3 native task, parent and Observatory Actions execute from installed init.lua with isolated navigation targets",
  async () => {
    const base = rexFixture();
    const other = rexFixture();
    let server: ReturnType<typeof Bun.spawn> | undefined;
    try {
      const f = approvalFixture(base);
      setupWorkbench(other);
      openSpec(other, f.existingSpec);
      const root = realpathSync(f.work);
      const otherRoot = realpathSync(other.work);
      const instances = [
        { id: "current-fixture", name: "Current", root, online: true },
        { id: "other-fixture", name: "Other", root: otherRoot, online: true },
      ];
      // A child process isolates the loopback service and uses an ephemeral port.
      const serverScript = f.privateFile(
        "../observatory-mock.ts",
        `
      const server=Bun.serve({hostname:"127.0.0.1",port:0,fetch(req){
        if(new URL(req.url).pathname!=="/api/instances") return new Response("missing",{status:404});
        return Response.json({instances:${JSON.stringify(instances)}});
      }});
      console.log(server.port);
    `,
      );
      server = Bun.spawn([process.execPath, serverScript], {
        cwd: f.work,
        env: f.env,
        stdout: "pipe",
        stderr: "pipe",
      });
      const reader = (server.stdout as ReadableStream<Uint8Array>).getReader();
      const first = await reader.read();
      reader.releaseLock();
      const port = Number(new TextDecoder().decode(first.value).trim());
      expect(port).toBeGreaterThan(0);
      const time = new Date().toISOString();
      f.env.FORGE_UI_REGISTRY = f.privateFile(
        "../ui-registry.json",
        JSON.stringify({
          schema_version: 1,
          service: { host: "127.0.0.1", port, kit_root: null, kit_version: null },
          instances: instances.map(({ online: _online, ...i }) => ({
            ...i,
            registered_at: time,
            last_seen_at: time,
          })),
        }),
      );
      const cliResult = Bun.spawnSync([process.execPath, cli, "rex", "navigation", "--json"], {
        env: f.env,
        cwd: f.work,
        timeout: 10_000,
      });
      expect(cliResult.exitCode, cliResult.stderr.toString()).toBe(0);
      const navigation = JSON.parse(cliResult.stdout.toString()) as Navigation;
      const baseUrl = `http://forge.localhost:${port}/w/current-fixture`;
      expect(navigation.observatory).toBe(baseUrl);
      const spec = navigation.tasks.find((item) => item.task_id === f.existingSpec)!;
      const delivery = navigation.tasks.find((item) => item.task_id === f.task)!;
      expect(spec.resources).toContainEqual({
        label: "Observatory",
        target: baseUrl + "/tasks/" + f.existingSpec,
      });
      expect(JSON.stringify(navigation)).not.toContain("other-fixture");
      f.install();
      const before = snapshot(f.work);
      const branches = f.git("branch", "--list");
      const run = (action: string, choices: string[], extra: Record<string, unknown> = {}) =>
        actionMock(f, { action, root, navigation, choices, ...extra });
      const targets = [
        [spec.task_id, "ssot.md", realpathSync(f.ssotPath)],
        [delivery.task_id, "review.md", realpathSync(join(f.work, ".workbench/runs", f.task, "review.md"))],
        [spec.task_id, "Observatory", baseUrl + "/tasks/" + spec.task_id],
      ];
      for (const [task, label, target] of targets) {
        const result = run("forge_task_status", [task, label]);
        expect(result.result.status).toBe("opened");
        expect(result.opened).toEqual([target]);
        expect(result.names).toEqual([
          "forge_approve",
          "forge_ask_input",
          "forge_ask_pick",
          "forge_open_observatory",
          "forge_select_parent",
          "forge_task_status",
        ]);
        const allPicks = JSON.stringify(result.trace.filter((event) => event.kind === "pick"));
        for (const item of navigation.tasks) {
          expect(allPicks).toContain(item.task_id);
          expect(allPicks).toContain(item.title);
        }
        expect(allPicks).not.toContain(otherRoot);
        expect(result.writes).toEqual([]);
      }
      expect(run("forge_open_observatory", []).opened).toEqual([baseUrl]);
      expect(
        run("forge_open_observatory", [], { args: { cwd: root, task_id: spec.task_id } }).opened,
      ).toEqual([baseUrl + "/tasks/" + spec.task_id]);
      const parent = run("forge_select_parent", [spec.task_id]);
      expect(parent.result).toMatchObject({
        status: "answered",
        task_id: spec.task_id,
        task: {
          task_id: spec.task_id,
          title: spec.title,
          status: spec.status,
          gaps: spec.gaps,
          resources: spec.resources,
        },
      });
      expect(parent.opened).toEqual([]);
      const parentPicker = JSON.stringify(parent.trace.filter((event) => event.kind === "pick"));
      expect(parentPicker).toContain("service:feature");
      expect(parentPicker).toContain("FAT");
      expect(parentPicker).toContain("Review");
      expect(parentPicker).toContain("Pending absorption");
      for (const [action, extra, expected] of [
        ["forge_select_parent", { failure: "cancel-first" }, "cancelled"],
        ["forge_select_parent", { change_navigation: { ...navigation, parents: [] } }, "unavailable"],
        ["forge_task_status", { change_navigation: { ...navigation, tasks: [] } }, "unavailable"],
        ["forge_open_observatory", { navigation: { ...navigation, observatory: null } }, "unavailable"],
        ["forge_open_observatory", { args: { cwd: root, task_id: "foreign-task" } }, "unavailable"],
        ["forge_select_parent", { navigation: { ...navigation, parents: [] } }, "no_candidates"],
      ] as const) {
        const failure = run(action, [spec.task_id], extra);
        expect(failure.result.status).toBe(expected);
        expect(failure.opened).toEqual([]);
        expect(failure.writes).toEqual([]);
      }
      const openFailure = run("forge_open_observatory", [], { failure: "open-failed" });
      expect(openFailure.result.status).toBe("failed");
      expect(openFailure.opened).toEqual([baseUrl]);
      expect(run("forge_open_observatory", []).result.status).toBe("opened");
      expect(snapshot(f.work)).toEqual(before);
      expect(f.git("branch", "--list")).toBe(branches);
    } finally {
      server?.kill();
      if (server) await server.exited;
      base.cleanup();
      other.cleanup();
    }
  },
  timeout,
);
