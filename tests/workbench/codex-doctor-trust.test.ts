import { expect, test } from "bun:test";
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { releaseCLI } from "../helpers/historical-kit";
import { sandbox } from "../helpers/sandbox";

test("C02 regression: doctor JSON reports all trusted hooks and preserves text diagnostics", () => {
  const s = sandbox();
  try {
    const forge = releaseCLI(s);
    s.ok([forge, "init", s.work, "--no-ui-register"], s.root);

    const codexHome = join(s.root, "custom-codex");
    s.env.CODEX_HOME = codexHome;
    mkdirSync(codexHome);
    const configPath = join(codexHome, "config.toml");
    const hooksPath = realpathSync(join(s.work, ".codex/hooks.json"));
    const hooksBytes = readFileSync(hooksPath);
    const hooks = JSON.parse(hooksBytes.toString()).hooks as Record<string, { hooks: unknown[] }[]>;
    const keys = Object.entries(hooks).flatMap(([event, groups]) =>
      groups.flatMap(({ hooks }, groupIndex) =>
        hooks.map(
          (_, hookIndex) =>
            `${hooksPath}:${event.replace(/([a-z])([A-Z])/g, "$1_$2").toLowerCase()}:${groupIndex}:${hookIndex}`,
        ),
      ),
    );
    expect(keys.length).toBeGreaterThan(0);
    const config = 'model = "fixture"\n';
    writeFileSync(configPath, config);
    const untrusted = s.ok([forge, "doctor"], s.work);
    expect(untrusted).toContain("All checks passed.");
    expect(untrusted).toContain(
      `  [HINT] (hooks-trust) Codex hooks in ${hooksPath} have 0/${keys.length} trusted handler(s) in ~/.codex/config.toml. Open Codex in this workbench and approve via /hooks (or Codex Desktop Settings -> Hooks) to activate guard & ledger hooks.`,
    );

    const trustedConfig =
      config +
      keys
        .map(
          (key, index) =>
            `[hooks.state.${JSON.stringify(key)}]\ntrusted_hash = "sha256:${index.toString(16).padStart(64, "0")}"\n`,
        )
        .join("\n");
    writeFileSync(configPath, trustedConfig);
    const report = JSON.parse(s.ok([forge, "doctor", "--json"], s.work));
    expect(report.ok).toBe(true);
    expect(report.hooks_trust).toEqual({
      checked: true,
      trustedCount: keys.length,
      totalCount: keys.length,
      hooksPath,
    });
    const trusted = s.ok([forge, "doctor"], s.work);
    expect(trusted).toContain("All checks passed.");
    expect(trusted).not.toContain("[HINT] (hooks-trust)");
    expect(readFileSync(configPath, "utf8")).toBe(trustedConfig);
    expect(readFileSync(hooksPath)).toEqual(hooksBytes);
  } finally {
    s.cleanup();
  }
}, 120_000);
