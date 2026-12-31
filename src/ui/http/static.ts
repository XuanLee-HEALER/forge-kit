import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { realpathWithin, withBoundRegularFile } from "../../shared/fs-safe";
import { instanceId, taskId } from "./validation";
import { securityHeaders } from "./response";
import { notFound, UiError } from "./http-error";
export const contentTypes = {
  "index.html": "text/html; charset=utf-8",
  "app.js": "text/javascript; charset=utf-8",
  "app.css": "text/css; charset=utf-8",
};
export type StaticFile = keyof typeof contentTypes;
function staticName(parts: string[]): StaticFile {
  if (parts.length === 1 && !parts[0]) return "index.html";
  if (parts.length === 1 && Object.hasOwn(contentTypes, parts[0])) return parts[0] as StaticFile;
  if (
    parts[0] === "w" &&
    (parts.length === 2 ||
      (parts.length === 3 && parts[2] === "cost") ||
      (parts.length === 4 && parts[2] === "tasks"))
  ) {
    instanceId(parts[1]);
    if (parts.length === 4) taskId(parts[3]);
    return "index.html";
  }
  throw notFound();
}

/** Read a built asset by fixed name, with no fallback to paths supplied by the browser. */
export function staticBytes(root: string, name: StaticFile): Buffer {
  try {
    const path = join(root, name);
    const checked = lstatSync(path, { bigint: true });
    if (!checked.isFile() || realpathWithin(root, path, { includeRoot: false }) !== path) throw new Error();
    return withBoundRegularFile(path, checked, (fd) => readFileSync(fd));
  } catch {
    throw new UiError(
      503,
      "static_unavailable",
      "Forge UI assets are unavailable. Build the kit and retry.",
      true,
    );
  }
}

export function readStatic(root: string, parts: string[]) {
  const name = staticName(parts);
  return new Response(new Uint8Array(staticBytes(root, name)), {
    headers: { ...securityHeaders, "Content-Type": contentTypes[name] },
  });
}
