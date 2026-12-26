import { expect, test } from "bun:test";
import { candidate, discoveryFixture } from "./session-discovery-fixture";

const live = candidate(1);
const extra = candidate(2);

// Rex's process output schema allows null ancestors and last_exit, but requires
// process objects in ancestor arrays, integer exit codes and string exit errors.
test.each([
  ["null ancestor item", { child: { pid: extra.identity.pid }, last_exit: null, ancestors: [null] }],
  ["incomplete ancestor", { last_exit: null, ancestors: [{ pid: extra.identity.pid }] }],
  ["malformed ancestor PID", { last_exit: null, ancestors: [{ pid: "bad", user_id: 501, name: "sh" }] }],
  ["malformed child metadata", { last_exit: null, child: { pid: extra.identity.pid, name: [] } }],
  ["fractional exit code", { last_exit: { exit_code: 0.5 }, home: "/fixture" }],
  ["non-string exit error", { last_exit: { exit_code: 0, error: [] } }],
  ["empty object", {}],
])(
  "R03: refuses malformed process observation (%s) and recovers",
  async (_label, value) => {
    const f = discoveryFixture();
    try {
      const prior = f.record("prior");
      f.seed([prior]);
      f.processes([live, extra]);
      f.roster([
        f.observe(live),
        { selector: extra.selector, blocks: [{ block: extra.block, reply: { value } }] },
      ]);
      const first = await f.start("root");
      f.assertTarget(first);
      expect(f.records()).toEqual([prior, first]);

      f.processes([live]);
      f.roster([f.observe(live)]);
      const recovered = await f.start("root");
      f.assertTarget(recovered, live);
      expect(recovered).toMatchObject({ name: first.name, started_at: first.started_at });
      expect(f.records()).toEqual([prior, recovered]);
    } finally {
      f.cleanup();
    }
  },
  30_000,
);

test.each([
  ["null ancestors", { last_exit: null, ancestors: null }],
  ["null exit status", { last_exit: null }],
  [
    "valid ancestor object",
    { last_exit: null, ancestors: [{ pid: extra.identity.pid, user_id: 501, name: "sh" }] },
  ],
  ["integer exit code with error", { last_exit: { exit_code: -1, error: "signal" } }],
])(
  "R01: reliably excludes terminal with no foreground (%s)",
  async (_label, value) => {
    const f = discoveryFixture();
    try {
      f.processes([live]);
      f.roster([
        f.observe(live),
        { selector: extra.selector, blocks: [{ block: extra.block, reply: { value } }] },
      ]);
      f.assertTarget(await f.start("root"), live);
    } finally {
      f.cleanup();
    }
  },
  30_000,
);
