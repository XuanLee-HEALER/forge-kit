import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { isolateAccount, mockUnavailableRex } from "../../scripts/test-environment";

// Apply before loading any test module, including tests invoking Forge in-process.
const root = realpathSync(mkdtempSync(join(tmpdir(), "forge-test-account-")));
process.on("exit", () => rmSync(root, { recursive: true, force: true }));
const home = join(root, "home");
const bin = join(root, "bin");
mkdirSync(home);
mockUnavailableRex(bin);
isolateAccount(process.env, home);
process.env.PATH = [bin, process.env.PATH].filter(Boolean).join(delimiter);
