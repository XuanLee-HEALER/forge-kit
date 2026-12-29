import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { parse, stringify } from "yaml";
import { releaseCLI } from "../helpers/historical-kit";
import { sandbox } from "../helpers/sandbox";
import { refusal, withLifecycle } from "../helpers/lifecycle-fixture";

const release = sandbox();
let candidate: string;

beforeAll(() => {
  candidate = releaseCLI(release);
}, 60_000);

afterAll(() => {
  release.cleanup();
  expect(existsSync(release.root)).toBe(false);
});

for (const indent of [4, 5]) {
  test(`freeze ignores declarations in a fenced list example indented ${indent} spaces`, () => {
    withLifecycle(candidate, (f) => {
      const repo = f.initRepo("sibling");
      const configPath = ".workbench/workbench.yaml";
      const config = parse(f.s.read(configPath));
      const rule = { id: "dates", when: "Selecting dates", prefer: "Shared date picker" };
      config.extensions.tech_stack = { repos: { [repo.name]: [rule] } };
      f.s.privateFile(configPath, stringify(config));
      const task = "fenced-example";
      f.ledger(
        "open",
        "--id",
        task,
        "--title",
        "Check fenced examples",
        "--repo",
        repo.name,
        "--branch",
        repo.branch,
        "--head",
        repo.head(),
        "--depth",
        "targeted",
        "--endpoint",
        "local",
      );
      const specPath = `.workbench/specs/${task}/scope.md`;
      const padding = " ".repeat(indent);
      const contentPadding = indent === 5 ? "   " : padding;
      const identity = `${repo.name}/${rule.id}`;
      const example = [
        "## Assumptions & Missing Inputs",
        "- NONE",
        "",
        "## Tech Stack Check",
        "",
        "1. Example declaration",
        "",
        `${padding}\`\`\`md`,
        `${contentPadding}- ${identity}: USE — Example only.`,
        `${padding}\`\`\``,
        "",
      ].join("\n");
      f.s.privateFile(specPath, example);
      const status = () => f.ledger("status", "--task", task, "--json");
      const before = status();
      const result = f.call("ledger", "freeze", task);
      refusal(result, /missing|缺少|缺失/i);
      const diagnostic = result.out + result.err;
      expect(diagnostic).toContain(identity);
      expect(diagnostic).toContain(rule.when);
      expect(diagnostic).toContain(rule.prefer);
      expect(status()).toEqual(before);
      expect(f.s.read(specPath)).toBe(example);

      const reason = "The shared date picker meets this task's needs.";
      f.s.privateFile(specPath, `${example}\n- ${identity}: USE — ${reason}\n`);
      const { event } = f.ledger("freeze", task);
      expect(event.event_type).toBe("SPEC_FROZEN");
      expect(JSON.parse(event.payload_json).tech_stack_checks).toEqual([
        { repo: repo.name, id: rule.id, status: "USE", reason, decision_seq: null },
      ]);
      expect(status().events).toEqual([...before.events, event]);
    });
  }, 60_000);
}
