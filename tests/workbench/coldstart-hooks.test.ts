import { test } from "bun:test";
import { checkColdstartHooks } from "../helpers/coldstart-hook-contract";
import { releaseCLI } from "../helpers/historical-kit";
import { sandbox } from "../helpers/sandbox";

test("H01–H03 built release reports trust at the actual init target and preserves installation protection", () => {
  const s = sandbox();
  try {
    checkColdstartHooks(s, [releaseCLI(s)]);
  } finally {
    s.cleanup();
  }
}, 120_000);
