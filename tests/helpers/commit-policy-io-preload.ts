import { readFileSync } from "node:fs";
import { join } from "node:path";

const probeModule = JSON.stringify(join(import.meta.dir, "commit-policy-io-probe.ts"));
// Bun filesystem exports cannot be reassigned. Replace imports before linking
// the candidate entry while forwarding every call outside the watched path.
Bun.plugin({
  name: "Commit policy fixture file observation",
  setup(build) {
    build.onLoad({ filter: /\/src\/(?:guard|shared)\/.*\.ts$/ }, ({ path }) => ({
      loader: "ts",
      contents: readFileSync(path, "utf8").replaceAll('"node:fs"', probeModule),
    }));
  },
});
