import { spyOn } from "bun:test";
import * as fs from "node:fs";
import { join } from "node:path";
import { GitRead } from "../../src/git/read-policy";
import { installSystemInputFixture } from "../git/system-input-fixture";

const root = process.env.FORGE_FIXTURE_SYSTEM_ROOT!;
const state = join(root, "environment.json");
const output = join(root, "accesses.jsonl");
const log = (type: string, path: unknown) => {
  if (typeof path === "string" && path !== output)
    fs.appendFileSync(output, JSON.stringify([type, path]) + "\n");
};
const fixture = installSystemInputFixture(root, (path) => log("openSync", path));
const push = fixture.accesses.push.bind(fixture.accesses);
fixture.accesses.push = (...paths) => {
  for (const path of paths) log("system", path);
  return push(...paths);
};
const track = GitRead.prototype.track;
spyOn(GitRead.prototype, "track").mockImplementation(function (this: GitRead, path) {
  log("track", path);
  return track.call(this, path);
});
const readFile = fs.readFileSync;
spyOn(fs, "readFileSync").mockImplementation(((...args: Parameters<typeof readFile>) => {
  log("readFileSync", args[0]);
  return Reflect.apply(readFile, fs, args);
}) as typeof readFile);
// Inject only the fixture's synthetic environment changes before the real worker handles
// its next request, reproducing the original in-process tests' runtime substitutions.
process.on("message", () => {
  if (!fs.existsSync(state)) return;
  const env = JSON.parse(fs.readFileSync(state, "utf8")) as Record<string, string | null>;
  for (const [key, value] of Object.entries(env)) {
    if (value === null) delete process.env[key];
    else process.env[key] = value;
  }
});
