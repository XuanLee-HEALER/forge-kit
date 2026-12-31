import { rmSync } from "node:fs";
import { join } from "node:path";
import { LedgerProbe } from "../../../src/ui/projections/ledger-probe";
import { anchorVersion, fixedAnchors } from "../../../src/ui/read-model/anchors";
import {
  type Checks,
  type Fixture,
  armed,
  file,
  fresh,
  freshness,
  paths,
  ready,
  subscribe,
  until,
} from "./harness";

function distribution(samples: number[], threshold: number) {
  const ordered = [...samples].sort((a, b) => a - b);
  return {
    samples,
    min: ordered[0],
    p50: ordered[Math.ceil(ordered.length * 0.5) - 1],
    p95: ordered[Math.ceil(ordered.length * 0.95) - 1],
    max: ordered.at(-1),
    over: samples.filter((ms) => ms >= threshold).length,
    threshold,
  };
}
function probeSamples(path: string) {
  const probe = new LedgerProbe();
  const anchors = [
    ...fixedAnchors(path),
    ...["app", "api"].flatMap((repo) =>
      ["HEAD", "refs/heads/fixture", "packed-refs"].map((anchor) => join(path, repo, ".git", anchor)),
    ),
  ];
  try {
    probe.sample(path);
    const sql: number[] = [];
    const files: number[] = [];
    for (let i = 0; i < 100; i++) {
      let start = performance.now();
      probe.sample(path);
      sql.push(performance.now() - start);
      start = performance.now();
      anchorVersion(anchors);
      files.push(performance.now() - start);
    }
    return { sql: distribution(sql, 1), files: distribution(files, 1), anchorCount: anchors.length };
  } finally {
    probe.close();
  }
}

export async function perfStage(f: Fixture, c: Checks) {
  const alpha = f.workspace("alpha", 102);
  f.attach(alpha.path);
  const beta = f.workspace("beta", 1);
  f.attach(beta.path);
  for (const item of [alpha, beta]) {
    const measured = probeSamples(item.path);
    const label = item === alpha ? "102 archives" : "1 archive";
    c.observations[label] = measured;
    if (measured.sql.over || measured.files.over) c.failed.push("A06 metadata <1ms " + label);
  }
  const signals = f.workspace("signals");
  await f.start();
  const stream = await subscribe(f, "?instance=signals");
  try {
    for (const path of paths) {
      const cold = await f.exchange(path);
      const warm = await ready(f, path);
      const samples: number[] = [];
      for (let i = 0; i < 30; i++) {
        const result = await f.exchange(path);
        c.assert("stable hit " + path, fresh(result));
        samples.push(result.ms);
      }
      const stats = distribution(samples, 30);
      c.observations[path] = { cold: cold.ms, warm: warm.ms, ...stats };
      if (stats.over) c.failed.push("hit <30ms " + path);
    }
    // Writer and reader record the shared monotonic host clock. The timestamp
    // is taken immediately after the independent Ledger transaction returns.
    const heartbeat = async () => {
      const start = stream.frames.length;
      await until(
        async () => stream.frames.slice(start),
        (frames) => frames.filter((frame) => frame.comment === "heartbeat").length >= 4,
        8_000,
      );
      return stream.frames
        .slice(start)
        .filter((frame) => frame.comment === "heartbeat")
        .map((frame) => frame.at);
    };
    const window = async (name: string) => {
      const heart = heartbeat();
      const health: number[] = [];
      const events: { id: string; ms: number; commitObserved: number; received: number }[] = [];
      for (let i = 0; i < 6; i++) {
        health.push((await f.exchange("/api/health")).ms);
        const index = stream.frames.length;
        const writer = f.writer(signals.path, name + "-" + i);
        const commitObserved = Number(writer.stdout.trim());
        c.assert("independent writer " + name, writer.code === 0 && Number.isFinite(commitObserved));
        const milestone = await stream.next("ledger.milestone", index);
        if (!milestone) throw new Error("missing milestone");
        events.push({
          id: milestone.id,
          ms: milestone.at - commitObserved,
          commitObserved,
          received: milestone.at,
        });
      }
      const times = await heart;
      return {
        health,
        events,
        heartbeat: times,
        heartbeatIntervals: times.slice(1).map((value, i) => value - times[i]),
      };
    };
    const baseline = await window("baseline");
    await ready(f, paths[4]);
    file(f.gate, "");
    c.assert("slow writer", f.writer(alpha.path, "slow-start").code === 0);
    await until(
      () => f.exchange(paths[4]),
      (result) => freshness(result)?.refreshing,
    );
    await until(async () => armed(f), Boolean);
    const slow = await window("slow");
    c.assert("window remains stale and refreshing", freshness(await f.exchange(paths[4]))?.refreshing);
    rmSync(f.gate);
    file(f.released, "");
    await ready(f, paths[4]);
    const healthDelta = slow.health.map((ms, i) => ms - baseline.health[i]);
    const eventDelta = slow.events.map((value, i) => value.ms - baseline.events[i].ms);
    c.observations.paired = {
      baseline,
      slow,
      healthDelta: distribution(healthDelta, 20),
      eventDelta: distribution(eventDelta, 20),
    };
    if (healthDelta.some((ms) => ms >= 20)) c.failed.push("health additional RTT <20ms");
    if (eventDelta.some((ms) => ms >= 20)) c.failed.push("SSE additional observed RTT <20ms");
    c.incomplete.push(
      "SSE server debounce-release timestamps need additional instrumentation; compare heartbeat intervals in report",
    );
  } finally {
    file(f.released, "");
    await stream.close();
    await f.stop();
  }
}
