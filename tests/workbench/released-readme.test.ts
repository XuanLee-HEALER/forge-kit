import { expect, test } from "bun:test";
import { join } from "node:path";
import { digest, historicalKit } from "../helpers/historical-kit";
import { sandbox } from "../helpers/sandbox";

test("T18 the historical 0.6.0 release carries its approved README", () => {
  const s = sandbox();
  try {
    const old = historicalKit(s, "0.6.0");
    expect(digest(join(old, "README.md"))).toBe(
      "0f0627b1aa3bb2b9aadbf2e4801dafb0c38be30feb9e5b89baef40be7f1be65e",
    );
  } finally {
    s.cleanup();
  }
}, 30_000);
