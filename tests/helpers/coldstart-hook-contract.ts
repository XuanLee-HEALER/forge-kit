import { currentVersion } from "./current-version";
import { expect } from "bun:test";
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Sandbox } from "./sandbox";

function trustKeys(path: string) {
  const { hooks } = JSON.parse(readFileSync(path, "utf8")) as {
    hooks: Record<string, Array<{ hooks: unknown[] }>>;
  };
  return Object.entries(hooks).flatMap(([event, groups]) =>
    groups.flatMap((group, groupIndex) =>
      group.hooks.map((_, hookIndex) =>
        [path, event.replace(/([a-z])([A-Z])/g, "$1_$2").toLowerCase(), groupIndex, hookIndex].join(":"),
      ),
    ),
  );
}

export function expectTrustRecovery(hint: string) {
  expect(hint).toMatch(/(?:current|already open|existing)[\s\S]*(?:session|Codex)/i);
  expect(hint).toMatch(
    /(?:cannot|can't|won't|does not|will not)[\s\S]*(?:discover|detect|load|see|recognize)/i,
  );
  expect(hint).toMatch(/(?:exit|close|quit)[\s\S]*codex resume -C <dir> <session_id>/i);
  expect(hint).toMatch(/(?:new|fresh) (?:Codex )?session/i);
  expect(hint).toContain("/hooks");
  expect(hint).toMatch(/Codex Desktop Settings\s*(?:->|→)\s*Hooks/i);
}

/** H01–H03: actual target, trust states and unavailable config, init conflict/retry. */
export function checkColdstartHooks(s: Sandbox, cli: string[]) {
  const codex = join(s.home, "custom-codex");
  mkdirSync(codex);
  s.env.CODEX_HOME = codex;
  const config = join(codex, "config.toml");
  const base = 'model = "fixture"\n';
  const init = (target: string) => [...cli, "init", target, "--no-ui-register"];
  const other = join(s.root, "other-workbench");
  writeFileSync(config, base);
  s.ok(init(other), s.root);
  const otherKeys = trustKeys(realpathSync(join(other, ".codex/hooks.json")));
  const state = (keys: string[]) =>
    base +
    keys
      .map(
        (key) =>
          "[hooks.state." + JSON.stringify(key) + ']\ntrusted_hash = "sha256:' + "0".repeat(64) + '"\n',
      )
      .join("\n");
  const otherConfig = state(otherKeys);
  writeFileSync(config, otherConfig);

  const target = s.work;
  const conflict = join(target, "AGENTS.md");
  writeFileSync(conflict, "fixture user file");
  const rejected = s.run(init(target), s.root);
  expect(rejected.code).not.toBe(0);
  expect(rejected.err + rejected.out).toMatch(/unmanaged.*AGENTS\.md/i);
  expect(readFileSync(conflict, "utf8")).toBe("fixture user file");
  expect(existsSync(join(target, ".workbench/kit-lock.json"))).toBe(false);
  expect(readFileSync(config, "utf8")).toBe(otherConfig);
  rmSync(conflict);

  const first = JSON.parse(s.ok(init(target), s.root));
  expect(first.root).toBe(realpathSync(target));
  expect(first.lock).toMatchObject({ kit_version: currentVersion });
  expect(Array.isArray(first.preserved)).toBe(true);
  const path = realpathSync(join(target, ".codex/hooks.json"));
  const original = readFileSync(path);
  const keys = trustKeys(path);
  expect(keys.length).toBeGreaterThan(1);
  expect(first.hooks_trust).toMatchObject({
    checked: true,
    trustedCount: 0,
    totalCount: keys.length,
    hooksPath: path,
  });
  expectTrustRecovery(first.hooks_trust.hint);
  const firstDoctor = JSON.parse(s.ok([...cli, "doctor", "--json"], target));
  expect(firstDoctor.ok).toBe(true);
  expect(firstDoctor.hooks_trust).toEqual(first.hooks_trust);
  expect(readFileSync(config, "utf8")).toBe(otherConfig);
  expect(readFileSync(path)).toEqual(original);
  for (const [contents, checked, count] of [
    [otherConfig, true, 0],
    [state([...otherKeys, keys[0]]), true, 1],
    [state([...otherKeys, ...keys]), true, keys.length],
    ["invalid = [\n", false, 0],
    [null, false, 0],
  ] as const) {
    if (contents === null) rmSync(config);
    else writeFileSync(config, contents);
    const installed = JSON.parse(s.ok(init(target), s.root));
    const doctor = JSON.parse(s.ok([...cli, "doctor", "--json"], target));
    const report = doctor.hooks_trust;
    expect(doctor.ok).toBe(true);
    expect(installed.hooks_trust).toEqual(report);
    expect(report).toMatchObject({
      checked,
      trustedCount: count,
      totalCount: checked ? keys.length : 0,
      hooksPath: path,
    });
    const text = s.ok([...cli, "doctor"], target);
    expect(text).toContain("All checks passed.");
    if (checked && count < keys.length) {
      expectTrustRecovery(report.hint);
      expect(text).toContain(count + "/" + keys.length + " trusted handler(s)");
      expectTrustRecovery(text);
    } else {
      expect(report).not.toHaveProperty("hint");
      expect(text).not.toContain("[HINT] (hooks-trust)");
    }
    expect(readFileSync(path)).toEqual(original);
    if (contents === null) expect(existsSync(config)).toBe(false);
    else expect(readFileSync(config, "utf8")).toBe(contents);
  }
}
