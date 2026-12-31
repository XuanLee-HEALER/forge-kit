import { expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  candidate,
  type Candidate,
  discoveryFixture,
  type Observation,
  startTime,
} from "./session-discovery-fixture";
import { terminal } from "./runtime-fixture";

const a = candidate(1);
const b = candidate(2);
const c = candidate(3);
const named = "fixture-desk-0109-102";
const recent = candidate(2, 60);
const active = (target: Candidate, changes: Record<string, unknown> = {}) => ({
  app: "codex",
  effective_app: "codex",
  owner: { pid: target.identity.pid, name: "codex" },
  state: "working",
  updated_at: new Date(startTime).toISOString(),
  ...changes,
});
const status = (...records: unknown[]): Observation["status"] => ({ value: { records } });
const failed = { script: "process.exit(1)" };
type Pane = { target: Candidate; options?: Partial<Observation> };
const pane = (target: Candidate, options?: Partial<Observation>): Pane => ({ target, options });
type Fixture = ReturnType<typeof discoveryFixture>;
const stateCalls = (f: Fixture) => f.calls().filter((args) => args.at(-1) === "program_status");
const listings = (f: Fixture, panes: Pane[]) =>
  panes.map(({ target, options }) => f.observe(target, f.rootDir, options));
const history = (f: Fixture) => [
  { ...f.record("historical"), name: "custom-session-name" },
  { ...f.record("other-workbench"), name: "external-name", workbench_root: f.home, cwd: f.home },
];
async function scenario(
  f: Fixture,
  panes: Pane[],
  expected?: Candidate,
  source = "startup",
  expectedCalls = panes.length,
) {
  const prior = history(f);
  f.seed(prior);
  f.processes(panes.map(({ target }) => target));
  f.roster(listings(f, panes));
  const result = await f.start("new-root", source);
  f.assertTarget(result, expected);
  expect(result).toMatchObject({
    name: "fixture-desk-0110-01",
    started_at: new Date(startTime).toISOString(),
    session_id: "new-root",
  });
  expect(f.records()).toEqual([...prior, result]);
  expect(stateCalls(f)).toHaveLength(expectedCalls);
  const requests = f.requests().filter(({ command }) => command === "rex");
  expect(requests.filter(({ args }) => args.at(-1) === "program_status")).toHaveLength(expectedCalls);
  for (const request of requests) {
    expect(request.timeout).toBeGreaterThan(0);
    const deadline = request.locked ? request.lockStarted! + 950 : startTime + 2500;
    expect(request.started + request.timeout).toBeLessThanOrEqual(deadline);
    if (request.args.at(-1) === "program_status") expect(request.locked).toBe(false);
  }
  expect(
    requests.filter(
      ({ args, locked }) => locked && args[0] === "-s" && args[2] === "block" && args[3] === "list",
    ),
  ).toHaveLength(expected ? 2 : 0);
  expect(
    f
      .calls()
      .filter(
        (args) =>
          args[0] === "-s" && args[1].startsWith("session-") && args[2] === "block" && args[3] === "list",
      ),
  ).toHaveLength(panes.length);
  return result;
}

test("T01/T10: absence, single candidate and compact retain the previous contract and no status calls", async () => {
  const f = discoveryFixture();
  try {
    await scenario(f, [], undefined, "startup", 0);
    await scenario(f, [pane(a)], a, "startup", 0);
    await scenario(f, [pane(a)], a, "compact", 0);
    for (const panes of [
      [pane(a, { status: status(active(a)) }), pane(b)],
      [pane(a, { label: named }), pane(b)],
      [pane(a), pane(recent)],
    ])
      await scenario(f, panes, undefined, "compact", 0);
  } finally {
    f.cleanup();
  }
}, 30_000);

test("T02: live occupation excluded before state requests; released identity does not migrate history", async () => {
  const f = discoveryFixture();
  try {
    const occupied = f.record("occupied", a);
    f.processes([a, b]);
    f.roster(listings(f, [pane(a, { status: status(active(a)) }), pane(b)]));
    f.seed([occupied]);
    f.assertTarget(await f.start("new-root"), b);
    expect(stateCalls(f)).toEqual([]);
    expect(f.records()[0]).toEqual(occupied);
    f.seed([occupied, f.record("second", b)]);
    f.assertTarget(await f.start("new-root"));
    expect(stateCalls(f)).toEqual([]);
    f.seed([{ ...occupied, process: { ...a.identity, started: candidate(1, 900).identity.started } }]);
    const stale = f.records()[0];
    f.assertTarget(await f.start("new-root"), a);
    expect(stateCalls(f)).toHaveLength(2);
    expect(f.records()[0]).toEqual(stale);
    f.seed([occupied]);
    f.env.REX_FIXTURE_ARGV = JSON.stringify({ [a.identity.pid]: null });
    f.assertTarget(await f.start("new-root"));
    expect(stateCalls(f)).toEqual([]);
    expect(f.records()[0]).toEqual(occupied);
    // The prior owner may be different from the currently observed foreground.
    const uncertainOwner = { ...occupied, process: c.identity };
    f.seed([uncertainOwner]);
    f.processes([a, b, c]);
    f.env.REX_FIXTURE_ARGV = JSON.stringify({ [c.identity.pid]: null });
    f.assertTarget(await f.start("unknown-owner"));
    expect(stateCalls(f)).toEqual([]);
    expect(f.records()[0]).toEqual(uncertainOwner);
  } finally {
    f.cleanup();
  }
}, 30_000);

function permutations<T>(items: T[]): T[][] {
  if (!items.length) return [[]];
  return items.flatMap((item, i) =>
    permutations(items.filter((_, j) => i !== j)).map((rest) => [item, ...rest]),
  );
}

test("T03/T04/T05: layer precedence, conflicts and unique per-pane evidence independent of enumerated sessions", async () => {
  const f = discoveryFixture();
  try {
    const oldNamed = pane(a, { label: named, status: status(active(a, { state: "idle" })) });
    const historical = pane(b, {
      label: "custom-session-name",
      status: status(active(b, { updated_at: "2025-12-31T00:00:00Z" })),
    });
    const shell = pane(c, { label: "custom shell title" });
    for (const order of permutations([oldNamed, historical, shell])) await scenario(f, order, c);
    const cases: [Pane[], Candidate?][] = [
      [[pane(a, { label: named, status: status(active(a)) }), pane(recent)], a],
      [[pane(a), pane(b, { status: status(active(b)) })], b],
      [
        [
          pane(a, { label: named, status: status(active(a)) }),
          pane(recent, { status: status(active(recent)) }),
        ],
      ],
      [[pane(a, { status: status(active(a), active(a, { state: "done" }), active(a)) }), pane(b)], a],
      [[pane(a), pane(b)]],
    ];
    for (const [panes, expected] of cases) {
      for (const order of permutations(panes)) await scenario(f, order, expected);
    }
    await scenario(f, [pane(a, { label: named }), pane(b, { label: "external-name" })], b);
  } finally {
    f.cleanup();
  }
}, 90_000);

test("T06: exact time bounds, six-digit fractional seconds, offset and identity semantics", async () => {
  const f = discoveryFixture();
  try {
    const samples: [string, boolean][] = [
      ["2026-01-10T11:59:55.750000Z", true],
      ["2026-01-10T12:00:05.750000Z", true],
      ["2026-01-10T11:59:55.749000Z", false],
      ["2026-01-10T12:00:05.751000Z", false],
      ["2026-01-10T11:59:55.751000Z", true],
      ["2026-01-10T12:00:05.749000Z", true],
      ["2026-01-10T11:59:55.749999Z", false],
      ["2026-01-10T12:00:05.750001Z", false],
      ["2026-01-10T14:00:05.750000+02:00", true],
      ["2026-01-10T07:00:05.750001-05:00", false],
    ];
    for (const [updated_at, hits] of samples)
      await scenario(
        f,
        [pane(a, { label: named, status: status(active(a, { updated_at })) }), pane(b)],
        hits ? a : b,
      );
    for (const state of ["idle", "done"])
      await scenario(f, [pane(a, { label: named, status: status(active(a, { state })) }), pane(b)], b);
    const otherApp = { app: "other", effective_app: "other", owner: { pid: 12345, name: "other" } };
    await scenario(f, [pane(a, { label: named, status: status(active(a, otherApp)) }), pane(b)], b);
  } finally {
    f.cleanup();
  }
}, 90_000);

test("R05: valid sibling states preserve unique shell binding and conflicting evidence still rejects", async () => {
  const f = discoveryFixture();
  try {
    const unrelated = { state: "working", updated_at: new Date(startTime).toISOString() };
    for (const reply of [
      ...["blocked", "error", "unknown"].map((state) => status(active(a, { state }))),
      status(unrelated, { ...unrelated, owner: null }),
    ]) {
      for (const order of permutations([pane(a, { label: named, status: reply }), pane(b)])) {
        await scenario(f, order, b);
      }
    }
    for (const [reply, expected] of [
      [status(active(a), unrelated), a],
      [status(active(a)), undefined],
    ] as const) {
      const shell = expected ? pane(b) : pane(b, { status: status(active(b)) });
      for (const order of permutations([pane(a, { label: named, status: reply }), shell])) {
        await scenario(f, order, expected);
      }
    }
    for (const invalid of [status({ state: "blocked" }), status({ ...unrelated, app: "codex" })]) {
      const sibling = pane(a, { label: named, status: invalid });
      await scenario(f, [pane(b), sibling]);
      await scenario(
        f,
        [pane(b), pane(a, { label: named, status: status(active(a, { state: "blocked" })) })],
        b,
      );
    }
  } finally {
    f.cleanup();
  }
}, 90_000);

test("T07/T08: invalid labels cannot unlock time fallback; time fallback considers original set", async () => {
  const f = discoveryFixture();
  try {
    for (const label of [undefined, 12, "", "  ", "bad\nlabel"]) {
      for (const target of [b, recent])
        await scenario(f, [pane(a, { label: named }), pane(target, { label })]);
    }
    for (const [age, hit] of [
      [120, true],
      [0, true],
      [121, false],
      [-1, false],
    ] as const) {
      const target = candidate(1, age);
      for (const label of ["shell", named])
        await scenario(f, [pane(target, { label }), pane(b, { label })], hit ? target : undefined);
    }
    await scenario(f, [pane(candidate(1, 60)), pane(recent)]);
    await scenario(f, [pane(a), pane(b)]);
    const oldNamedRecent = candidate(1, 60);
    await scenario(f, [pane(oldNamedRecent, { label: named }), pane(b), pane(c)], oldNamedRecent);
  } finally {
    f.cleanup();
  }
}, 90_000);

test("T09: unavailable status prevents active, label, or time selection and malformed later records are rejected", async () => {
  const f = discoveryFixture();
  try {
    const malformedRecords = [
      { app: "other" },
      { effective_app: "other" },
      { owner: { pid: b.identity.pid, name: "other" } },
      { owner: { pid: b.identity.pid + 1, name: "codex" } },
      { owner: { pid: -1, name: "codex" } },
      { owner: {} },
      { updated_at: "2026-02-30T00:00:00Z" },
      { updated_at: "2026-01-10T12:00:00" },
      { app: "", effective_app: "codex" },
      { app: "other", effective_app: "other", owner: { pid: b.identity.pid, name: "other" } },
    ];
    const bad = [
      failed,
      { script: 'console.error("unknown method"); process.exit(1)' },
      { script: 'console.log("not JSON")' },
      { script: "Bun.sleepSync(10000)" },
      { value: { records: {} } },
      { value: {} },
      ...malformedRecords.map((changes) => status(active(b, changes))),
      status(active(b), { state: "working" }),
    ];
    for (const reply of bad) {
      await scenario(f, [pane(a, { status: status(active(a)) }), pane(b, { label: named, status: reply })]);
    }
    // B would be the sole active pane if an invalid identity or later record were skipped.
    await scenario(f, [pane(a), pane(b, { label: named, status: status(active(b)) })], b);
    for (const changes of malformedRecords) {
      await scenario(f, [pane(a), pane(b, { label: named, status: status(active(b, changes)) })]);
      await scenario(f, [pane(a), pane(b, { label: named, status: status(active(b), active(b, changes)) })]);
    }
    await scenario(f, [pane(a), pane(b, { label: named, status: status(active(b), { state: "working" }) })]);
    await scenario(f, [pane(a), pane(b, { label: named, status: failed })]);
    await scenario(f, [pane(candidate(1, 60)), pane(b, { status: failed })]);
  } finally {
    f.cleanup();
  }
}, 90_000);

test("T11/T12: locked occupation changes and confirmation failures preserve publication boundaries", async () => {
  const f = discoveryFixture();
  try {
    // A stable set selects active A; if A disappears, B is uniquely unnamed.
    // Reusing just the remaining evidence would incorrectly select B.
    await scenario(f, [pane(a, { status: status(active(a)) }), pane(b), pane(c, { label: named })], a);
    await scenario(f, [pane(b), pane(c, { label: named })], b);
    for (const targets of [
      [a, b, c],
      [a, b],
    ]) {
      f.seed([]);
      f.processes(targets);
      const occupied = f.record("arriving-occupant", a);
      const injection = {
        script:
          "writeFileSync(" +
          JSON.stringify(f.registry) +
          "," +
          JSON.stringify(JSON.stringify(occupied) + "\n") +
          "); console.log(JSON.stringify(" +
          JSON.stringify(status(active(a))!.value) +
          "));",
      };
      f.roster(
        listings(
          f,
          targets.map((target) =>
            pane(target, target === a ? { status: injection } : target === c ? { label: named } : undefined),
          ),
        ),
      );
      f.assertTarget(await f.start("new-root"), targets.length === 2 ? b : undefined);
      expect(f.records()[0]).toEqual(occupied);
    }
    // A status observation can become stale before locked eligibility is recomputed.
    for (const changed of ["pid", "tty", "started"]) {
      f.seed([]);
      f.processes([a, b, c]);
      const table = join(f.root, "ps-table");
      const before = readFileSync(table, "utf8");
      const after =
        changed === "pid"
          ? before.replaceAll(String(a.identity.pid), String(a.identity.pid + 999))
          : changed === "tty"
            ? before.replace(a.identity.tty, "ttys999")
            : before.replace(a.identity.started, candidate(1, 999).identity.started);
      const injection = {
        script:
          "writeFileSync(" +
          JSON.stringify(table) +
          "," +
          JSON.stringify(after) +
          "); console.log(JSON.stringify(" +
          JSON.stringify(status(active(a))!.value) +
          "));",
      };
      f.roster(listings(f, [pane(a, { status: injection }), pane(b), pane(c, { label: named })]));
      f.assertTarget(await f.start("new-root"));
      expect(f.records()).toHaveLength(1);
    }
    const proof = f.privateFile("../publication-proof", "");
    for (const at of [2, 3]) {
      f.seed([]);
      f.processes([a, b]);
      const response = JSON.stringify(terminal(f, a.identity.pid));
      const drift = {
        script:
          "if (count === " +
          at +
          ") { " +
          (at === 3
            ? "if (!readFileSync(" +
              JSON.stringify(f.registry) +
              ", 'utf8').includes(" +
              JSON.stringify('"block_id":"' + a.block + '"') +
              ")) process.exit(2); writeFileSync(" +
              JSON.stringify(proof) +
              ", 'published');"
            : "") +
          "process.exit(1); } console.log(" +
          JSON.stringify(response) +
          ");",
      };
      f.roster(listings(f, [pane(a, { status: status(active(a)), reply: drift }), pane(b)]));
      f.assertTarget(await f.start("new-root"), at === 3 ? a : undefined, false);
    }
    expect(readFileSync(proof, "utf8")).toBe("published");
    f.seed([]);
    f.processes([a, b]);
    const listing = f.observe(a, f.rootDir, { status: status(active(a)) });
    listing.blocks.push(...f.observe(b, f.rootDir, { window: a.window }).blocks);
    f.roster([listing]);
    f.assertTarget(await f.start("new-root"), a, true, false);
  } finally {
    f.cleanup();
  }
}, 30_000);

test("T13/T14: discovery timeout does not prevent registration and normal reentry preserves identity and history", async () => {
  const f = discoveryFixture();
  try {
    const occupied = f.record("occupied", c);
    const prior = () => expect(f.records()[0]).toEqual(occupied);
    f.seed([occupied]);
    f.processes([a, b, c]);
    const good = pane(a, { status: status(active(a)) });
    const timeout = pane(b, {
      status: {
        script:
          "writeFileSync(process.env.FIXTURE_CLOCK!, " +
          JSON.stringify(String(startTime + 2500)) +
          "); console.log(JSON.stringify({records:[]}));",
      },
    });
    f.roster(listings(f, [good, timeout, pane(c)]));
    const first = await f.start("new-root");
    f.assertTarget(first);
    prior();
    expect(stateCalls(f).every((args) => !args.includes(c.block))).toBe(true);
    f.roster(listings(f, [pane(c), pane(b), good]));
    const recovered = await f.start("new-root", "resume");
    f.assertTarget(recovered, a);
    expect(recovered).toMatchObject({ name: first.name, started_at: first.started_at });
    expect(f.records()).toEqual([occupied, recovered]);
    expect(stateCalls(f)).toHaveLength(2);
  } finally {
    f.cleanup();
  }
}, 30_000);

test("T13: lock budget starts after discovery; write and rename confirmations independently stop on exhaustion", async () => {
  const f = discoveryFixture();
  try {
    f.processes([a, b]);
    const normal = pane(a, { status: status(active(a)) });
    f.seed([]);
    f.roster(listings(f, [normal, pane(b)]), undefined, 1500);
    f.assertTarget(await f.start("within-budget"), a);
    const statusRequests = f.requests().filter(({ args }) => args.at(-1) === "program_status");
    expect(statusRequests).toHaveLength(2);
    expect(statusRequests.every((request) => !request.locked && request.timeout === 1000)).toBe(true);
    f.seed([]);
    f.roster(listings(f, [normal, pane(b)]), undefined, 2500);
    f.assertTarget(await f.start("discovery-exhausted"));
    expect(stateCalls(f)).toEqual([]);
    expect(f.records()).toHaveLength(1);
    for (const at of [2, 3]) {
      f.seed([]);
      const response = JSON.stringify(terminal(f, a.identity.pid));
      const reply = {
        script:
          "if (count === " +
          at +
          ") writeFileSync(process.env.FIXTURE_CLOCK!, " +
          JSON.stringify(String(startTime + 950)) +
          "); console.log(" +
          JSON.stringify(response) +
          ");",
      };
      f.roster(listings(f, [pane(a, { status: status(active(a)), reply }), pane(b)]));
      f.assertTarget(await f.start("slow-confirm-" + at), at === 3 ? a : undefined, false);
      const requests = f.requests().filter(({ command, locked }) => command === "rex" && locked);
      expect(requests).toHaveLength(at - 1);
      for (const request of requests) {
        expect(request.started + request.timeout).toBeLessThanOrEqual(request.lockStarted! + 950);
      }
    }
  } finally {
    f.cleanup();
  }
}, 30_000);

test("T13: lock occupancy snapshot consumes the same budget as confirmation", async () => {
  const f = discoveryFixture();
  try {
    const owner = candidate(4);
    const occupied = { ...f.record("occupied", c), process: owner.identity };
    for (const elapsed of [400, 950]) {
      f.seed([occupied]);
      f.processes([a, b, c, owner]);
      const ps = join(f.bin, "ps");
      const original = readFileSync(ps, "utf8");
      const marker = join(f.root, "slow-occupancy");
      // Arm only after all status evidence has been collected, before the locked occupancy snapshot.
      writeFileSync(
        ps,
        original.replace(
          "#!/bin/sh\n",
          "#!/bin/sh\n" +
            'if [ "$2" = "-axo" ] && [ -f "' +
            marker +
            '" ]; then\n' +
            '  rm "' +
            marker +
            '"\n' +
            '  printf "%s" "' +
            (startTime + elapsed) +
            '" > "$FIXTURE_CLOCK"\n' +
            "fi\n",
        ),
      );
      const slow = {
        script:
          "writeFileSync(" +
          JSON.stringify(marker) +
          ", 'armed'); console.log(JSON.stringify({records:[]}));",
      };
      f.roster(listings(f, [pane(a, { status: status(active(a)) }), pane(b, { status: slow }), pane(c)]));
      const result = await f.start("slow-occupancy");
      f.assertTarget(result, elapsed < 950 ? a : undefined);
      expect(f.records()).toEqual([occupied, result]);
      expect(stateCalls(f)).toHaveLength(2);
      expect(stateCalls(f).every((args) => !args.includes(c.block))).toBe(true);
      const requests = f.requests().filter(({ locked }) => locked);
      const psRequests = requests.filter(({ command }) => command === "ps");
      expect(psRequests[0]).toMatchObject({
        args: ["-ww", "-axo", "pid=,ppid=,pgid=,tpgid=,tty=,stat=,lstart=,comm="],
        timeout: 950,
        started: startTime,
        lockStarted: startTime,
      });
      for (const request of requests) {
        expect(request.timeout).toBeGreaterThan(0);
        expect(request.started + request.timeout).toBeLessThanOrEqual(startTime + 950);
      }
      if (elapsed < 950) {
        const remaining = 950 - elapsed;
        expect(psRequests[1]).toMatchObject({ started: startTime + elapsed, timeout: remaining });
        expect(
          psRequests.find(({ args }) => args[1] === "-p" && args[2] === String(owner.identity.pid)),
        ).toMatchObject({ started: startTime + elapsed, timeout: remaining });
        const firstConfirm = requests.find(({ command }) => command === "rex");
        expect(firstConfirm).toMatchObject({
          args: ["block", "call", "-s", a.selector, "-b", a.block, "process"],
          started: startTime + elapsed,
          timeout: remaining,
        });
      } else {
        expect(psRequests).toHaveLength(1);
        expect(requests.filter(({ command }) => command === "rex")).toEqual([]);
      }
    }
  } finally {
    f.cleanup();
  }
}, 30_000);

test("T14: corrected query and rename-time failure retry the same record without moving a live occupant", async () => {
  const f = discoveryFixture();
  try {
    const occupied = f.record("occupied", c);
    for (const reversed of [false, true]) {
      f.seed([occupied]);
      f.processes([a, b, c]);
      const order = (panes: Pane[]) => listings(f, reversed ? [...panes].reverse() : panes);
      const initial = pane(a, { status: status(active(a)) });
      f.roster(order([pane(b, { status: failed }), initial, pane(c)]));
      const prior = await f.start("retry");
      f.assertTarget(prior);
      expect(f.records()).toEqual([occupied, prior]);
      const response = JSON.stringify(terminal(f, a.identity.pid));
      const reply = {
        script: "if (count === 3) process.exit(1); console.log(" + JSON.stringify(response) + ");",
      };
      let published: Awaited<ReturnType<Fixture["start"]>> | undefined;
      for (const [index, rename] of [true, false, true].entries()) {
        const now = startTime + (index + 1) * 10_000;
        const good = pane(a, { status: status(active(a, { updated_at: new Date(now).toISOString() })) });
        f.roster(order([pane(c), pane(b), rename ? good : pane(a, { ...good.options, reply })]));
        writeFileSync(f.clock, String(now));
        f.clearCalls();
        const result = await f.start("retry", "resume", false);
        f.assertTarget(result, a, rename);
        expect(result).toMatchObject({ name: prior.name, started_at: prior.started_at });
        expect(f.records()).toEqual([occupied, result]);
        if (published) expect(result).toEqual(published);
        published = result;
        expect(stateCalls(f)).toHaveLength(2);
        expect(stateCalls(f).every((args) => !args.includes(c.block))).toBe(true);
      }
    }
  } finally {
    f.cleanup();
  }
}, 30_000);

test("T03/T05: independent block and record permutations in a shared Rex session", async () => {
  const f = discoveryFixture();
  try {
    const signals = [active(a), active(a), active(a, { state: "idle" })];
    for (const order of permutations([a, b, c])) {
      for (const reverse of [false, true]) {
        f.seed([]);
        f.processes(order);
        const blocks = order.map(
          (target) =>
            f.observe(target, f.rootDir, {
              status: target === a ? status(...(reverse ? [...signals].reverse() : signals)) : status(),
            }).blocks[0],
        );
        f.roster([{ selector: "shared", blocks }]);
        const result = await f.start("new-root");
        f.assertTarget(result, a);
        expect(stateCalls(f)).toHaveLength(3);
        expect(f.calls().filter((args) => args.join(" ") === "-s shared block list --json")).toHaveLength(1);
      }
    }
  } finally {
    f.cleanup();
  }
}, 30_000);
