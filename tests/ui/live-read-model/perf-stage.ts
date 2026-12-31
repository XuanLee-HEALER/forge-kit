import { readFileSync, rmSync, watch } from "node:fs";
import { dirname, join } from "node:path";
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

import { frameId, hostTime } from "./timing";

type TimerObservation = {
  kind: "timer";
  action: "schedule" | "cancel" | "release";
  timerId: number;
  at: number;
};
type Observation =
  | TimerObservation
  | { kind: "clock"; at: number }
  | {
      kind: "delivery";
      id: string;
      delivered: number;
      debounce: { timerId: number; scheduled: number; released: number } | null;
    };

function observations(f: Fixture): Observation[] {
  return readFileSync(f.observation, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
}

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
  await f.start([], true);
  const clock = observations(f).find((value) => value.kind === "clock");
  const bounds = f.clockBounds;
  if (!clock || !bounds || clock.at < bounds.before || clock.at > bounds.after)
    throw new Error("service clock outside parent spawn/readiness bounds");
  c.observations.serviceClock = { ...bounds, child: clock.at };
  const stream = await subscribe(f, "?instance=signals");
  const refresh = await subscribe(f, "?instance=alpha");
  const sourceEvents: number[] = [];
  const observer = watch(dirname(signals.dbPath), (_event, filename) => {
    if (filename === "ledger.sqlite" || filename === "ledger.sqlite-wal") sourceEvents.push(hostTime());
  });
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
    // Parent bounds validate the clock of each independent writer.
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
      const events: {
        id: string;
        ms: number;
        commitObserved: number;
        received: number;
        wireAt: number;
        scheduled: number;
        serviceTimers: TimerObservation[];
        firstServiceSchedule: number | null;
        deliveryTimerId: number;
        released: number;
        delivered: number;
        debounceMs: number;
        deliveryMs: number;
        receiveMs: number;
        writerBounds: { before: number; after: number };
        sourceObserved: number[];
        phase: string;
      }[] = [];
      for (let i = 0; i < 6; i++) {
        // Each write follows the same quiescent debounce phase: previous
        // delivery observed, then at least one full nominal debounce window.
        await Bun.sleep(210);
        health.push((await f.exchange("/api/health")).ms);
        const sourceIndex = sourceEvents.length;
        const index = stream.frames.length;
        const taskId = name + "-" + i;
        const writer = f.writer(signals.path, taskId);
        const commitObserved = Number(writer.stdout.trim());
        c.assert("independent writer " + name, writer.code === 0 && Number.isFinite(commitObserved));
        if (commitObserved < writer.before || commitObserved > writer.after)
          throw new Error("writer clock outside parent spawn/return bounds");
        const milestone = await until(
          async () =>
            stream.frames
              .slice(index)
              .find((frame) => frame.event === "ledger.milestone" && frame.taskId === taskId),
          Boolean,
        );
        if (!milestone) throw new Error("missing milestone");
        const id = frameId(milestone.id);
        const serviceObservation = observations(f);
        const delivery = serviceObservation.find((value) => value.kind === "delivery" && value.id === id);
        if (delivery?.kind !== "delivery" || !delivery.debounce)
          throw new Error("missing service debounce or delivery observation");
        const { timerId, scheduled, released } = delivery.debounce;
        const timers = serviceObservation.filter(
          (value): value is TimerObservation =>
            value.kind === "timer" &&
            (value.timerId === timerId || (value.at >= writer.before && value.at <= delivery.delivered)),
        );
        const firstServiceSchedule = timers.find((value) => value.action === "schedule")?.at ?? null;
        if (
          !(
            writer.before <= scheduled &&
            scheduled <= released &&
            commitObserved <= released &&
            released <= delivery.delivered &&
            delivery.delivered <= milestone.wireAt &&
            milestone.wireAt <= milestone.at
          )
        )
          throw new Error("inconsistent cross-process event timestamps");
        const observed = sourceEvents.slice(sourceIndex);
        events.push({
          id,
          wireAt: milestone.wireAt,
          sourceObserved: observed,
          serviceTimers: timers,
          firstServiceSchedule,
          deliveryTimerId: timerId,
          scheduled,
          released,
          delivered: delivery.delivered,
          debounceMs: released - scheduled,
          deliveryMs: delivery.delivered - released,
          receiveMs: milestone.at - delivery.delivered,
          writerBounds: { before: writer.before, after: writer.after },
          phase: "quiescent",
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
    c.observations.baseline = baseline;
    await ready(f, paths[4]);
    file(f.gate, "");
    c.assert("slow writer", f.writer(alpha.path, "slow-start").code === 0);
    await until(
      () => f.exchange(paths[4]),
      (result) => freshness(result)?.refreshing,
    );
    await until(async () => armed(f), Boolean);
    const slow = await window("slow");
    c.observations.slow = slow;
    c.assert("window remains stale and refreshing", freshness(await f.exchange(paths[4]))?.refreshing);
    const notificationIndex = refresh.frames.length;
    rmSync(f.gate);
    file(f.released, "");
    const notification = await until(
      async () =>
        refresh.frames
          .slice(notificationIndex)
          .find(
            (frame) =>
              ["readmodel.updated", "snapshot.required"].includes(frame.event) &&
              frame.resource === "workflow",
          ),
      Boolean,
    );
    const converged = await ready(f, paths[4]);
    c.observations.completion = { frame: notification, freshness: freshness(converged) };
    const healthDelta = slow.health.map((ms, i) => ms - baseline.health[i]);
    const eventDelta = slow.events.map((value, i) => value.ms - baseline.events[i].ms);
    c.observations.paired = {
      baseline,
      slow,
      healthDelta: distribution(healthDelta, 20),
      eventDelta: distribution(eventDelta, 20),
    };
    const heartbeatGaps = [baseline.heartbeatIntervals, slow.heartbeatIntervals];
    c.observations.heartbeat = {
      nominalMs: 1000,
      baselineOffset: heartbeatGaps[0].map((ms) => ms - 1000),
      slowOffset: heartbeatGaps[1].map((ms) => ms - 1000),
      added: heartbeatGaps[1].slice(0, 3).map((ms, i) => ms - heartbeatGaps[0][i]),
    };
    if (heartbeatGaps.some((gaps) => gaps.length < 3 || gaps.some((ms) => ms >= 1500)))
      c.failed.push("heartbeat missing or delayed");
    if (healthDelta.some((ms) => ms >= 20)) c.failed.push("health additional RTT <20ms");
    if (eventDelta.some((ms) => ms >= 20)) c.failed.push("SSE additional observed RTT <20ms");
  } finally {
    file(f.released, "");
    observer.close();
    await refresh.close();
    await stream.close();
    await f.stop();
  }
}
