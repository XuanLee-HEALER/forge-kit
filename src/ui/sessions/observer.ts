import { type FSWatcher, lstatSync, watch } from "node:fs";
import { basename, extname, join } from "node:path";
import { isPathWithin } from "../../shared/fs-safe";
import type { Notice } from "../realtime/ledger-watcher";
import type { Instance } from "../../instance-registry/registry";
import { onCaptureInvalidated } from "./discovery";
import { physicalDirectories, sessionDirectories } from "./session-file";
import { inspectSessions, type SessionActivity, type SessionInspection } from "./sessions";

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
) {
  const watched = new Map<string, Handle>();
  const changed = new Set<string>();
  let snapshot: SessionInspection | undefined;
  let delivered = new Map<string, SessionActivity>();
  let roots: string[] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopCaptureInvalidation: (() => void) | undefined;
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
    stopCaptureInvalidation?.();
    stopCaptureInvalidation = undefined;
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

  /** Install each handle before discovery reads that directory, using only physical paths. */
  function arm(directories: string[]) {
    for (const path of directories) {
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

  function read(path?: string) {
    try {
      const next = inspectSessions(instance, taskId, path, snapshot, arm);
      if (next.response.source === "live") {
        roots = sessionDirectories();
        return next;
      }
    } catch {
      // A later ledger signal may restore access. No file observation continues without authorization.
    }
    const hadActivities = Boolean(snapshot?.activities.length);
    release();
    if (hadActivities && current()) invalidate();
    return undefined;
  }

  function save(next: SessionInspection) {
    const previous = snapshot;
    snapshot = next;
    stopCaptureInvalidation ??= onCaptureInvalidated((path) => {
      if (!snapshot?.discovery?.captures.some(({ file }) => file.path === path) || !current()) return;
      invalidate();
      queue(path);
    });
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
  function flush() {
    timer = undefined;
    if (!current() || !snapshot) return;
    const paths = [...changed];
    changed.clear();
    let latest: Map<string, SessionActivity> | undefined;
    for (const path of paths) {
      const next = read(path);
      if (!next || !current()) return;
      latest = save(next);
    }
    latest ??= new Map(snapshot.activities.map((activity) => [activity.session_id, activity]));
    const pending = [...latest.values()].filter(isMilestone);
    delivered = latest;
    for (const { milestone: _milestone, authorization: _authorization, ...activity } of pending) {
      if (!current()) return;
      publish({
        event: "session.activity",
        data: { instance_id: instance.id, task_id: taskId, ...activity },
      });
    }
  }

  return {
    /** Reconcile task state and anchoring on subscription or an observed ledger revision. */
    refresh() {
      if (!current()) return;
      const next = read();
      if (!next || !current()) return;
      const latest = save(next);
      if ([...latest.values()].some(isMilestone)) schedule();
    },
    close() {
      closed = true;
      release();
    },
  };
}
