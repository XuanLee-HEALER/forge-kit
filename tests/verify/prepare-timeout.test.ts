import { expect, test } from "bun:test";
import { join } from "node:path";
import { stringify } from "yaml";
import { prepareFixture, verifyFail, verifyPass } from "./prepare-fixture";

test("V1–V2 preparation limits resolve independently and bind the effective verification policy", () => {
  const f = prepareFixture();
  try {
    const { head } = f.open();
    const actions = { prepare: f.probe("prepare"), check: f.probe("check", "", "null", "verify") };
    const settings = { environment: "isolated" as const, prepare: ["prepare"] };
    const policy = (overrides: Parameters<typeof f.configure>[1]) => {
      f.configure(actions, { ...settings, ...overrides });
      expect(verifyPass(f.verify("--isolated"))).toMatchObject({ head });
      return f.receipts().at(-1)?.meta.policy_sha256;
    };
    const defaults = policy({});
    expect(defaults).toMatch(/^[a-f0-9]{64}$/);
    expect(policy({ timeout_ms: 120_000, prepare_timeout_ms: 300_000 })).toBe(defaults);
    const raisedStage = policy({ timeout_ms: 310_000 });
    expect(policy({ timeout_ms: 310_000, prepare_timeout_ms: 310_000 })).toBe(raisedStage);
    expect(policy({ timeout_ms: 310_000, prepare_timeout_ms: 300_000 })).not.toBe(raisedStage);
    const global = policy({ prepare_timeout_ms: 7_000 });
    expect(global).not.toBe(defaults);
    const repos = { service: { prepare_timeout_ms: 7_000 } };
    expect(policy({ prepare_timeout_ms: 8_000, repos })).toBe(global);
    expect(policy({ prepare_timeout_ms: 9_000, repos })).toBe(global);
    const readiness = () => {
      const result = f.call("ledger", "readiness", f.id, "--json");
      expect(result.out, result.err).not.toBe("");
      return JSON.parse(result.out);
    };
    expect(readiness().verification_hints).toEqual([]);
    const steps = f.steps().length;
    f.configure(actions, { ...settings, prepare_timeout_ms: 11_000 });
    expect(readiness().verification_hints).toHaveLength(1);
    const changed = verifyPass(f.verify("--isolated"));
    expect(changed).toMatchObject({ head });
    expect(changed.reused).not.toBe(true);
    expect(f.steps()).toHaveLength(steps + 2);
    expect(f.receipts().at(-1)?.meta.policy_sha256).not.toBe(global);
    expect(readiness().verification_hints).toEqual([]);
    expect(verifyPass(f.verify("--isolated"))).toMatchObject({ head, reused: true });

    const contract = f.call("instance", "contract", "verification");
    expect(contract.code, contract.err).toBe(0);
    expect(contract.out).toContain("repos.<repo>.prepare_timeout_ms");
    expect(contract.out).toMatch(/global prepare_timeout_ms.*max\(300000, timeout_ms\)/);
    expect(contract.out).toMatch(/timeout_ms \(default 120000\)/);

    for (const value of [0, -1, 1.5, 2_147_483_648, true, "1200", null]) {
      for (const field of ["timeout_ms", "prepare_timeout_ms"]) {
        const configuration = {
          repos: ["service"],
          extensions: { verification: { [field]: value } as Record<string, unknown> },
        };
        f.s.privateFile(".workbench/workbench.yaml", stringify(configuration));
        verifyFail(f.verify("--isolated"), new RegExp(field));
        if (field === "prepare_timeout_ms") {
          configuration.extensions.verification = { repos: { service: { [field]: value } } };
          f.s.privateFile(".workbench/workbench.yaml", stringify(configuration));
          verifyFail(f.verify("--isolated"), new RegExp(field));
        }
      }
    }
  } finally {
    f.s.cleanup();
  }
}, 75_000);

test("V1 explicit short preparation limit times out, then each prepare and stage gets its own clock", () => {
  const f = prepareFixture();
  try {
    f.open();
    const settings = { environment: "isolated" as const, prepare: ["first", "second"], timeout_ms: 1_600 };
    const slow = "await Bun.sleep(800);";
    const actions = {
      first: f.probe("first", slow),
      second: f.probe("second", slow),
      check: f.probe("check", slow, "null", "verify"),
      build: f.probe("build", slow, "null", "verify"),
    };
    f.configure(actions, { ...settings, prepare_timeout_ms: 250 });
    verifyFail(f.verify("--isolated"), /timeout|timed out/i);
    expect(f.steps().map(({ id }) => id)).toEqual(["first"]);
    expect(f.receipts().at(-1)).toMatchObject({ status: "fail", meta: { failed_phase: "prepare first" } });
    f.configure(actions, { ...settings, prepare_timeout_ms: 1_600 });
    verifyPass(f.verify("--isolated"));
    expect(
      f
        .steps()
        .slice(1)
        .map(({ id }) => id),
    ).toEqual(["first", "second", "check", "build"]);
  } finally {
    f.s.cleanup();
  }
}, 20_000);

test("V3 offline preparation preserves the original failure and can retry after warming cache", () => {
  const f = prepareFixture();
  try {
    const { head } = f.open();
    const cache = join(f.s.root, "offline-ready");
    const actions = {
      prepare: f.probe(
        "prepare",
        `if (!existsSync(${JSON.stringify(cache)})) {
        console.error(env.FORGE_VERIFY_OFFLINE ? "FIXTURE_OFFLINE_PACKAGE_MISSING" : "FIXTURE_PACKAGE_MISSING");
        process.exit(23);
      }`,
      ),
      check: f.probe("check", "", "null", "verify"),
    };
    f.configure(actions, { environment: "isolated", prepare: ["prepare"] });
    const online = verifyFail(f.verify("--isolated"), /Prepare action "prepare" failed \(exit 23\)/);
    expect(online).not.toMatch(/warm the cache|retry without --offline/i);
    const offline = verifyFail(
      f.verify("--isolated", "--offline"),
      /Prepare action "prepare" failed \(exit 23\)/,
    );
    expect(offline).toMatch(/cache may be missing.*warm the cache.*retry without --offline/i);
    expect(f.logs()).toContain("FIXTURE_OFFLINE_PACKAGE_MISSING");
    expect(f.steps().map(({ id, offline }) => [id, offline])).toEqual([
      ["prepare", undefined],
      ["prepare", "1"],
    ]);
    f.file(f.s.root, "offline-ready", "cached");
    expect(verifyPass(f.verify("--isolated", "--offline")).reused).not.toBe(true);
    expect(
      f
        .steps()
        .slice(-2)
        .map(({ id }) => id),
    ).toEqual(["prepare", "check"]);
    expect(f.receipts().map(({ sha, status }) => [sha, status])).toEqual([
      [head, "fail"],
      [head, "fail"],
      [head, "pass"],
    ]);
  } finally {
    f.s.cleanup();
  }
}, 20_000);
