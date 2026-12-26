import { expect, test } from "bun:test";
import { mkdirSync, realpathSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { actionMock } from "./action-mock";
import { setupWorkbench } from "./approval-fixture";
import { rexFixture } from "./fixture";

test("runtime T02/T05/T07: every installed Action validates terminal directory and only CLI questions may use cwd", () => {
  const f = rexFixture();
  const other = rexFixture();
  try {
    setupWorkbench(f);
    setupWorkbench(other);
    f.install();
    const root = realpathSync(f.work);
    const foreign = realpathSync(other.work);
    const space = join(root, "with space"),
      literal = join(root, "literal %20");
    mkdirSync(space);
    mkdirSync(literal);
    const directories = { [root]: root, [space]: root, [literal]: root, [foreign]: foreign };
    const task = {
      task_id: "test-task",
      title: "Fixture",
      status: "OPEN",
      endpoint: "local",
      resources: [{ label: "Scope", target: root + "/scope.md" }],
    };
    const actions = [
      "forge_ask_pick",
      "forge_ask_input",
      "forge_approve",
      "forge_task_status",
      "forge_open_observatory",
      "forge_select_parent",
    ];
    const scenario = {
      root,
      hostname: hostname(),
      directories,
      pending: { workbench_root: root, pending: [], revocable: [] },
      navigation: {
        workbench_root: root,
        tasks: [task],
        parents: [task],
        observatory: root + "/observatory",
      },
      args: {
        cwd: root,
        timeout: 1,
        question: { question: "Fixture", options: [{ id: "one", label: "One" }] },
      },
      input: "text",
    };
    function run(action: string, extra: Record<string, unknown>) {
      return actionMock(f, {
        ...scenario,
        action,
        choices: action === "forge_ask_pick" ? ["one"] : ["test-task", "1"],
        ...extra,
      });
    }
    const positive = [
      [{ cwd: root }, { foreground: { cwd: root } }],
      [{ cwd: space }, { foreground: { cwd: space } }],
      [{ cwd: pathToFileURL(root).href }, { foreground: { cwd: root } }],
      [{ cwd: pathToFileURL(root).href.replace("file://", "file://localhost") }, {}],
      [{ cwd: pathToFileURL(root).href.replace("file://", `file://${hostname()}`) }, {}],
      [{ cwd: pathToFileURL(space).href }, { foreground: { cwd: space } }],
      [{ cwd: pathToFileURL(literal).href }, { foreground: { cwd: literal } }],
      [{ cwd: literal }, {}],
      [{}, { foreground: { cwd: root } }],
    ] as const;
    const expected = ["answered", "answered", "no_candidates", "opened", "opened", "answered"];
    for (const [pwd, process] of positive) {
      for (const [index, action] of actions.entries()) {
        const trace = run(action, { pwd, process });
        expect(trace.result.status, action + " " + JSON.stringify(pwd)).toBe(expected[index]);
        expect(trace.writes).toEqual([]);
        const cwd =
          "foreground" in process
            ? process.foreground.cwd
            : "cwd" in pwd && pwd.cwd.includes("literal")
              ? literal
              : root;
        expect(trace.trace.some((event) => event.kind === "cwd" && event.value === cwd)).toBe(true);
      }
    }
    const negative = [
      ...[
        "file://remote.invalid" + root,
        pathToFileURL(root).href + "?query",
        pathToFileURL(root).href + "#fragment",
        pathToFileURL(root).href + "/%00",
        pathToFileURL(root).href + "/%",
        pathToFileURL(root).href + "/%GG",
        "relative",
        "file://localhost",
        space,
        foreign,
        root + "/missing",
      ].map((cwd) => [{ cwd }, { foreground: { cwd: root } }]),
      [{ cwd: foreign }, { foreground: { cwd: foreign } }],
      [{ cwd: root }, { foreground: { cwd: foreign } }],
      [{}, {}],
      [{}, { child: { cwd: root } }],
      [{}, { foreground: { cwd: root + "/missing" } }],
      [{ cwd: root }, { foreground: { cwd: root + "/missing" } }],
      [{}, { foreground: { cwd: "relative" } }],
      [{ cwd: root }, { foreground: { cwd: "relative" } }],
      [{ cwd: root, path: space }, { foreground: { cwd: root } }],
    ];
    for (const [pwd, process] of negative) {
      for (const action of actions) {
        const trace = run(action, { pwd, process });
        expect(trace.result.status, action + " " + JSON.stringify({ pwd, process })).toBe("failed");
        expect(trace.writes).toEqual([]);
        expect(trace.opened).toEqual([]);
        expect(trace.trace.some((event) => event.kind === "pick" || event.kind === "input")).toBe(false);
      }
    }
    for (const origin of ["api", "key", "palette", "cli"]) {
      for (const action of actions) {
        const trace = run(action, {
          ctx: { session_id: "rex-session", origin, client_id: "fixture-client" },
          pwd: {},
          process: {},
        });
        const ask = origin === "cli" && action.startsWith("forge_ask");
        expect(trace.result.status).toBe(ask ? "answered" : "failed");
        expect(trace.writes).toEqual([]);
        expect(trace.opened).toEqual([]);
      }
    }
    for (const action of actions.slice(0, 2)) {
      const local = { origin: "cli", session_id: "rex-session" };
      const server = { ...local, server: "remote" };
      for (const probe of [true, false]) {
        for (const [ctx, cwd, expected] of [
          [local, root, probe ? "unverified" : "answered"],
          [server, root, "failed"],
          [local, "relative", "failed"],
          [local, f.home, "failed"],
        ] as const) {
          const trace = run(action, { ctx, args: { ...scenario.args, cwd, probe } });
          expect(trace.result.status, JSON.stringify({ action, ctx, cwd, probe })).toBe(expected);
          expect(
            trace.trace.filter((event) => ["pick", "input"].includes(event.kind)).map((event) => event.kind),
          ).toEqual(expected === "answered" ? [action === "forge_ask_pick" ? "pick" : "input"] : []);
          if (probe || expected === "failed") expect(trace.result).not.toHaveProperty("answer");
          else
            expect(trace.result).toMatchObject({
              answer:
                action === "forge_ask_pick"
                  ? { kind: "option", option_id: "one", label: "One" }
                  : { kind: "text", text: "text" },
            });
          expect(trace.writes).toEqual([]);
          expect(trace.opened).toEqual([]);
        }
      }
    }
  } finally {
    f.cleanup();
    other.cleanup();
  }
}, 90_000);
