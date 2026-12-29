import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { releaseCLI } from "../helpers/historical-kit";
import { commandSummary, redactionCanary, redactionFragments } from "../helpers/redaction-fixture";
import { sandbox } from "../helpers/sandbox";

test("R01 installed cmdfmt masks provider tokens, PEM and sensitive assignments", () => {
  const s = sandbox();
  try {
    const candidate = releaseCLI(s);
    s.ok([candidate, "init", s.work]);
    s.ok([candidate, "sync", s.work]);
    const tokenTail = "FixtureTokenBody791245680";
    const keyTail = "FIXTUREKEY112233";
    const jwt = ["eyJmaXh0dXJlVXNhZ2U", "Rml4dHVyZVNpZ25hbA", "Rml4dHVyZVNpZ25hdHVyZQ"];
    const keys = [
      "PGPASSWORD",
      "MYSQL_PWD",
      "REDISCLI_AUTH",
      "SERVICE_SECRET",
      "SERVICE_TOKEN",
      "SERVICE_PASSWORD",
      "SERVICE_API_KEY",
    ];
    const flags = ["password", "token", "secret", "api-key"];
    const payloads = [
      { sample: redactionCanary, forbidden: redactionFragments },
      {
        sample:
          "-----BEGIN PRIVATE KEY-----\nfixturePemOpaqueFirst\nfixturePemOpaqueSecond\n-----END PRIVATE KEY-----",
        forbidden: ["fixturePemOpaqueFirst", "fixturePemOpaqueSecond"],
      },
      ...["AKIA", "ASIA"].map((prefix) => ({ sample: prefix + keyTail, forbidden: [keyTail] })),
      ...[
        "ghp_",
        "gho_",
        "ghu_",
        "ghs_",
        "ghr_",
        "github_pat_",
        "sk-proj-",
        "sk-ant-api03-",
        "sk-",
        "xoxb-",
        "xoxp-",
        "xoxa-",
        "xoxr-",
        "xoxs-",
      ].map((prefix) => ({ sample: prefix + tokenTail, forbidden: [tokenTail] })),
      { sample: jwt.join("."), forbidden: jwt },
      {
        sample: "postgres://FixtureUriUser:FixtureUriPass@fixture-db.invalid/test",
        forbidden: ["FixtureUriUser", "FixtureUriPass"],
      },
      { sample: "Bearer FixtureBearerBody11223", forbidden: ["FixtureBearerBody11223"] },
      ...keys.map((key) => ({
        sample: key + '="fixtureEnvFirst fixtureEnvSecond"',
        forbidden: ["fixtureEnvFirst", "fixtureEnvSecond"],
      })),
      ...flags.flatMap((flag) =>
        ["=", " "].map((joiner) => ({
          sample: "--" + flag + joiner + "'fixtureFlagFirst fixtureFlagSecond'",
          forbidden: ["fixtureFlagFirst", "fixtureFlagSecond"],
        })),
      ),
    ];
    for (const [i, { sample, forbidden }] of payloads.entries()) {
      const safe = "safe-label-" + i;
      const input = `fixture ${safe} ${sample} --token-count=42 HTTP_PORT=443 safe-tail`;
      const json = commandSummary(s, input);
      const parsed = JSON.parse(json);
      const oneline = commandSummary(s, input, true);
      expect(parsed, safe).toMatchObject({ env: "", target: "" });
      expect(typeof parsed.action, safe).toBe("string");
      expect(typeof parsed.redacted, safe).toBe("string");
      expect(parsed.redacted).toContain("--token-count=42 HTTP_PORT=443 safe-tail");
      for (const output of [json, oneline]) {
        expect(output).toContain(safe);
        for (const fragment of forbidden) expect(output).not.toContain(fragment);
      }
    }
  } finally {
    s.cleanup();
    expect(existsSync(s.root)).toBe(false);
  }
}, 30_000);
