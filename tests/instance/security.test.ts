import { expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { parse, stringify } from "yaml";
import { sandbox, type Sandbox } from "../helpers/sandbox";

const configPath = ".workbench/workbench.yaml";
const boundary = {
  mode: "pre_delivery",
  exposure: "Documented service interface",
  auth_boundary: "Service owns access decisions",
  multi_tenant: true,
  agentic: true,
  untrusted_inputs: ["Document metadata"],
  assets: ["Private documents"],
  out_of_scope: ["Operating system administration"],
};

function fixture(run: (s: Sandbox, configure: (security: unknown) => void) => void) {
  const s = sandbox();
  try {
    s.fresh();
    for (const name of ["default", "sibling"]) {
      const dir = join(s.work, name);
      mkdirSync(dir);
      s.git(dir, "init", "-b", "main");
      s.git(
        dir,
        "-c",
        "user.name=Fixture",
        "-c",
        "user.email=fixture@example.invalid",
        "commit",
        "--allow-empty",
        "-m",
        "Initial fixture",
      );
      expect(JSON.parse(s.ok([s.forge, "add-repo", name, "--workbench", "."])).registered).toBe(true);
    }
    const original = parse(s.read(configPath));
    run(s, (security) =>
      s.privateFile(
        configPath,
        stringify({
          ...original,
          extensions: { ...original.extensions, security },
        }),
      ),
    );
  } finally {
    s.cleanup();
  }
}

test("T10 security contract and effective values preserve per-field repository overrides", () => {
  fixture((s, configure) => {
    const show = (...selector: string[]) =>
      JSON.parse(s.ok([s.forge, "instance", "show", "security", ...selector, "--json"])).value;
    const contract = s.ok([s.forge, "instance", "contract", "security"]);
    for (const field of [...Object.keys(boundary), "none", "pre_delivery", "repos"])
      expect(contract).toContain(field);
    for (const selector of [[], ["default"], ["./default"], ["sibling"]])
      expect(show(...selector).mode).toBe("none");

    const override = { mode: "none", agentic: false, untrusted_inputs: [] };
    configure({ ...boundary, repos: { default: override } });
    expect(show()).toEqual(boundary);
    expect(show("default")).toEqual(boundary);
    expect(show("sibling")).toEqual(boundary);
    expect(show("./default")).toEqual({ ...boundary, ...override });
    expect(show("./sibling")).toEqual(boundary);
  });
}, 60_000);

test("T11 security queries reject invalid declarations and recover after correction", () => {
  fixture((s, configure) => {
    const invalid = [
      [{ unexpected: true }, "unexpected"],
      [{ mode: "unknown" }, "mode"],
      [{ exposure: true }, "exposure"],
      [{ auth_boundary: 1 }, "auth_boundary"],
      [{ multi_tenant: "true" }, "multi_tenant"],
      [{ agentic: 1 }, "agentic"],
      [{ untrusted_inputs: "document" }, "untrusted_inputs"],
      [{ assets: [1] }, "assets"],
      [{ out_of_scope: [false] }, "out_of_scope"],
      [{ repos: [] }, "repos"],
      [{ repos: { default: false } }, "default"],
      [{ repos: { default: { unexpected: true } } }, "unexpected"],
      [{ repos: { default: { agentic: "false" } } }, "agentic"],
    ] as const;
    for (const [security, field] of invalid) {
      configure(security);
      const result = s.run([s.forge, "instance", "show", "security", "./default", "--json"]);
      expect(result.code, field).not.toBe(0);
      expect(result.out, field).toBe("");
      expect(result.err, field).toContain(field);
    }
    configure(boundary);
    expect(JSON.parse(s.ok([s.forge, "instance", "show", "security", "--json"])).value).toEqual(boundary);
    const engineering = s.ok([s.forge, "instance", "show", "engineering", "--json"]);
    s.ok([s.forge, "sync", s.work]);
    expect(s.ok([s.forge, "instance", "show", "engineering", "--json"])).toBe(engineering);
    expect(JSON.parse(s.ok([s.forge, "doctor", s.work, "--json"])).ok).toBe(true);
  });
}, 60_000);
