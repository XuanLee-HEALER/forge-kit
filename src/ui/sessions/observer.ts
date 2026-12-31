import { type FSWatcher, lstatSync, watch } from "node:fs";
import { basename, extname, join } from "node:path";
import { isPathWithin } from "../../shared/fs-safe";
import type { Notice } from "../realtime/ledger-watcher";
import type { Instance } from "../../instance-registry/registry";
import { physicalDirectories, sessionDirectories } from "./session-file";
import type { SessionActivity, SessionsResponse } from "./sessions";

export type ActivitySnapshot = {
  activities: SessionActivity[];
  source: SessionsResponse["source"];
  watchDirectories: string[];
};

const mergeMs = 1500;
const pathLimit = 256;
type Handle = { identity: string; watcher: FSWatcher };

/** Observe one subscribed task and publish only coalesced, currently authorized milestones. */
export function watchSessions(
  instance: Instance,
  taskId: string,
  isCurrent: () => boolean,
  publish: (notice: Notice) => void,
  invalidate: () => void,
  readBackground: () => Promise<ActivitySnapshot>,
) {
  const watched = new Map<string, Handle>();
  const changed = new Set<string>();
  let snapshot: ActivitySnapshot | undefined;
  let delivered = new Map<string, SessionActivity>();
  let roots: string[] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  let pending: Promise<void> | undefined;
  let refreshAgain = false;
  let closed = false;

  function drop(path: string) {
    watched.get(path)?.watcher.close();
    watched.delete(path);
  }

  function release() {
    clearTimeout(timer);
    timer = undefined;
    changed.clear();
    for (const path of watched.keys()) drop(path);

    snapshot = undefined;
    delivered.clear();
  }

  function current() {
    return !closed && isCurrent() && !closed;
  }

  function schedule() {
    timer ??= setTimeout(flush, mergeMs);
  }

  function queue(path: string) {
    if (closed) return;
    for (const previous of changed) {
      if (isPathWithin(previous, path)) return;
      if (isPathWithin(path, previous)) changed.delete(previous);
    }
    if (changed.size >= pathLimit) {
      changed.clear();
      for (const root of roots) changed.add(root);
    } else {
      changed.add(path);
    }
    schedule();
  }

  /** Ignore sibling traffic on ancestor handles and ordinary non-rollout file changes. */
  function onChange(directory: string, name: string | null) {
    if (!name) {
      queue(directory);
      return;
    }
    if (basename(name) !== name || name === "." || name === "..") return;
    const path = join(directory, name);
    if (roots.some((root) => isPathWithin(path, root))) {
      queue(path);
      return;
    }
    if (!roots.some((root) => isPathWithin(root, path))) return;
    if (extname(path) === ".jsonl" || watched.has(path)) {
      queue(path);
    } else {
      try {
        if (lstatSync(path).isDirectory()) queue(path);
      } catch {
        // A vanished path with no watch could not contribute to the current snapshot.
      }
    }
  }

  /** Install only physical directory handles returned by the authorized background read. */
  function arm(directories: string[]) {
    for (const path of directories) {
      if (!roots.some((root) => isPathWithin(root, path) || isPathWithin(path, root))) continue;
      try {
        const stat = physicalDirectories(path)?.at(-1);
        if (!stat) continue;
        const identity = `${stat.dev}:${stat.ino}`;
        if (watched.get(path)?.identity === identity) continue;
        drop(path);
        const watcher = watch(path, (_event, name) => {
          if (watched.get(path)?.watcher === watcher) onChange(path, name);
        });
        let armed = false;
        try {
          const bound = physicalDirectories(path)?.at(-1);
          armed = bound?.dev === stat.dev && bound.ino === stat.ino;
        } finally {
          if (!armed) watcher.close();
        }
        if (!armed) continue;
        watched.set(path, { identity, watcher });
        watcher.on("error", () => {
          if (watched.get(path)?.watcher !== watcher) return;
          drop(path);
          queue(path);
        });
      } catch {
        // A safe ancestor may still report creation or replacement of this directory.
      }
    }
  }

  async function read() {
    try {
      const next = await readBackground();
      if (!current()) return;
      if (next.source === "live") {
        roots = sessionDirectories();
        arm(next.watchDirectories);
        return next;
      }
    } catch {
      // A later ledger signal may restore access. No file observation continues without authorization.
    }
    if (!current()) return;
    const hadActivities = Boolean(snapshot?.activities.length);
    release();
    if (hadActivities) invalidate();
  }

  function save(next: ActivitySnapshot) {
    const previous = snapshot;
    snapshot = next;
    const desired = new Set(next.watchDirectories);
    for (const path of watched.keys()) if (!desired.has(path)) drop(path);
    const latest = new Map(next.activities.map((activity) => [activity.session_id, activity]));
    if (!previous) delivered = latest;
    else if (
      previous.activities.some(
        (activity) => latest.get(activity.session_id)?.authorization !== activity.authorization,
      )
    )
      invalidate();
    return latest;
  }

  function isMilestone(activity: SessionActivity) {
    const prior = delivered.get(activity.session_id);
    return (
      !prior ||
      prior.parent_session_id !== activity.parent_session_id ||
      prior.milestone !== activity.milestone
    );
  }

  /** Consume named file signals once, only forwarding each session's latest eligible state. */
  function flush(): Promise<void> {
    clearTimeout(timer);
    timer = undefined;
    if (!current()) return Promise.resolve();
    if (pending) {
      refreshAgain = true;
      return pending;
    }
    changed.clear();
    pending = (async () => {
      const initial = !snapshot;
      const next = await read();
      if (!next || !current()) return;
      let latest = save(next);
      // A second read covers writes between the first observation and watcher installation.
      if (initial) {
        const checked = await read();
        if (!checked || !current()) return;
        latest = save(checked);
      }
      const activities = [...latest.values()].filter(isMilestone);
      delivered = latest;
      for (const { milestone: _milestone, authorization: _authorization, ...activity } of activities) {
        if (!current()) return;
        publish({
          event: "session.activity",
          data: { instance_id: instance.id, task_id: taskId, ...activity },
        });
      }
    })().finally(() => {
      pending = undefined;
      if (refreshAgain && current()) schedule();
      refreshAgain = false;
    });
    return pending;
  }

  return {
    /** Reconcile task state and anchoring on subscription or an observed ledger revision. */
    refresh(fresh = false) {
      // A reconnect cannot rely on an observation already in flight when it arrived.
      return fresh && pending ? pending.then(flush) : flush();
    },
    close() {
      closed = true;
      release();
    },
  };
}
