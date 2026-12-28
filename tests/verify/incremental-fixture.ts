import { expect } from "bun:test";
import { parse, stringify } from "yaml";
import { changeSelectionFixture, selectionTask, type SelectionReceipt } from "./change-selection-fixture";

export type IncrementalStage = {
  id: string;
  globs?: string[];
  dependsOn?: string[];
  always?: boolean;
  options?: string[];
  inputs?: string[];
  required_fixture_env?: string[];
  argvExtra?: string;
};

export type StageEvidence = SelectionReceipt["meta"]["stages"][number] & {
  reused?: boolean;
  reused_from_sha?: string;
  reused_from_seq?: number;
};
export type IncrementalReceipt = Omit<SelectionReceipt, "meta"> & {
  sha: string;
  branch: string;
  meta: Pick<
    SelectionReceipt["meta"],
    "mode" | "policy_sha256" | "reuse_key" | "selected_stages" | "skipped_stages"
  > & { stages: StageEvidence[]; [key: string]: unknown };
};

export const incrementalStages: IncrementalStage[] = [
  { id: "stageA", globs: ["a/**"] },
  { id: "stageB", globs: ["b/**"], dependsOn: ["stageA"] },
  { id: "smoke", globs: ["smoke/**"], always: true },
  { id: "skip", globs: ["skip/**"] },
];

type Binding = ReturnType<ReturnType<typeof changeSelectionFixture>["repo"]>;

/** Public-CLI fixture with per-stage execution probes and individually configurable inputs. */
export function incrementalFixture(repos = ["app"]) {
  const f = changeSelectionFixture(repos);
  const path = ".workbench/workbench.yaml";
  const edit = (
    update: (config: {
      extensions: {
        stages: Record<string, Record<string, unknown>>;
        actions: Record<string, { argv: string[]; inputs?: string[]; required_fixture_env?: string[] }>;
        verification: Record<string, unknown>;
      };
    }) => void,
  ) => {
    const config = parse(f.s.read(path));
    update(config);
    f.s.privateFile(path, stringify(config));
  };
  const configure = (stages: IncrementalStage[], verification = {}, prepareInputs?: string[]) => {
    f.configure(stages, verification);
    edit(({ extensions }) => {
      for (const stage of stages) {
        const { id, always, options, inputs, required_fixture_env, argvExtra } = stage;
        if (always !== undefined) extensions.stages[id].always = always;
        if (options) extensions.stages[id].options = options;
        if (inputs) extensions.actions[id].inputs = inputs;
        if (required_fixture_env) extensions.stages[id].required_fixture_env = required_fixture_env;
        extensions.actions[id].argv[2] = extensions.actions[id].argv[2].replace(
          "const id = process.argv.at(-1);",
          "const id = " + JSON.stringify(id) + ";",
        );
        if (argvExtra) extensions.actions[id].argv[2] += "\n" + argvExtra;
      }
      if (prepareInputs) extensions.actions.prepare.inputs = prepareInputs;
    });
  };
  const makeCandidate = (r: Binding, name: string, content: string) => {
    f.write(r.dir, name, content);
    r.head = f.commit(r.dir, "change " + name, [name]);
    return r.head;
  };
  const evidence = (task = selectionTask): IncrementalReceipt[] =>
    f
      .ledger("status", "--task", task, "--json")
      .events.flatMap(
        (event: {
          event_type: string;
          payload_json: string;
          repo: string;
          seq: number;
          sha: string;
          branch: string;
        }) => {
          if (event.event_type !== "EVIDENCE_CAPTURED") return [];
          const payload = JSON.parse(event.payload_json);
          return payload.kind === "verify"
            ? [{ ...payload, seq: event.seq, sha: event.sha, repo: event.repo, branch: event.branch }]
            : [];
        },
      );
  const run = (r: Binding, expectedProbeIds: string[], ...args: string[]) => {
    const offset = f.events().length;
    const output = f.checkPass(f.verify(r, "--mode", "all", ...args));
    const actual = f.events().slice(offset);
    expect(actual.map(({ id }) => id)).toEqual(expectedProbeIds);
    for (const event of actual) expect(event.head).toBe(r.head);
    const receipt = evidence().at(-1)!;
    expect(receipt.sha).toBe(r.head);
    expect(receipt.status).toBe("pass");
    const reusedCount = output.reused ? 0 : receipt.meta.stages.filter(({ reused }) => reused).length;
    expect(output).toMatchObject({
      executed_count: expectedProbeIds.filter((id) => id !== "prepare").length,
      reused_count: reusedCount,
      skipped_count: receipt.meta.skipped_stages.length,
    });
    return { receipt, output };
  };
  const initial = (stages = incrementalStages, verification = {}, prepareInputs?: string[]) => {
    configure(stages, verification, prepareInputs);
    const r = f.repo("app", {
      "a/one.txt": "base a",
      "b/one.txt": "base b",
      "input.txt": "base input",
      "upstream.txt": "base upstream",
      "prepare.txt": "base prepare",
      "outside.txt": "base outside",
    });
    f.write(r.dir, "a/one.txt", "candidate a");
    f.write(r.dir, "b/one.txt", "candidate b");
    r.head = f.commit(r.dir, "initial candidate", ["a", "b"]);
    f.open([r]);
    return r;
  };
  return { ...f, edit, configure, makeCandidate, evidence, run, initial };
}

export function inherited(receipt: IncrementalReceipt, stage: string, source: IncrementalReceipt) {
  expect(receipt.meta.stages.find((row) => row.stage === stage)).toMatchObject({
    reused: true,
    reused_from_sha: source.sha,
    reused_from_seq: source.seq,
    exit_code: 0,
  });
}
