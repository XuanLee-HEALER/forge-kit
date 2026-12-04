import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { parse, stringify } from "yaml";
import { historicalKit, releaseCLI } from "./helpers/historical-kit";
import { kit, sandbox } from "./v05-sandbox";

for (const explicit of [true, false]) {
  test("T08 upgrade preserves v0.6.3 verification history and recovers " + (explicit ? "explicit" : "implicit") + " verification", () => {
    const s = sandbox();
    try {
      const previous = join(historicalKit(s, "0.6.3"), "bin/forge");
      s.ok([previous, "init", s.work]);
      const repo = join(s.work, "service");
      const trace = join(s.root, "command-runs");
      const tracked = ["package.json", "check.ts", "suite.test.ts"];
      mkdirSync(repo);
      writeFileSync(join(repo, "package.json"), JSON.stringify({scripts: {check: "bun check.ts", test: "bun test"}}));
      writeFileSync(join(repo, "check.ts"), `import {appendFileSync} from "node:fs"; appendFileSync(${JSON.stringify(trace)}, "static\\n");`);
      writeFileSync(join(repo, "suite.test.ts"), `import {test,expect} from "bun:test";
import {appendFileSync} from "node:fs";
test("historic project suite", () => { appendFileSync(${JSON.stringify(trace)}, "suite\\n"); expect(2+2).toBe(4); });`);
      const git = (...args: string[]) => s.git(repo, ...args).trim();
      git("init", "-b", "feature");
      git("config", "user.name", "Fixture");
      git("config", "user.email", "fixture@example.invalid");
      git("add", "--", ...tracked);
      git("commit", "-m", "project checks");
      const base = git("rev-parse", "HEAD");
      writeFileSync(join(repo, "revision.txt"), "review target");
      git("add", "--", "revision.txt");
      git("commit", "-m", "review target");
      const head = git("rev-parse", "HEAD");
      const configPath = join(s.work, ".workbench/workbench.yaml");
      const config = {...parse(readFileSync(configPath, "utf8")), repos: ["service"]};
      const extensions = {
        actions: {check: {purpose: "verify", argv: ["bun", "check.ts"]}, suite: {purpose: "verify", argv: ["bun", "test"]}},
        stages: {check: {action: "check"}, suite: {action: "suite"}},
        verification: {stages: ["check", "suite"]},
      };
      if (explicit) config.extensions = extensions;
      else delete config.extensions;
      writeFileSync(configPath, stringify(config));
      const configured = readFileSync(configPath);
      const tool = (...args: string[]) => s.run([s.forge, ...args]);
      const ok = (...args: string[]) => JSON.parse(s.ok([s.forge, ...args]));
      const ledger = (...args: string[]) => ok("ledger", ...args);
      const verify = ["verify", "--task", "upgrade", "--repo", "service"];
      const close = () => tool("ledger", "close", "upgrade", "--no-archive");
      const status = () => ledger("status", "--task", "upgrade", "--json");
      const receipts = () => status().events.filter((e: {event_type: string; payload_json: string}) =>
        e.event_type === "EVIDENCE_CAPTURED" && JSON.parse(e.payload_json).kind === "verify");

      ledger("open", "--id", "upgrade", "--title", "Verify after upgrade", "--repo", "service", "--branch", "feature",
        "--worktree", repo, "--base", base, "--head", head, "--endpoint", "local", "--depth", "targeted");
      s.privateFile(".workbench/specs/upgrade/scope.md", "Run the fixed checks on the reviewed fixture.");
      const freeze = ledger("freeze", "upgrade", "--lock-tests", "suite.test.ts").spec.freeze_seq;
      ledger("review-record", "upgrade", "--repo", "service", "--branch", "feature", "--base", base, "--head", head,
        "--role", "quality", "--status", "pass", "--summary", "Review the unchanged project contract",
        "--report", s.privateFile(".workbench/runs/upgrade/report.md", "Reviewed the target revision."));
      expect(ok(...verify)).toMatchObject({ok: true, head});
      const [old] = receipts();
      expect(JSON.parse(old.payload_json)).toMatchObject({kind: "verify", status: "pass", source: "tool", meta: {freeze_seq: freeze}});
      expect(readFileSync(trace, "utf8")).toBe("static\nsuite\n");

      const candidate = releaseCLI(s);
      s.ok([candidate, "sync", s.work]);
      expect(JSON.parse(s.read(".workbench/kit-lock.json")).kit_version).toBe("0.7.7");
      expect(readFileSync(configPath)).toEqual(configured);
      expect(receipts()).toContainEqual(old);
      const rejected = close();
      expect(rejected.code).not.toBe(0);
      expect(rejected.err + rejected.out).toContain("forge verify --task upgrade --repo service");
      expect(status().task.status).toBe("OPEN");
      if (!explicit) {
        const doctor = ok("doctor", s.work, "--json");
        expect(doctor.issues).toContainEqual(expect.objectContaining({check: "verification",
          message: expect.stringContaining('No verification stages configured for repository "service"')}));
        const refused = tool(...verify);
        expect(refused.code).not.toBe(0);
        expect(refused.err + refused.out).toContain("No verification stages configured");
        expect(readFileSync(trace, "utf8")).toBe("static\nsuite\n");
        expect(receipts().filter((e: {payload_json: string}) => JSON.parse(e.payload_json).status === "pass")).toEqual([old]);
        writeFileSync(configPath, stringify({...config, extensions}));
      }
      expect(ok(...verify)).toMatchObject({ok: true, head});
      expect(readFileSync(trace, "utf8")).toBe("static\nsuite\nstatic\nsuite\n");
      const newReceipt = JSON.parse(receipts().at(-1).payload_json);
      expect(newReceipt).toMatchObject({status: "pass", meta: {environment: "worktree", freeze_seq: freeze}});
      expect(newReceipt.meta.policy_sha256).not.toBe(JSON.parse(old.payload_json).meta.policy_sha256);
      expect(receipts()).toContainEqual(old);
      const closed = close();
      expect(closed.code, closed.err + closed.out).toBe(0);
      expect(status().task.status).toBe("CLOSED");
    } finally { s.cleanup(); }
  }, 45_000);
}

test("T08 candidate package and installed skills carry the public verification configuration", () => {
  const s = sandbox();
  try {
    const candidate = releaseCLI(s);
    const release = dirname(dirname(candidate));
    s.ok([candidate, "init", s.work]);
    const show = (name: string) => JSON.parse(s.ok([s.forge, "instance", "show", "skill", name, "--json"])).value.body;
    const apply = show("apply");
    const verify = show("verify");
    expect(apply).toMatch(/actions/);
    expect(apply).toMatch(/stages/);
    expect(apply).toMatch(/verification\.repos|仓级/);
    expect(verify).toMatch(/worktree/);
    expect(verify).toMatch(/isolated/);
    expect(verify).toMatch(/\$apply|extensions\.verification/);
    const template = readFileSync(join(release, "templates/workbench.yaml"), "utf8");
    for (const text of ["verification:", "worktree", "isolated", "stages:"]) expect(template).toContain(text);
    expect(JSON.parse(readFileSync(join(release, "package.json"), "utf8")).version).toBe("0.7.7");
    expect(Bun.TOML.parse(readFileSync(join(release, "kit.toml"), "utf8"))).toMatchObject({kit: {version: "0.7.7"}});

    const sentinel = "PRIVATE_VERIFICATION_FIXTURE_SENTINEL";
    for (const name of ["AGENTS.local.md", ".workbench/specs/test/scope.md", ".workbench/runs/test/receipt.json", ".workbench/env/credentials"]) {
      const path = join(release, name);
      mkdirSync(dirname(path), {recursive: true});
      writeFileSync(path, sentinel);
    }
    const tar = join(s.root, "candidate.tgz");
    s.ok(["bun", "pm", "pack", "--ignore-scripts", "--filename", tar], release);
    const listed = s.ok(["tar", "-tf", tar]);
    expect(listed).not.toMatch(/(?:\.workbench|^package\/AGENTS\.local\.md$|\/tests\/)/m);
    for (const expected of ["bin/forge", "dist/cli.js", "kit.toml", "package.json", "core/AGENTS.md",
      "core/.agents/skills/review/references/api-doc-rubric.md", "templates/workbench.yaml"])
      expect(listed).toContain("package/" + expected);
    const unpacked = join(s.root, "unpacked");
    mkdirSync(unpacked);
    s.ok(["tar", "-xf", tar, "-C", unpacked]);
    for (const path of new Bun.Glob("**/*").scanSync({cwd: unpacked, dot: true, onlyFiles: true}))
      expect(readFileSync(join(unpacked, path), "utf8"), path).not.toContain(sentinel);
    const obsolete = "lang-check";
    for (const dir of ["src", "core"]) for (const path of new Bun.Glob("**/*").scanSync({cwd: join(kit, dir), dot: true, onlyFiles: true}))
      expect(readFileSync(join(kit, dir, path), "utf8"), path).not.toContain(obsolete);
    for (const path of [join(kit, "src", obsolete + ".ts"), join(kit, "tests", obsolete + ".test.ts")])
      expect(existsSync(path)).toBe(false);
  } finally { s.cleanup(); }
}, 20_000);
