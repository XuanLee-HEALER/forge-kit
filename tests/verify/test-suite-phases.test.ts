import { expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { TestJob } from "../../scripts/test-suite-plan";
import { runTestPhases } from "../../scripts/test-suite-scheduling";
import { summary, waitFor, withSuite } from "./test-suite-fixture";

const ordinary = "tests/probe.test.ts";
const serial = "tests/ui/changes.test.ts";

function job(file: string): TestJob {
  return { file, shard: 0, shards: 1 };
}

function turn() {
  return new Promise<void>((resolve) => setImmediate(resolve));
}

test("the actual phase scheduler fills freed worker slots and waits for the last ordinary job", async () => {
  const gates = Array.from({ length: 5 }, () => Promise.withResolvers<void>());
  const starts: string[] = [];
  const run = runTestPhases(
    { parallel: ["0", "1", "2"].map(job), serial: ["3", "4"].map(job) },
    2,
    ({ file }) => {
      starts.push(file);
      return gates[Number(file)].promise;
    },
    () => false,
  );
  try {
    await turn();
    expect(starts).toEqual(["0", "1"]);
    gates[1].resolve();
    await turn();
    expect(starts).toEqual(["0", "1", "2"]);
    gates[2].resolve();
    await turn();
    expect(starts).toEqual(["0", "1", "2"]);
    gates[0].resolve();
    await turn();
    expect(starts).toEqual(["0", "1", "2", "3"]);
    gates[3].resolve();
    await turn();
    expect(starts).toEqual(["0", "1", "2", "3", "4"]);
  } finally {
    for (const gate of gates) gate.resolve();
    await run;
  }
});

test("the scheduler waits for remaining workers before propagating a rejection without starting serial jobs", async () => {
  const failure = Promise.withResolvers<void>();
  const blocked = Promise.withResolvers<void>();
  const error = new Error("ordinary job rejected");
  const starts: string[] = [];
  let settled = false;
  const result = runTestPhases(
    { parallel: [job("rejecting"), job("blocked")], serial: [job(serial)] },
    2,
    async ({ file }) => {
      starts.push(file);
      if (file === "rejecting") await failure.promise;
      if (file === "blocked") await blocked.promise;
    },
    () => false,
  )
    .finally(() => {
      settled = true;
    })
    .catch((reason: unknown) => reason);

  try {
    expect(starts).toEqual(["rejecting", "blocked"]);
    failure.reject(error);
    await turn();
    expect(settled).toBe(false);
    expect(starts).toEqual(["rejecting", "blocked"]);
  } finally {
    failure.resolve();
    blocked.resolve();
    await result;
  }
  expect(await result).toBe(error);
  expect(starts).toEqual(["rejecting", "blocked"]);
});

test("the scheduler stops at the transition when interruption follows the last job completion", async () => {
  const completion = Promise.withResolvers<void>();
  const dispatched: string[] = [];
  let interrupted = false;
  const run = runTestPhases(
    { parallel: [job(ordinary)], serial: [job(serial)] },
    1,
    ({ file }) => {
      dispatched.push(file);
      return completion.promise;
    },
    () => interrupted,
  );
  await turn();
  completion.resolve();
  // This microtask runs after the worker's completion continuation and before phase two.
  await Promise.resolve();
  interrupted = true;
  await run;
  expect(dispatched).toEqual([ordinary]);
});

test("real runner holds phase two until the exited child's stdout has finished", async () => {
  await withSuite(async (suite) => {
    const ready = join(suite.root, "ordinary-exited");
    const release = join(suite.root, "finish-stdout");
    const dispatch = join(suite.root, "dispatch");
    writeFileSync(dispatch, "");
    suite.add(ordinary);
    suite.add(serial);
    // Keep the actual process and output reader. Delay stream EOF independently of child exit.
    const preload = suite.privateFile(
      "gate-output.ts",
      `import { appendFileSync, existsSync, writeFileSync } from "node:fs";
const spawn = Bun.spawn;
Bun.spawn = (argv, options) => {
  const child = spawn(argv, options);
  if (argv[1] !== "test") return child;
  appendFileSync(${JSON.stringify(dispatch)}, argv[2] + "\\n");
  if (argv[2] !== ${JSON.stringify("./" + ordinary)}) return child;
  const stdout = child.stdout.pipeThrough(new TransformStream({
    async flush(controller) {
      const code = await child.exited;
      await new Promise((resolve) => setImmediate(resolve));
      writeFileSync(${JSON.stringify(ready)}, String(code));
      while (!existsSync(${JSON.stringify(release)})) await Bun.sleep(20);
      controller.enqueue(new TextEncoder().encode("ordinary stdout reached EOF\\n"));
    },
  }));
  return new Proxy(child, {
    get(target, key) {
      if (key === "stdout") return stdout;
      const value = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
};
`,
    );

    const run = suite.run([serial, ordinary], "1", "test:all", {}, preload);
    try {
      await waitFor(() => existsSync(ready), "ordinary child exit while stdout is open");
      expect(readFileSync(ready, "utf8")).toBe("0");
      expect(readFileSync(dispatch, "utf8").trimEnd().split("\n")).toEqual(["./" + ordinary]);
    } finally {
      writeFileSync(release, "");
    }
    const { code, output } = await run.result();
    expect(code, output).toBe(0);
    expect(readFileSync(dispatch, "utf8").trimEnd().split("\n")).toEqual(["./" + ordinary, "./" + serial]);
    expect(output).toContain("ordinary stdout reached EOF");
    expect(summary(output)).toMatchObject({ pass: 2, fail: 0, workers: 1 });
    expect(suite.temporaryEntries()).toEqual([suite.unrelated]);
  });
}, 15_000);
