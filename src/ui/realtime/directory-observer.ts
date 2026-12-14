import { type FSWatcher, lstatSync, realpathSync, watch } from "node:fs";
import { basename, dirname, join, relative, sep } from "node:path";

type Watched = { identity: string; handle: FSWatcher };

/** Watch the target directory and safe ancestors so creation and atomic replacements are observable. */
export function directoryObserver(
  base: string,
  target: string,
  names: string[],
  strict: boolean,
  changed: () => void,
) {
  let closed = false;
  const watched = new Map<string, Watched>();

  function identify(path: string, file = false): { real: string; identity: string } | null {
    try {
      const real = realpathSync.native(path);
      if (strict && real !== path) return null;
      const stat = lstatSync(real, { bigint: true });
      return (file ? stat.isFile() : stat.isDirectory())
        ? { real, identity: `${stat.dev}:${stat.ino}` }
        : null;
    } catch {
      return null;
    }
  }

  function desiredDirectories() {
    let ancestor = base;
    while (!identify(ancestor) && dirname(ancestor) !== ancestor) ancestor = dirname(ancestor);
    const directories = [ancestor];
    for (const segment of relative(ancestor, target).split(sep).filter(Boolean)) {
      const path = join(directories.at(-1)!, segment);
      if (!identify(path)) break;
      directories.push(path);
    }
    return directories;
  }

  function desiredTargets() {
    const directories = desiredDirectories();
    const desired = new Map(directories.map((path) => [path, false]));
    if (directories.at(-1) === target) {
      for (const name of names) {
        if (!name.endsWith("-shm") && identify(join(target, name), true))
          desired.set(join(target, name), true);
      }
    }
    return desired;
  }

  /** Arm new handles before sampling data. Recheck after arming to cover file creation races. */
  function reconcile(): boolean {
    if (closed) return false;
    const desired = desiredTargets();
    for (const [path, file] of desired) {
      const checked = identify(path, file);
      const previous = watched.get(path);
      if (!checked || previous?.identity === checked.identity) continue;
      previous?.handle.close();
      watched.delete(path);
      try {
        const children = path === target ? names : [relative(path, target).split(sep)[0]];
        const targets = [basename(path), ...children];
        const handle = watch(checked.real, (_event, name) => {
          if (file || !name || targets.includes(name)) changed();
        });
        watched.set(path, { identity: checked.identity, handle });
        handle.on("error", () => {
          if (watched.get(path)?.handle === handle) watched.delete(path);
          handle.close();
          if (!closed) changed();
        });
      } catch {
        // Existing ancestor handles can still observe recovery on a later filesystem signal.
      }
    }
    for (const [path, value] of watched) {
      if (!desired.has(path) || identify(path, desired.get(path))?.identity !== value.identity) {
        value.handle.close();
        watched.delete(path);
      }
    }
    const current = desiredTargets();
    return desired.size !== current.size || [...current.keys()].some((path) => !desired.has(path));
  }

  return {
    refresh() {
      if (reconcile()) reconcile();
    },
    close() {
      closed = true;
      for (const { handle } of watched.values()) handle.close();
      watched.clear();
    },
  };
}
