import { expect, test } from "bun:test";
import { chmodSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parse, stringify } from "yaml";
import { resolveInstance, type VerificationEnvironment } from "../../src/workbench/instance";
import { verificationPolicy } from "../../src/workbench/workflow-config";
import { child, childSession, parent, parentSession, withAbsorbFixture } from "../ledger/absorb-fixture";
import { prepareFixture, verifyFail, verifyPass } from "./prepare-fixture";

test("T02 effective and configured environment, ordered IDs, stage and action fields bind policy", () => {
  const f = prepareFixture({ "nested/marker": "nested cwd" });
  try {
    const first = f.probe("first");
    const second = f.probe("second");
    const check = f.probe("check", "", "null", "verify");
    const parser = { purpose: "parse" as const, cwd: ".", argv: ["/usr/bin/true"] };
    f.configure(
      {
        first,
        second,
        otherPrepare: first,
        check,
        alternateCheck: { ...check, argv: [...check.argv, "--", "alternate"] },
        parser,
        otherParser: parser,
      },
      {
        environment: "worktree",
        prepare: ["first", "second"],
        stages: ["check", "next"],
        timeout_ms: 10_000,
      },
      {
        check: { action: "check", failure_parser: "parser" },
        next: { action: "check" },
        otherStage: { action: "check" },
      },
    );
    const { head } = f.open();
    const path = join(f.s.work, ".workbench/workbench.yaml");
    const read = (environment: VerificationEnvironment) =>
      verificationPolicy(f.s.work, "service", head, resolveInstance(f.s.work), environment, f.dir);
    const original = f.s.read(".workbench/workbench.yaml");
    const environments = ["worktree", "isolated"] as const;
    const baseline = environments.map(read);
    expect(environments.map(read)).toEqual(baseline);
    expect(baseline[0]).not.toBe(baseline[1]);

    verifyPass(f.verify("--isolated"));
    expect(f.receipts().at(-1)).toMatchObject({
      sha: head,
      status: "pass",
      meta: { environment: "isolated", policy_sha256: baseline[1] },
    });

    for (const [keys, value] of [
      [["verification", "environment"], "isolated"],
      [["verification", "timeout_ms"], 11_000],
      [
        ["verification", "prepare"],
        ["otherPrepare", "second"],
      ],
      [
        ["verification", "prepare"],
        ["second", "first"],
      ],
      [
        ["verification", "stages"],
        ["check", "otherStage"],
      ],
      [["stages", "next", "action"], "alternateCheck"],
      [
        ["verification", "stages"],
        ["next", "check"],
      ],
      [
        ["stages", "check", "options"],
        ["--", "stage-option"],
      ],
      [["stages", "check", "failure_parser"], "otherParser"],
      [
        ["actions", "check", "argv"],
        [...check.argv, "--", "different-argv"],
      ],
      [["actions", "check", "cwd"], "service/nested"],
    ] as const) {
      const document = parse(original);
      const mapping = keys.slice(0, -1).reduce((parent, key) => parent[key], document.extensions);
      mapping[keys.at(-1)!] = value;
      writeFileSync(path, stringify(document));
      const current = environments.map(read);
      for (const [index, hash] of current.entries()) {
        expect(hash, keys.join(".") + " " + environments[index]).not.toBe(baseline[index]);
      }
      expect(environments.map(read)).toEqual(current);
    }
  } finally {
    f.s.cleanup();
  }
}, 20_000);

for (const material of ["program", "script", "input"] as const) {
  test("T02 binds the target path, blob and Git mode for declared project " + material, () => {
    const f = prepareFixture({ "tool.sh": "#!/bin/sh\nexit 0\n", "rules.txt": "baseline" });
    try {
      const filename = material === "input" ? "rules.txt" : "tool.sh";
      const path = join(f.dir, filename);
      const check = f.probe("check", "", "null", "verify");
      if (material === "program") check.argv = ["./tool.sh"];
      if (material === "script") check.argv = ["/bin/sh", "./tool.sh"];
      if (material === "input") check.inputs = ["rules.txt"];
      f.configure({ check }, { environment: "isolated" });
      const read = (head: string) =>
        verificationPolicy(f.s.work, "service", head, resolveInstance(f.s.work), "isolated", f.dir);
      if (material === "program") {
        expect(() => read(f.base)).toThrow(/tool\.sh/);
        chmodSync(path, 0o755);
        f.commit(f.dir, "make program executable", filename);
      }
      const before = f.git(f.dir, "rev-parse", "HEAD");
      const prior = read(before);
      f.file(f.dir, filename, material === "input" ? "candidate" : "#!/bin/sh\n# candidate\nexit 0\n");
      const changed = f.commit(f.dir, "change declared bytes", filename);
      expect(read(changed)).not.toBe(read(before));
      chmodSync(path, material === "program" ? 0o644 : 0o755);
      const mode = f.commit(f.dir, "change declared mode", filename);
      if (material === "program") expect(() => read(mode)).toThrow(/tool\.sh/);
      else expect(read(mode)).not.toBe(read(changed));
      expect(f.git(f.source, "rev-parse", "HEAD")).toBe(f.base);
      expect(read(before)).toBe(prior);

      const head = f.open().head;
      if (material === "program") {
        verifyFail(f.verify(), /tool\.sh/);
        expect(f.steps()).toEqual([]);
        expect(f.receipts().some(({ status }) => status === "pass")).toBe(false);
      } else {
        verifyPass(f.verify());
        expect(f.receipts().at(-1)).toMatchObject({ sha: head, meta: { policy_sha256: read(mode) } });
      }
    } finally {
      f.s.cleanup();
    }
  }, 20_000);
}

test("T02 binds instance executable and parser material, and rejects invalid declared inputs", () => {
  const f = prepareFixture();
  try {
    const local = join(f.adapters, "local-check");
    const parser = join(f.adapters, "parser.sh");
    writeFileSync(local, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    f.file(f.adapters, "parser.sh", "#!/bin/sh\nexit 0\n");
    f.file(f.adapters, "parser-input.txt", "initial rules");
    const actions = {
      check: { purpose: "verify" as const, cwd: ".workbench/actions", argv: ["./local-check"] },
      parser: {
        purpose: "parse" as const,
        cwd: ".workbench/actions",
        argv: ["/bin/sh", "./parser.sh"],
        inputs: ["parser-input.txt"],
      },
    };
    const stages = { check: { action: "check", failure_parser: "parser" } };
    const configure = () => f.configure(actions, { environment: "isolated" }, stages);
    configure();
    const { head } = f.open();
    const read = () =>
      verificationPolicy(f.s.work, "service", head, resolveInstance(f.s.work), "isolated", f.dir);
    for (const [path, bytes] of [
      [local, "#!/bin/sh\n# revised program\nexit 0\n"],
      [parser, "#!/bin/sh\n# revised parser\nexit 0\n"],
      [join(f.adapters, "parser-input.txt"), "revised parser rules"],
    ]) {
      const prior = read();
      writeFileSync(path, bytes);
      expect(read()).not.toBe(prior);
    }
    verifyPass(f.verify());
    const history = f.receipts();
    const outside = join(f.s.root, "outside.txt");
    writeFileSync(outside, "outside instance");
    symlinkSync(outside, join(f.adapters, "external-link"));
    for (const name of ["missing.txt", "../workbench.yaml", "external-link", "."]) {
      actions.parser.inputs = [name];
      configure();
      verifyFail(f.verify(), /inputs|relative|regular|outside|escape/i);
      expect(f.receipts().filter(({ status }) => status === "pass")).toEqual(history);
    }
  } finally {
    f.s.cleanup();
  }
}, 20_000);

test("P04 omitted and explicit 4 MiB produce the baseline verification receipt digest", () => {
  const f = prepareFixture();
  try {
    const checks = { check: { purpose: "verify" as const, cwd: ".", argv: ["/usr/bin/true"] } };
    f.configure(checks, { environment: "worktree" });
    const { head } = f.open();
    const read = () =>
      verificationPolicy(f.s.work, "service", head, resolveInstance(f.s.work), "worktree", f.dir);
    // The baseline candidate emitted this receipt digest for the fixture's external check action.
    const baseline = "ec4d13368a9442e1b697886af79129be0b255525a011a71943a223d0c1d73ad3";
    expect(read()).toBe(baseline);
    verifyPass(f.verify());
    expect(f.receipts()).toMatchObject([{ sha: head, status: "pass", meta: { policy_sha256: baseline } }]);
    const path = ".workbench/workbench.yaml";
    const configured = parse(f.s.read(path));
    configured.extensions.verification.max_parser_input_mb = 4;
    f.s.privateFile(path, stringify(configured));
    expect(read()).toBe(baseline);
    expect(verifyPass(f.verify())).toMatchObject({ ok: true, head, reused: true });
    expect(f.receipts()).toHaveLength(1);
  } finally {
    f.s.cleanup();
  }
}, 20_000);

test("P04 a parser-limit change blocks readiness reuse and absorption only in repos with a new effective limit", async () => {
  await withAbsorbFixture((f) => {
    const path = ".workbench/workbench.yaml";
    const first = parse(f.s.read(path));
    first.extensions.verification.repos = { stable: { max_parser_input_mb: 16 } };
    f.s.privateFile(path, stringify(first));

    const changed = f.repo("app");
    const pinned = f.repo("stable");
    const repos = [changed, pinned] as const;
    f.task(parentSession, parent);
    for (const repo of repos) f.attach("parent", repo, repo.base, repo.startParent());
    f.freeze(parentSession, parent);
    const verifyEvent = (task: string, repo: string) => {
      const event = f
        .status(task)
        .events.findLast(
          ({ event_type, repo: name, payload_json }) =>
            event_type === "EVIDENCE_CAPTURED" && name === repo && JSON.parse(payload_json).kind === "verify",
        );
      expect(event).toBeDefined();
      return { seq: event!.seq, policy: JSON.parse(event!.payload_json).meta.policy_sha256 };
    };
    for (const repo of repos) {
      f.review("parent", repo, repo.base, repo.head());
      f.verify("parent", repo);
      expect(f.readiness(repo.name).ready).toBe(true);
    }
    const oldPinned = verifyEvent(parent, pinned.name);
    f.task(childSession, child, "--parent", parent);
    for (const repo of repos) {
      repo.startChild(repo.base);
      // Keep equal file content without introducing the parent's post-P0 commit.
      writeFileSync(join(repo.childDir, "parent.txt"), readFileSync(join(repo.dir, "parent.txt")));
      repo.short("add", "--", "parent.txt");
      repo.short("commit", "-m", "Independent child change matching parent content");
      expect(repo.ancestor(repo.head(), repo.childHead())).toBe(false);
      f.attach("child", repo, repo.base, repo.childCommit("notes.txt", "Short follow-up"));
    }
    f.freeze(childSession, child);
    for (const repo of repos) {
      f.review("child", repo, repo.base, repo.childHead());
      f.verify("child", repo);
    }
    f.closeChild();

    const changedLimit = structuredClone(first);
    changedLimit.extensions.verification.max_parser_input_mb = 8;
    f.s.privateFile(path, stringify(changedLimit));
    expect(f.readiness(changed.name).missing.join("\n")).toMatch(/verification|验证/i);
    expect(f.readiness(pinned.name).missing.join("\n")).not.toMatch(/verification|验证/i);
    expect(f.verify("parent", pinned)).toMatchObject({ reused: true });
    expect(verifyEvent(parent, pinned.name)).toEqual(oldPinned);

    for (const repo of repos) {
      repo.merge("--no-ff");
      expect(repo.ancestor(repo.childHead(), repo.head())).toBe(true);
      expect(repo.head()).not.toBe(repo.childHead());
      expect(repo.tree(repo.head())).toBe(repo.tree(repo.childHead()));
    }
    const absorbed = f.absorb();
    expect(absorbed.results).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          repo: changed.name,
          new_head: changed.head(),
          verification: expect.objectContaining({ inherited: false }),
          next_steps: expect.arrayContaining([
            expect.stringContaining(`forge verify --task ${parent} --repo ${changed.name} --isolated`),
          ]),
        }),
        expect.objectContaining({
          repo: pinned.name,
          new_head: pinned.head(),
          verification: expect.objectContaining({ inherited: true }),
        }),
      ]),
    );
    expect(f.readiness(changed.name).ready).toBe(false);
    expect(f.readiness(pinned.name).ready).toBe(true);
    f.verify("parent", changed);
    expect(verifyEvent(parent, changed.name).policy).not.toBe(verifyEvent(child, changed.name).policy);
    expect(verifyEvent(child, pinned.name).policy).toBe(oldPinned.policy);
    expect(f.readiness(changed.name).ready).toBe(true);
  });
}, 45_000);
