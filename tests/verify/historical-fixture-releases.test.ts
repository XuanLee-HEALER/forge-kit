import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { bundles, type HistoricalVersion, releases } from "../../scripts/historical-fixture-releases";

// These are the six bundle digests slated for replacement from edab9d95.
const previousBundles = {
  "0.5.2": [
    "89a757dd7dcb349a75572cdd8b7444cf0f4bef77aa56c3d1a01f41058c5ba04f",
    "9cfde987d53974b490d508fa70ede0dedb2cea5c3a9eb515ac30ccd466c955ac",
  ],
  "0.5.3": [
    "fb1b7ed422edab73aaf4309e837c4b5ef17c72ca4330e19029d19d3016bd54cd",
    "d6f36d7ba00b18c1a3391f1e5812cf0639ad97b774035bf3f995ab326ab99e4b",
  ],
  "0.5.4": [
    "47eaf3e96d6f73192bf4481008aca5553d7f76bed5465b7b0c3f535a81f3a89a",
    "5cb9a803afccb32315512223d6f2f20d6bb0ef54e18cfec1ed62097b19e203df",
  ],
} as const;

/** Keep the fixed baseline comparison independent of local Git history and object ordering. */
function fingerprint(table: Record<string, readonly (string | null)[]>) {
  const sorted = Object.keys(table)
    .sort()
    .map((version) => [version, table[version]]);
  return createHash("sha256").update(JSON.stringify(sorted)).digest("hex");
}

test("T01 only the six approved historical bundle digests differ from the release mapping baseline", () => {
  expect(fingerprint(releases)).toBe("e48e63bf071d51cb6474ea46c5309d58ee1ad1dc406be0a5bdf90806c675699a");
  const stableBundleDigests = Object.fromEntries(
    (Object.keys(bundles) as HistoricalVersion[]).map((version) => [
      version,
      Object.hasOwn(previousBundles, version)
        ? bundles[version].map((digest, index) => (index < 2 ? null : digest))
        : bundles[version],
    ]),
  );
  expect(fingerprint(stableBundleDigests)).toBe(
    "4eefc590cfb179a341a7dd8aad9c9459d32069461924d20e83d8d804974b12a4",
  );

  for (const version of Object.keys(previousBundles) as (keyof typeof previousBundles)[]) {
    const [cli, review] = bundles[version];
    const [oldCli, oldReview] = previousBundles[version];
    expect(cli, `${version} CLI`).toMatch(/^[a-f0-9]{64}$/);
    expect(cli, `${version} CLI`).not.toBe(oldCli);
    expect(review, `${version} review`).toMatch(/^[a-f0-9]{64}$/);
    expect(review, `${version} review`).not.toBe(oldReview);
  }
});
