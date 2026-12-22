import { expect } from "bun:test";
import { join } from "node:path";
import { kit, type Sandbox } from "../helpers/sandbox";

export function buildHookBundle(build: Sandbox) {
  const dist = join(build.root, "dist");
  build.ok([process.execPath, "scripts/build.ts", dist, "--cli-only"], kit);
  return join(dist, "cli.js");
}

/** Read the response from the installed hook group rather than calling its handler directly. */
export function installedHook(s: Sandbox, event: string, fields: Record<string, unknown> = {}) {
  const responses = s.hook(event, fields);
  expect(responses).toHaveLength(1);
  const [result] = responses;
  expect(result.code, result.text).toBe(0);
  return result.text.trim() ? JSON.parse(result.text) : undefined;
}

export function compactContext(s: Sandbox, fields: Record<string, unknown> = {}) {
  const result = installedHook(s, "SessionStart", { source: "compact", ...fields });
  expect(result).toMatchObject({
    hookSpecificOutput: { hookEventName: "SessionStart" },
  });
  const context = result.hookSpecificOutput.additionalContext as string;
  expect(typeof context).toBe("string");
  return context;
}
