import { expect, test } from "bun:test";
import { parseProgramStatus } from "../../src/rex/session-disambiguation";
import { candidate, startTime } from "./session-discovery-fixture";

const pid = candidate(1).identity.pid;
const minimal = { state: "working", updated_at: new Date(startTime).toISOString() };
const codex = {
  ...minimal,
  app: "codex",
  effective_app: "codex",
  owner: { name: "codex", pid },
};
const parse = (...records: unknown[]) => parseProgramStatus({ records }, pid, startTime);

test("R01: known and future states follow the activity contract with nanosecond boundaries", () => {
  for (const state of ["working", "idle", "done", "blocked", "error", "unknown"]) {
    expect(parse({ ...codex, state }), state).toBe(state === "working");
  }
  for (const [updated_at, active] of [
    ["2026-01-10T11:59:55.750000000Z", true],
    ["2026-01-10T12:00:05.750000000Z", true],
    ["2026-01-10T11:59:55.749999999Z", false],
    ["2026-01-10T12:00:05.750000001Z", false],
    ["2026-01-10T14:00:05.750000000+02:00", true],
    ["2026-01-10T07:00:05.750000001-05:00", false],
  ] as const) {
    expect(parse({ ...codex, updated_at }), updated_at).toBe(active);
  }
});

test("R02: minimal, partially identified and fully identified unrelated records can coexist with activity", () => {
  const identities = [
    {},
    { app: "other" },
    { effective_app: "other" },
    { owner: null },
    { owner: { name: "other", pid: pid + 1 } },
    { app: "other", effective_app: "other", owner: { name: "other", pid: pid + 1 } },
  ];
  for (const identity of identities) {
    for (const state of ["working", "idle", "done", "blocked", "error", "unknown"]) {
      const unrelated = { ...minimal, ...identity, state };
      expect(parse(unrelated)).toBe(false);
      expect(parse(codex, unrelated)).toBe(true);
      expect(parse(unrelated, codex)).toBe(true);
    }
  }
});

test("R03: each identity marker requires complete consistent ownership even for inactive states", () => {
  const conflicts = [
    { app: "codex" },
    { app: "codex", effective_app: "other", owner: { name: "other", pid: pid + 1 } },
    { effective_app: "codex" },
    { app: "other", effective_app: "codex", owner: { name: "other", pid: pid + 1 } },
    { owner: { name: "codex", pid: pid + 1 } },
    { app: "other", effective_app: "other", owner: { name: "codex", pid: pid + 1 } },
    { owner: { name: "other", pid } },
    { app: "other", effective_app: "other", owner: { name: "other", pid } },
    { ...codex, owner: { name: "codex", pid: pid + 1 } },
    { ...codex, owner: null },
  ];
  for (const identity of conflicts) {
    for (const state of ["working", "idle", "done", "blocked", "error", "unknown"]) {
      const conflict = { ...minimal, ...identity, state };
      expect(parse(conflict)).toBeNull();
      expect(parse(codex, conflict)).toBeNull();
      expect(parse(conflict, codex)).toBeNull();
    }
  }
});

test("R04: malformed records remain invalid with or without relevant identity markers", () => {
  expect(parse()).toBe(false);
  for (const reply of [undefined, null, {}, { records: null }, { records: {} }, { records: "invalid" }]) {
    expect(parseProgramStatus(reply, pid, startTime)).toBeNull();
  }
  for (const record of [undefined, null, [], 1, "working"]) expect(parse(record)).toBeNull();
  for (const changes of [
    { state: undefined },
    { state: 1 },
    { updated_at: undefined },
    { updated_at: 1 },
    { updated_at: "2026-02-30T00:00:00Z" },
    { updated_at: "2026-01-10T12:00:00" },
    { app: 1 },
    { effective_app: 1 },
    { owner: "other" },
    { owner: [] },
    { owner: {} },
    { owner: { name: "other" } },
    { owner: { pid: pid + 1 } },
    { owner: { name: 1, pid: pid + 1 } },
    { owner: { name: "other", pid: "1" } },
    { owner: { name: "other", pid: -1 } },
    { owner: { name: "other", pid: 1.5 } },
  ]) {
    for (const identity of [minimal, codex]) {
      const malformed = { ...identity, ...changes };
      expect(parse(malformed)).toBeNull();
      expect(parse(codex, malformed)).toBeNull();
    }
  }
});
