import { expect, test } from "bun:test";
import { parse, stringify } from "yaml";
import { refusal, success, withLifecycle } from "../helpers/lifecycle-fixture";
import { bootstrap, sandbox } from "../helpers/sandbox";

const timeout = 60_000;

test(
  "public review and failure-parser contracts describe the freeze and interpreter prerequisites outside a workbench",
  () => {
    const s = sandbox();
    try {
      const contract = (kind: string, ...args: string[]) =>
        s.ok([bootstrap, "instance", "contract", kind, ...args]);
      const review = JSON.parse(contract("review", "--json"));
      const freeze = review.verify_steps.findIndex((step: string) =>
        step.includes("forge ledger freeze <task-id>"),
      );
      const readiness = review.verify_steps.findIndex((step: string) =>
        step.includes("forge ledger readiness"),
      );
      expect(freeze).toBeGreaterThanOrEqual(0);
      expect(readiness).toBeGreaterThan(freeze);
      const reviewText = contract("review");
      expect(reviewText).toContain("bindings[].required_review_roles");
      expect(reviewText).toMatch(
        /(?:after|once|requires?)[^\n.]*\b(?:freez\w*|frozen)\b|\bfreez\w*\b[^\n.]*before\s+(?:forge ledger )?readiness|(?:冻结后|先冻结)/i,
      );
      expect(reviewText.indexOf(review.verify_steps[readiness])).toBeGreaterThan(
        reviewText.indexOf(review.verify_steps[freeze]),
      );

      const parser = JSON.parse(contract("failure_parser", "--json"));
      for (const entry of [Object.values(parser).flat().join("\n"), contract("failure_parser")]) {
        expect(entry).toMatch(/macOS/i);
        expect(entry).toContain("/usr/bin/python3");
        expect(entry).toMatch(/xcrun shim/i);
        expect(entry).toMatch(/read.only|只读/i);
        expect(entry).toMatch(/fork/i);
        expect(entry).toMatch(/(?:fail|拒绝|失败)/i);
        expect(entry).toMatch(/\bbun\b/i);
        expect(entry).toMatch(/non[- ]shim|非 shim/i);
      }
    } finally {
      s.cleanup();
    }
  },
  timeout,
);

test(
  "readiness reports configured roles only after a successful freeze with each test lock",
  () => {
    withLifecycle(bootstrap, (f) => {
      const { s } = f;
      const id = "review-contract";
      const repo = f.initRepo("service");
      const configPath = ".workbench/workbench.yaml";
      const config = parse(s.read(configPath));
      config.extensions.review = {
        required_roles: { targeted: ["quality"] },
        role_triggers: [{ role: "comments", globs: ["product.txt"] }],
      };
      s.privateFile(configPath, stringify(config));
      f.ledger(
        "open",
        "--id",
        id,
        "--title",
        "Review order",
        "--repo",
        repo.name,
        "--branch",
        repo.branch,
        "--worktree",
        repo.dir,
        "--base",
        repo.base,
        "--head",
        repo.head(),
        "--endpoint",
        "local",
        "--depth",
        "targeted",
      );
      s.privateFile(
        `.workbench/specs/${id}/scope.md`,
        "Review the fixture change.\n\n## Assumptions & Missing Inputs\n- NONE\n",
      );
      const binding = { repo: repo.name, branch: repo.branch, head: repo.head() };
      const repoBranch = `${binding.repo}:${binding.branch}`;
      const verifyGap = `${repoBranch} · Missing completed verification for the configured environment and stages; run forge verify --task ${id} --repo ${binding.repo}`;
      const reviewGap = `${repoBranch} · Independent review evidence required for the nonempty task baseline-to-HEAD diff at the current freeze for ${repoBranch}@${binding.head.slice(0, 8)}`;
      const range = `${repo.base.slice(0, 8)}..${binding.head.slice(0, 8)}`;
      const envelope = {
        task_id: id,
        endpoint: "local",
        ready: false,
        baseline_waivers: [],
        review_waivers: [],
        required_evidence: [],
      };
      function readiness() {
        const result = f.call("ledger", "readiness", id, "--repo", repo.name, "--json");
        expect(result.code, result.out + result.err).toBe(1);
        expect(result.err).toBe("");
        const { verification_hints, ...gate } = JSON.parse(result.out);
        expect(verification_hints).toEqual([expect.objectContaining({ repo: repo.name })]);
        return gate;
      }
      expect(readiness()).toEqual({
        ...envelope,
        freeze_seq: null,
        bindings: [binding],
        missing: [
          `${repoBranch} · A confirmed frozen specification is required for delivery`,
          verifyGap,
          reviewGap,
        ],
      });

      const status = () => f.ledger("status", "--task", id, "--json");
      const old = status();
      for (const [args, diagnostic] of [
        [["ledger", "freeze"], /Usage: forge ledger freeze/],
        [["ledger", "freeze", id, "--unknown"], /unknown option [^\n]*--unknown/i],
      ] as const) {
        const denied = f.call(...args);
        expect(denied.code).toBe(1);
        expect(denied.out).toBe("");
        expect(denied.err).toMatch(diagnostic);
        expect(status()).toEqual(old);
      }
      const frozen = f.ledger(
        "freeze",
        id,
        "--lock-tests=contract.txt",
        "--lock-tests",
        "targeted-pass.test.ts",
      );
      expect(frozen.spec.locked_test_globs).toEqual(["contract.txt", "targeted-pass.test.ts"]);
      expect(Object.keys(frozen.spec.locked_test_files).sort()).toEqual([
        "service/contract.txt",
        "service/targeted-pass.test.ts",
      ]);
      expect(readiness()).toEqual({
        ...envelope,
        freeze_seq: frozen.spec.freeze_seq,
        bindings: [{ ...binding, required_review_roles: ["quality", "comments"] }],
        missing: [
          verifyGap,
          `${reviewGap}. quality has not covered delivery HEAD (${range}). comments has not covered delivery HEAD (${range}) (triggered by "product.txt")`,
        ],
      });
    });
  },
  timeout,
);

test(
  "P01 public contracts and the instance view describe parser input settings",
  () => {
    withLifecycle(bootstrap, (f) => {
      for (const format of [[], ["--json"]]) {
        const contract = (kind: string) => {
          const result = f.call("instance", "contract", kind, ...format);
          expect(result.code, result.err).toBe(0);
          return result.out;
        };
        const verification = contract("verification");
        expect(verification).toContain("repos.<repo>.max_parser_input_mb");
        expect(verification).toMatch(/1 to 64 MiB/);
        expect(verification).toMatch(/1_?048_?576 bytes/);
        expect(verification).toMatch(/max_parser_input_mb[^\n]*global[^\n]*then 4/i);
        const parser = contract("failure_parser");
        expect(parser).toMatch(/max_parser_input_mb[^\n]*repo override[^\n]*global[^\n]*4 MiB by default/i);
        expect(parser).toMatch(/stdout[^\n]*direct fingerprint JSON[^\n]*separate 4 MiB limit/i);
      }

      const path = ".workbench/workbench.yaml";
      const config = parse(f.s.read(path));
      Object.assign(config.extensions.verification, {
        max_parser_input_mb: 8,
        repos: { service: { max_parser_input_mb: 16 } },
      });
      f.s.privateFile(path, stringify(config));
      expect(success(f.call("instance", "list", "--json"))).toContainEqual(
        expect.objectContaining({
          kind: "verification",
          id: "default",
          value: expect.objectContaining({
            max_parser_input_mb: 8,
            repos: { service: expect.objectContaining({ max_parser_input_mb: 16 }) },
          }),
        }),
      );
    });
  },
  timeout,
);

test(
  "P03 decoder and doctor reject invalid parser input settings at each level",
  () => {
    withLifecycle(bootstrap, (f) => {
      const path = ".workbench/workbench.yaml";
      const original = parse(f.s.read(path));
      for (const [repo, field] of [
        [false, "extensions.verification.max_parser_input_mb"],
        [true, "extensions.verification.repos.service.max_parser_input_mb"],
      ] as const) {
        for (const value of [0, -1, 1.25, 65, "8", null, true]) {
          const config = structuredClone(original);
          const setting = { max_parser_input_mb: value };
          Object.assign(config.extensions.verification, repo ? { repos: { service: setting } } : setting);
          f.s.privateFile(path, stringify(config));
          const listing = f.call("instance", "list", "--json");
          refusal(listing, /integer from 1 to 64 MiB/i);
          expect(listing.err).toContain(field);
          const doctor = f.call("doctor", ".", "--json");
          expect(doctor.code, doctor.out + doctor.err).toBe(1);
          const report = JSON.parse(doctor.out);
          expect(report.ok).toBe(false);
          expect(report.issues).toContainEqual(
            expect.objectContaining({
              level: "error",
              message: expect.stringMatching(/integer from 1 to 64 MiB/i),
            }),
          );
          expect(
            report.issues.some(
              ({ message }: { message: string }) =>
                message.includes(field) && /integer from 1 to 64 MiB/i.test(message),
            ),
          ).toBe(true);
        }
      }
      for (const [global, repo] of [
        [1, 64],
        [64, 1],
      ]) {
        const config = structuredClone(original);
        Object.assign(config.extensions.verification, {
          max_parser_input_mb: global,
          repos: { service: { max_parser_input_mb: repo } },
        });
        f.s.privateFile(path, stringify(config));
        const listing = success(f.call("instance", "list", "--json"));
        expect(listing).toContainEqual(
          expect.objectContaining({
            kind: "verification",
            value: expect.objectContaining({
              max_parser_input_mb: global,
              repos: { service: expect.objectContaining({ max_parser_input_mb: repo }) },
            }),
          }),
        );
        expect(success(f.call("doctor", ".", "--json")).ok).toBe(true);
      }
    });
  },
  timeout,
);
