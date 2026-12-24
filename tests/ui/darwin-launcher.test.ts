import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { adminFixture } from "./admin-fixture";

test("S4-04 Darwin browser launcher uses original argv and preserves registration on failure", () => {
  const f = adminFixture();
  try {
    const workspace = f.workspace("open", "Open Fixture");
    expect(f.run(["ui", "open", workspace])).toEqual({ code: 0, out: "", err: "" });
    const initial = f.read();
    const firstUrl = `http://forge.localhost:${initial.service.port}/w/${initial.instances[0].id}`;
    expect(f.launcherArgs()).toEqual([["open", firstUrl]]);
    initial.service.port = 5418;
    f.write(initial);
    const before = readFileSync(f.registry, "utf8");
    const url = `http://forge.localhost:5418/w/${initial.instances[0].id}`;
    const args = ["ui", "open", workspace, "--no-ui-register"];
    const failed = f.run(args, { env: { ...f.env, FAKE_OPEN_FAILURE: "1" } });
    expect(failed).toEqual({
      code: 1,
      out: "",
      err: `Cannot open the default browser. Open ${url} manually.\n`,
    });
    expect(f.launcherArgs()).toEqual([
      ["open", firstUrl],
      ["open", url],
    ]);
    expect(readFileSync(f.registry, "utf8")).toBe(before);
    expect(f.run(args)).toEqual({ code: 0, out: "", err: "" });
    expect(f.launcherArgs()).toEqual([
      ["open", firstUrl],
      ["open", url],
      ["open", url],
    ]);
    expect(readFileSync(f.registry, "utf8")).toBe(before);
  } finally {
    f.cleanup();
  }
});
