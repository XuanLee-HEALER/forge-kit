import { expect, test } from "bun:test";
import { readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { candidate, discoveryFixture, type Reply } from "./session-discovery-fixture";
import { parentPid, row, terminal } from "./runtime-fixture";

const live = candidate(1);
const extra = candidate(2);
const failed = { script: 'console.error("unknown failure"); process.exit(1)' };
const malformed = { script: 'console.log("not JSON")' };

test("R01: exited terminals do not hide an older live candidate across sessions", async () => {
  const f = discoveryFixture();
  try {
    f.processes([live]);
    f.env.REX_BLOCK = extra.block;
    const replies = [
      { last_exit: { exit_code: 0 }, home: f.home },
      { foreground: null, foreground_pid: null },
      { foreground: null },
      { foreground_pid: null },
    ];
    for (const [index, value] of replies.entries()) {
      const listings = [
        f.observe(live),
        { selector: extra.selector, blocks: [{ block: extra.block, reply: { value } }] },
      ];
      f.roster(index % 2 ? listings : listings.reverse());
      f.assertTarget(await f.start("root-" + index), live);
      expect(f.calls().filter((args) => args.at(-1) === "program_status")).toEqual([]);
      f.seed([]);
    }
  } finally {
    f.cleanup();
  }
}, 30_000);

test("R02: reliably excluded blocks do not hide a candidate", async () => {
  const f = discoveryFixture();
  try {
    for (const [index, extraRows] of [
      [],
      [row(extra.identity.pid, 1, extra.identity.tty, "/fixture/sh")],
      [
        row(
          extra.identity.pid,
          1,
          extra.identity.tty,
          "/fixture/codex",
          extra.identity.pid,
          extra.identity.pid,
          "Z",
        ),
      ],
    ].entries()) {
      f.processes([live], extraRows);
      f.roster([f.observe(live), f.observe(extra)]);
      f.assertTarget(await f.start("root-" + index), live);
      expect(f.calls().filter((args) => args.at(-1) === "program_status")).toEqual([]);
      f.seed([]);
    }
    f.roster([
      f.observe(live),
      {
        selector: extra.selector,
        blocks: [
          {
            block: extra.block,
            reply: failed,
            inspect: {
              value: {
                session_id: extra.selector,
                block: { block_id: extra.block, flavor: "notes" },
                api: {
                  methods: { read: { description: "Read notes", input_schema: {}, output_schema: {} } },
                },
              },
            },
          },
        ],
      },
    ]);
    f.assertTarget(await f.start("non-terminal"), live);
    expect(f.calls().filter((args) => args.at(-1) === "program_status")).toEqual([]);
    f.seed([]);
    const initial = JSON.stringify({ blocks: [{ block_id: extra.block, window_id: extra.window }] });
    f.roster([
      f.observe(live),
      {
        selector: extra.selector,
        blocks: [{ block: extra.block, reply: failed }],
        reply: { script: "console.log(count === 1 ? " + JSON.stringify(initial) + " : '{\"blocks\":[]}')" },
      },
    ]);
    f.assertTarget(await f.start("disappeared"), live);
  } finally {
    f.cleanup();
  }
}, 30_000);

test("R03: incomplete terminal observation refuses selection and recovers the same record", async () => {
  const f = discoveryFixture();
  try {
    const pid = extra.identity.pid;
    const invalid: Reply[] = [
      failed,
      { script: "Bun.sleepSync(10_000)" },
      malformed,
      { value: [] },
      { value: { foreground_pid: "bad-pid" } },
      { value: { foreground_pid: pid + 1, foreground: { pid } } },
      { value: { foreground: 99 } },
      { value: { foreground: { pid }, child: { pid } } },
      { value: { foreground: { pid, cwd: f.rootDir }, child: { pid: pid + 1 } } },
    ];
    for (const [index, reply] of [...invalid, null].entries()) {
      f.processes([live, extra]);
      f.roster([
        f.observe(live),
        {
          selector: extra.selector,
          blocks: [{ block: extra.block, reply: reply ?? failed }],
          ...(reply === null && { reply: failed }),
        },
      ]);
      const id = "root-" + index;
      const first = await f.start(id);
      f.assertTarget(first);
      expect(f.calls().filter((args) => args.at(-1) === "program_status")).toEqual([]);
      f.processes([live]);
      f.roster([f.observe(live)]);
      const recovered = await f.start(id);
      f.assertTarget(recovered, live);
      expect(recovered).toMatchObject({ name: first.name, started_at: first.started_at });
      f.seed([]);
    }
  } finally {
    f.cleanup();
  }
}, 60_000);

test("R04: malformed or repeated IDs and unreliable global ps fail closed", async () => {
  const f = discoveryFixture();
  try {
    f.processes([live, extra]);
    const first = f.observe(live);
    const second = f.observe(extra);
    for (const [index, sessions] of [
      { sessions: {} },
      { sessions: [{ session_id: live.selector }, { session_id: "-bad" }] },
      { sessions: [{ session_id: live.selector }, { session_id: live.selector }] },
    ].entries()) {
      f.roster([first, second], { value: sessions });
      f.assertTarget(await f.start("session-" + index));
      expect(f.calls().flat()).not.toContain("-bad");
    }
    for (const [index, blocks] of [
      {},
      [{ block_id: "-bad" }],
      [{ block_id: extra.block }, { block_id: extra.block }],
      [{ block_id: live.block }],
    ].entries()) {
      f.roster([first, { ...second, reply: { value: { blocks } } }]);
      f.assertTarget(await f.start("block-" + index));
      expect(f.calls().flat()).not.toContain("-bad");
    }
    for (const [index, script] of ["exit 1", "printf 'bad ps row\\n'"].entries()) {
      f.processes([live]);
      const ps = join(f.bin, "ps");
      const reply = {
        script:
          "writeFileSync(" +
          JSON.stringify(ps) +
          "," +
          JSON.stringify("#!/bin/sh\n" + script + "\n") +
          "); console.log(JSON.stringify(" +
          JSON.stringify(terminal(f, live.identity.pid)) +
          "));",
      };
      f.roster([{ ...first, blocks: [{ block: live.block, reply }] }]);
      f.assertTarget(await f.start("ps-" + index));
    }
  } finally {
    f.cleanup();
  }
}, 30_000);
test("R05: two old panes plus one new resolves startup and resume regardless of enumeration", async () => {
  const f = discoveryFixture();
  try {
    const targets = [candidate(1, 660), candidate(2, 300), candidate(3, 60)];
    f.processes(targets);
    for (const source of ["startup", "resume"]) {
      for (const reversed of [false, true]) {
        const id = "root-" + source;
        const previous = f.record(id);
        f.seed(source === "resume" ? [previous] : []);
        if (reversed) delete f.env.REX_BLOCK;
        else f.env.REX_BLOCK = targets[0].block;
        const roster = targets.map((target) => f.observe(target));
        f.roster(reversed ? roster.reverse() : roster);
        const actual = await f.start(id, source);
        f.assertTarget(actual, targets[2]);
        if (source === "resume")
          expect(actual).toMatchObject({ name: previous.name, started_at: previous.started_at });
      }
    }
    const previous = f.record("compact-root", targets[0]);
    f.seed([previous]);
    f.roster([f.observe(targets[0]), f.observe(targets[2])]);
    const compact = await f.start("compact-root", "compact");
    f.assertTarget(compact);
    expect(f.calls().filter((args) => args.at(-1) === "program_status")).toEqual([]);
    expect(compact).toMatchObject({ name: previous.name, started_at: previous.started_at });
  } finally {
    f.cleanup();
  }
}, 30_000);

test("R06/R07: inclusive second-precision past window uses initial hook time", async () => {
  const f = discoveryFixture();
  try {
    for (const [index, ages] of [
      [121, 300],
      [-1, 300],
      [60, 30],
      [0, 300],
      [120, 300],
    ].entries()) {
      const targets = ages.map((age, i) => candidate(i + 1, age));
      f.processes(targets);
      f.roster(
        targets.map((target) => f.observe(target)),
        undefined,
        1500,
      );
      f.assertTarget(await f.start("root-" + index), index >= 3 ? targets[0] : undefined);
      f.seed([]);
    }
    const invalid = candidate(2);
    invalid.identity.started = "Sat Xxx 10 12:00:00 2026";
    f.processes([candidate(1, 60), invalid]);
    f.roster([f.observe(candidate(1, 60)), f.observe(invalid)]);
    f.assertTarget(await f.start("invalid-date"));
  } finally {
    f.cleanup();
  }
}, 30_000);

test("R08: occupied panes and outside-workbench candidates are excluded before selection", async () => {
  const f = discoveryFixture();
  try {
    const targets = [candidate(1, 300), candidate(2, 400), candidate(3, 60)];
    const first = f.record("occupied-new", targets[2]);
    const second = f.record("occupied-old", targets[1]);
    f.seed([first, second]);
    f.processes(targets);
    f.roster(targets.map((target) => f.observe(target)));
    const selected = await f.start("available");
    f.assertTarget(selected, targets[0]);
    f.assertTarget(await f.start("none"));
    expect(f.records().slice(0, 3)).toEqual([first, second, selected]);
    const occupied = targets.slice(0, 2).map((target, index) => f.record("old-" + index, target));
    f.seed(occupied);
    f.assertTarget(await f.start("available-new"), targets[2]);
    expect(f.records().slice(0, 2)).toEqual(occupied);
    f.seed([]);
    f.privateFile(
      "../home/.workbench/workbench.yaml",
      "name: Other Desk\nrepos: []\nledger:\n  enabled: true\n",
    );
    f.roster([f.observe(targets[0]), f.observe(targets[2], f.home)]);
    f.assertTarget(await f.start("inside"), targets[0]);
    f.seed([]);
    f.roster([f.observe(targets[2], f.home)]);
    f.assertTarget(await f.start("outside"));
  } finally {
    f.cleanup();
  }
}, 30_000);

test("R09: confirmation drift before publication or rename and recovery", async () => {
  const f = discoveryFixture();
  try {
    for (const mutation of ["pid", "cwd", "tty", "started"]) {
      for (const at of [2, 3]) {
        f.processes([live]);
        const table = join(f.root, "ps-table");
        const baseline = readFileSync(table, "utf8");
        const original = terminal(f, live.identity.pid);
        const changed =
          mutation === "pid"
            ? terminal(f, extra.identity.pid)
            : mutation === "cwd"
              ? terminal(f, live.identity.pid, f.home)
              : original;
        const drift =
          mutation === "tty"
            ? baseline.replace(live.identity.tty, "ttys444")
            : mutation === "started"
              ? baseline.replace(live.identity.started, candidate(1, 999).identity.started)
              : baseline;
        const id = "root-" + mutation + "-" + at;
        const reply = {
          script:
            "if (count >= " +
            at +
            ") { writeFileSync(" +
            JSON.stringify(table) +
            "," +
            JSON.stringify(drift) +
            "); console.log(JSON.stringify(" +
            JSON.stringify(changed) +
            ")); } else console.log(JSON.stringify(" +
            JSON.stringify(original) +
            "));",
        };
        f.roster([{ ...f.observe(live), blocks: [{ block: live.block, reply }] }]);
        const prior = await f.start(id);
        f.assertTarget(prior, at === 3 ? live : undefined, false);
        f.processes([live]);
        f.roster([f.observe(live)]);
        const recovered = await f.start(id);
        f.assertTarget(recovered, live);
        expect(recovered).toMatchObject({ name: prior.name, started_at: prior.started_at });
        f.seed([]);
      }
    }
  } finally {
    f.cleanup();
  }
}, 30_000);

test("R10: verified direct ancestor remains exempt from daemon discovery", async () => {
  const f = discoveryFixture();
  try {
    const direct = candidate(1);
    direct.identity.pid = parentPid;
    const candidates = [candidate(2, 60), candidate(3, 30)];
    f.processes(candidates);
    const table = join(f.root, "ps-table");
    writeFileSync(
      table,
      [
        row(
          parentPid,
          1,
          direct.identity.tty,
          "/fixture/codex",
          parentPid,
          parentPid,
          "S",
          direct.identity.started,
        ),
        ...candidates.map(({ identity: id }) => row(id.pid, 1, id.tty, "/fixture/codex")),
      ].join("\n") + "\n",
    );
    f.env.REX_BLOCK = direct.block;
    direct.selector = direct.block;
    f.roster([f.observe(direct), ...candidates.map((target) => f.observe(target))]);
    const first = await f.start("direct");
    f.assertTarget(first, direct);
    expect(f.calls()).not.toContainEqual(["session", "list", "--json"]);
    expect(f.calls().filter((args) => args.at(-1) === "program_status")).toEqual([]);
    const inode = statSync(f.registry).ino;
    f.assertTarget(await f.start("direct", "resume"), direct);
    expect(f.records()).toEqual([first]);
    expect(statSync(f.registry).ino).not.toBe(inode);
  } finally {
    f.cleanup();
  }
});

test("R10: concurrent startup with two new panes publishes distinct unbound records", async () => {
  const f = discoveryFixture();
  try {
    const targets = [candidate(1, 30), candidate(2, 60)];
    f.processes(targets);
    f.roster(targets.map((target) => f.observe(target)));
    const rows = await Promise.all([f.start("first", "startup", false), f.start("second", "startup", false)]);
    for (const row of rows) f.assertTarget(row);
    expect(f.records()).toHaveLength(2);
    expect(new Set(f.records().map((row) => row.name)).size).toBe(2);
    expect(f.calls()).toContainEqual(["session", "list", "--json"]);
  } finally {
    f.cleanup();
  }
}, 30_000);
