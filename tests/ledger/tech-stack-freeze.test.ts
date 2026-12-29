import { confirmFixtureSpec } from "../helpers/spec-confirmation";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { parse, stringify } from "yaml";
import { appendEventInTx, withImmediateTx } from "../../src/ledger/base/transactions";
import type { EventRecord, TaskSpecState } from "../../src/ledger/base/types";
import { releaseCLI } from "../helpers/historical-kit";
import { sandbox } from "../helpers/sandbox";

const release = sandbox();
const timeout = 60_000;
const assumptions = "\n\n## Assumptions & Missing Inputs\n- NONE\n";
const configPath = ".workbench/workbench.yaml";
const lockPath = "contract.txt";
const lockContent = "Observable fixture contract\n";
const summary = "Operator agreed to the documented alternative.";
const date = { id: "dates", when: "Selecting a date", prefer: "Shared date picker" };
const tags = { id: "tags", when: "Selecting multiple tags", prefer: "Shared tag selector" };
const search = { id: "search", when: "Searching records", prefer: "Shared search control" };
const tooltip = { id: "tooltip", when: "Providing hints", prefer: "Shared tooltip" };
let candidate: string;

beforeAll(() => {
  candidate = releaseCLI(release);
}, timeout);

afterAll(() => {
  release.cleanup();
  expect(existsSync(release.root)).toBe(false);
});

function digest(contents: string) {
  return createHash("sha256").update(contents).digest("hex");
}

function section(lines: string, heading = "Tech Stack Check") {
  return `## ${heading}\n\n${lines}\n`;
}

type SpecMode = "full" | "targeted";
type CommandResult = ReturnType<ReturnType<typeof sandbox>["run"]>;
type StackCheck = {
  repo: string;
  id: string;
  status: "USE" | "N/A" | "DEVIATE";
  reason: string;
  decision_seq: number | null;
};

function diagnostic(result: CommandResult) {
  return result.err + result.out;
}

function requireSuccess<T>(result: CommandResult): T {
  expect(result.code, diagnostic(result)).toBe(0);
  return JSON.parse(result.out) as T;
}

function stackChecks(event: EventRecord, expected: StackCheck[]) {
  const checks = JSON.parse(event.payload_json).tech_stack_checks as StackCheck[];
  expect(Array.isArray(checks)).toBe(true);
  expect(checks).toHaveLength(expected.length);
  expect(checks).toEqual(expect.arrayContaining(expected));
}

function withInstance(run: (fixture: ReturnType<typeof createFixture>) => void) {
  const s = sandbox();
  try {
    run(createFixture(s));
  } finally {
    s.cleanup();
    expect(existsSync(s.root)).toBe(false);
  }
}

function createFixture(s: ReturnType<typeof sandbox>) {
  s.ok([candidate, "init", s.work]);
  s.env.FORGE_SESSION_ID = "fixture-session";
  const config = parse(s.read(configPath));
  const repos = ["web", "library", "docs"];
  const revisions = new Map<string, string>();
  for (const name of repos) {
    const dir = join(s.work, name);
    mkdirSync(dir);
    s.git(dir, "init", "-b", "main");
    s.git(dir, "config", "user.name", "Fixture");
    s.git(dir, "config", "user.email", "fixture@example.invalid");
    s.privateFile(`${name}/${lockPath}`, lockContent);
    s.git(dir, "add", "--", lockPath);
    s.git(dir, "commit", "-m", "Initial contract");
    revisions.set(name, s.git(dir, "rev-parse", "HEAD").trim());
  }

  function configure(rules?: Record<string, unknown>, engineering?: unknown) {
    s.privateFile(
      configPath,
      stringify({
        ...config,
        repos,
        ...(rules && {
          extensions: { tech_stack: { repos: rules }, ...(engineering === undefined ? {} : { engineering }) },
        }),
      }),
    );
  }
  configure();
  const call = (...args: string[]) => s.run([s.forge, ...args]);
  const ledger = (...args: string[]) => call("ledger", ...args);
  function open(id: string, mode: SpecMode = "full", repo = "web") {
    function repoOptions(name: string) {
      s.git(join(s.work, name), "branch", id);
      return ["--repo", name, "--branch", id, "--head", revisions.get(name)!];
    }
    requireSuccess(
      ledger("open", "--id", id, "--title", id, "--depth", mode, "--endpoint", "local", ...repoOptions(repo)),
    );
    const specDir = `.workbench/specs/${id}`;
    const write = (file: string, contents: string) =>
      s.privateFile(
        `${specDir}/${file}`,
        contents + (file === "ssot.md" || file === "scope.md" ? assumptions : ""),
      );
    const document = mode === "full" ? "tech-spec.md" : "scope.md";
    const body = "# Scope\n\nKeep the existing public contract.\n";
    if (mode === "full") {
      write("ssot.md", "# Requirements\n\nPreserve the public contract.\n");
      confirmFixtureSpec(s.work, id, s.env.FORGE_SESSION_ID);
      write("test-spec.md", "# Tests\n\nVerify the public contract.\n");
    }
    const spec = (extra = "") => write(document, body + (extra ? `\n${extra}` : ""));
    const read = () => s.read(`${specDir}/${document}`);
    spec();
    const status = () =>
      requireSuccess<{ spec: TaskSpecState; events: EventRecord[] }>(
        ledger("status", "--task", id, "--json"),
      );
    const frozenEvents = () => status().events.filter((event) => event.event_type === "SPEC_FROZEN");
    const decide = (key: string, text = summary, ...flags: string[]) =>
      ledger("decide", id, "--key", key, "--summary", text, ...flags);

    function reject(...patterns: (RegExp | string)[]) {
      const before = status();
      const originalText = read();
      const result = ledger("freeze", id);
      const output = diagnostic(result);
      expect(result.code, output).not.toBe(0);
      for (const pattern of patterns) {
        if (typeof pattern === "string") expect(output).toContain(pattern);
        else expect(output).toMatch(pattern);
      }
      const after = status();
      expect(after.events).toEqual(before.events);
      expect(after.spec.freeze_seq).toBe(before.spec.freeze_seq);
      expect(after.spec.hashes).toEqual(before.spec.hashes);
      expect(read()).toBe(originalText);
      return output;
    }

    function freeze(...flags: string[]) {
      const history = frozenEvents();
      const result = requireSuccess<{ spec: TaskSpecState; event: EventRecord }>(
        ledger("freeze", id, ...flags),
      );
      expect(result.event.event_type).toBe("SPEC_FROZEN");
      expect(frozenEvents()).toEqual([...history, result.event]);
      expect(status().spec).toMatchObject({ state: "FROZEN", freeze_seq: result.event.seq });
      return result;
    }

    return {
      id,
      write,
      spec,
      document,
      status,
      frozenEvents,
      decide,
      reject,
      freeze,
      read,
      attach: (other: string) => requireSuccess(ledger("attach", id, ...repoOptions(other))),
      amend: () =>
        requireSuccess(
          ledger("amend", id, "--scope", "tech_spec", "--reason", "Revisit the component choice"),
        ),
    };
  }
  return { s, configure, open, call };
}

type FixtureTask = ReturnType<ReturnType<typeof createFixture>["open"]>;

function missingRule(task: FixtureTask, ...rules: (typeof date)[]) {
  const evidence = rules.flatMap(({ id, when, prefer }) => [`web/${id}`, when, prefer]);
  task.reject(/Tech Stack Check|技术选型核对/i, ...evidence);
}

test(
  "F1 legacy freezes and test locks ignore unavailable rules outside the task attachments",
  () => {
    withInstance(({ s, configure, open, call }) => {
      const full = open("legacy-full");
      const light = open("legacy-light", "targeted");
      const attached = open("configured-attachment", "full", "docs");
      attached.attach("web");
      const external = ".workbench/conventions/library-stack.yaml";
      const externalPath = s.privateFile(external, stringify([date]));
      configure({ library: { file: external } });
      expect(requireSuccess<{ ok: boolean }>(call("doctor", ".", "--json")).ok).toBe(true);
      unlinkSync(externalPath);

      for (const [task, key] of [
        [full, "tech_spec"],
        [light, "scope"],
      ] as const) {
        const { event, spec } = task.freeze("--lock-tests", lockPath);
        expect(spec.files).toHaveProperty(key, `.workbench/specs/${task.id}/${task.document}`);
        expect(spec.hashes).toHaveProperty(key, digest(task.read()));
        expect(spec.locked_test_globs).toEqual([lockPath]);
        expect(spec.locked_test_files).toEqual({ [`web/${lockPath}`]: digest(lockContent) });
        expect(JSON.parse(event.payload_json).hashes).toEqual(spec.hashes);
      }
      const doctor = call("doctor", ".", "--json");
      expect(doctor.code, diagnostic(doctor)).not.toBe(0);
      expect(JSON.parse(doctor.out).ok).toBe(false);
      expect(diagnostic(doctor)).toContain(external);

      configure({ web: [date] });
      missingRule(attached, date);
      attached.spec(section("- web/dates: USE — The shared component supplies the interaction."));
      attached.freeze();
    });
  },
  timeout,
);

test(
  "F2 freezes only declarations in the chosen document and its stack check section",
  () => {
    withInstance(({ s, configure, open }) => {
      configure({ web: [date, tags, search, tooltip] });
      const full = open("full-grammar");
      const light = open("light-grammar", "targeted");
      const list = [
        "- web/dates: uSe — The date picker supplies the interaction.",
        "- web/tags：n/a - No tag selection is planned.",
        "- web/search - UsE — The existing search control is suitable.",
      ];
      const rows = [...list, "- web/tooltip — N/A: No hint is added."].join("\n");
      full.write("ssot.md", `# Requirements\n\n${section(rows)}`);
      confirmFixtureSpec(s.work, full.id, s.env.FORGE_SESSION_ID);
      missingRule(full, date, tags, search, tooltip);
      full.spec(`${section("Use the project rules below.")}\n## Other considerations\n\n${rows}`);
      missingRule(full, date, tags, search, tooltip);
      missingRule(light, date, tags, search, tooltip);

      const mixed = [
        ...list,
        "",
        "| Rule | State | Reason |",
        "| --- | --- | --- |",
        "| web/tooltip | N/a | No hint is added. |",
      ].join("\n");
      full.spec(section(mixed, "tEcH sTaCk cHeCk"));
      full.freeze();
      light.spec(section(rows, "技术选型核对"));
      light.freeze();
    });
  },
  timeout,
);

test(
  "F3 resolves namespaced and unambiguous rule IDs and rejects invalid declarations",
  () => {
    withInstance(({ configure, open }) => {
      configure({ web: [date, tags], library: [date] });
      const task = open("rule-identities");
      task.attach("library");
      const web = "- web/dates: USE — The web project selects dates.";
      const library = "- library/dates: N/A — The library has no interaction.";
      const unique = "- tags: N/A — No tag selector is planned.";
      const cases = [
        { rows: ["- dates: USE — Ambiguous date rule.", library, unique], clues: ["dates", "<repo>/<id>"] },
        {
          rows: [web, library, unique, "- web/tags: USE — Conflicting tag rule."],
          clues: ["web/tags", /duplicate|重复/i],
        },
        { rows: [web, library, "- tags: LATER — Unsupported state."], clues: ["tags", "LATER"] },
        { rows: [web, library, "- tags: N/A —   "], clues: ["tags", /reason|理由|说明/i] },
      ];
      for (const { rows, clues } of cases) {
        task.spec(section(rows.join("\n")));
        task.reject(...clues);
      }
      task.spec(section([web, library, unique].join("\n")));
      task.freeze();
    });
  },
  timeout,
);

function recorded(result: CommandResult, key: string) {
  const event = requireSuccess<EventRecord>(result);
  expect(event.event_type).toBe("DECISION_RECORDED");
  expect(JSON.parse(event.payload_json)).toMatchObject({ key, summary });
  return event;
}

function unapproved(task: FixtureTask, key: string) {
  const output = task.reject(key, /forge ledger decide/, /(?:同意|批准|agree|approv|consent)/i);
  expect(output).toMatch(/prefer|Shared date picker/i);
  expect(output).toMatch(/无法|不能|cannot|can't|does not|why/i);
}

test(
  "F4 requires an effective nonblank decision from the same task and preserves its sequence",
  () => {
    withInstance(({ s, configure, open }) => {
      configure({ web: [date, tags, search] });
      const task = open("needs-decision");
      const otherTask = open("other-decision", "full", "library");
      const key = "stack:web:dates";
      task.spec(
        section(
          [
            "- web/dates: DEVIATE — A documented alternative provides the extra capability.",
            "- tags: USE — Use the shared tag control.",
            "- search: N/A — Search is outside this change.",
          ].join("\n"),
        ),
      );
      unapproved(task, key);
      const ordinary = requireSuccess<EventRecord>(task.decide("delivery:mode"));
      expect(ordinary.event_type).toBe("DECISION_LOCKED");
      expect(JSON.parse(ordinary.payload_json)).toEqual({
        key: "delivery:mode",
        summary,
        supersedes_seq: null,
      });
      unapproved(task, key);
      recorded(otherTask.decide(key), key);
      unapproved(task, key);

      const blank = task.decide(key, "   ");
      if (blank.code !== 0) {
        expect(diagnostic(blank)).toMatch(/summary|摘要/i);
        // A prior writer could have persisted an empty summary before CLI validation.
        using database = new Database(join(s.work, ".workbench/ledger/ledger.sqlite"));
        withImmediateTx(database, () =>
          appendEventInTx(database, {
            task_id: task.id,
            event_type: "DECISION_RECORDED",
            actor: "fixture",
            payload: { key, summary: "   ", supersedes_seq: null },
          }),
        );
      }
      unapproved(task, key);

      const first = recorded(task.decide(key), key);
      const expectedChecks = (sequence: number): StackCheck[] => [
        {
          repo: "web",
          id: "dates",
          status: "DEVIATE",
          reason: "A documented alternative provides the extra capability.",
          decision_seq: sequence,
        },
        { repo: "web", id: "tags", status: "USE", reason: "Use the shared tag control.", decision_seq: null },
        {
          repo: "web",
          id: "search",
          status: "N/A",
          reason: "Search is outside this change.",
          decision_seq: null,
        },
      ];
      stackChecks(task.freeze().event, expectedChecks(first.seq));
      const replacement = requireSuccess<EventRecord>(
        task.decide(key, "Operator confirmed the revised alternative.", "--supersedes", String(first.seq)),
      );
      expect(task.status().events).toContainEqual(replacement);
      expect(JSON.parse(replacement.payload_json)).toMatchObject({ key, supersedes_seq: first.seq });
      stackChecks(task.freeze().event, expectedChecks(replacement.seq));
    });
  },
  timeout,
);

for (const mode of ["full", "targeted"] as const) {
  test(
    `F5 ${mode} tech spec amendment rechecks decisions and preserves the first freeze`,
    () => {
      withInstance(({ configure, open }) => {
        configure({ web: [date] });
        const task = open("change-stack-choice", mode);
        const key = "stack:web:dates";
        const useReason = "The shared date component meets the initial requirements.";
        const deviationReason = "The revised solution needs a documented alternative.";
        task.spec(section(`- web/dates: USE — ${useReason}`));
        const original = task.freeze().event;
        stackChecks(original, [
          { repo: "web", id: "dates", status: "USE", reason: useReason, decision_seq: null },
        ]);
        task.amend();
        const check = section(`- web/dates: DEVIATE — ${deviationReason}`);
        task.spec(check);
        unapproved(task, key);
        const approval = recorded(task.decide(key), key);
        if (mode === "targeted") {
          task.write(task.document, `# Scope\n\nReplace the original public contract.\n\n${check}`);
          task.reject(/scope\.md|scope|范围/i, /amend|修订/i);
          task.spec(check);
        }
        const latest = task.freeze().event;
        expect(task.frozenEvents()).toEqual([original, latest]);
        stackChecks(latest, [
          {
            repo: "web",
            id: "dates",
            status: "DEVIATE",
            reason: deviationReason,
            decision_seq: approval.seq,
          },
        ]);
      });
    },
    timeout,
  );
}

test(
  "C13 configured engineering does not introduce freeze gates or remove stack approvals",
  () => {
    withInstance(({ configure, open }) => {
      configure(
        { web: [date] },
        {
          invariants: [{ id: "Fixture-invariant", rule: "Preserve local records." }],
          preferences: [{ id: "IP-05", disabled: true }],
        },
      );
      const complete = open("engineering-complete");
      const incomplete = open("engineering-missing-stack");
      const row = "- web/dates: USE — Use the shared fixture component.";
      complete.spec(section(row));
      const frozen = complete.freeze();
      stackChecks(frozen.event, [
        {
          repo: "web",
          id: "dates",
          status: "USE",
          reason: "Use the shared fixture component.",
          decision_seq: null,
        },
      ]);
      expect(complete.status().events.filter((event) => /DECISION|AMEND/.test(event.event_type))).toEqual([]);
      missingRule(incomplete, date);
      incomplete.spec(section(row));
      incomplete.freeze();
    });
  },
  timeout,
);
