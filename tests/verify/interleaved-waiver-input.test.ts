import { afterAll, beforeAll, expect, test } from "bun:test";
import { statSync } from "node:fs";
import { parse, stringify } from "yaml";
import { releaseCLI } from "../helpers/historical-kit";
import { sandbox } from "../helpers/sandbox";
import { refusal, success, withLifecycle } from "../helpers/lifecycle-fixture";
import { create, fixture, full, listed, timeout } from "../helpers/verification-waiver";

const bundle = sandbox();
let candidate: string;
beforeAll(() => {
  candidate = releaseCLI(bundle);
}, timeout);
afterAll(() => bundle.cleanup());

const limit = 1024 * 1024;
const stderr = "fixture stage failed\n";
const tail = "fixture progress ended\n";

function failingCommand(bytes: number) {
  return [
    "bun",
    "-e",
    `
    import { writeFileSync } from "node:fs";
    const progress = "检查进度\\n";
    const stderr = ${JSON.stringify(stderr)};
    const tail = ${JSON.stringify(tail)};
    const available = ${bytes} - Buffer.byteLength(stderr) - Buffer.byteLength(tail);
    const repetitions = Math.floor((available - 1) / Buffer.byteLength(progress));
    writeFileSync(1, progress.repeat(repetitions) + "x".repeat(available - repetitions * Buffer.byteLength(progress)));
    // Let the supervisor read the unfinished stdout line before stderr arrives.
    await Bun.sleep(100);
    writeFileSync(2, stderr);
    await Bun.sleep(100);
    writeFileSync(1, tail);
    process.exit(19);
  `,
  ];
}

for (const extra of [0, 1]) {
  test(
    `waiver create without a parser handles an interleaved failed log of 1 MiB plus ${extra} bytes`,
    () =>
      withLifecycle(candidate, (f) => {
        fixture(f).configure({ command: failingCommand(limit + extra) });
        const path = ".workbench/workbench.yaml";
        const config = parse(f.s.read(path));
        config.extensions.verification.max_parser_input_mb = 1;
        f.s.privateFile(path, stringify(config));
        const task = f.open(f.initRepo("service"), "interleaved-waiver-input", "push");

        const stage = full(task);
        expect(stage.termination).toBe("");
        expect(stage.output_excerpt).toContain(stderr.trim());
        expect(statSync(stage.log_path).size).toBe(limit + extra);
        expect(stage.output_boundary).toBeUndefined();
        expect(stage.failure_fingerprint).toBeUndefined();
        const createdEvents = () =>
          task.events().filter((event) => event.event_type === "BASELINE_WAIVER_CREATED");

        if (extra === 0) {
          const created = success(create(f, task));
          expect(created).toMatchObject({ waiver_id: expect.stringMatching(/^bw-/), status: "PENDING" });
          expect(listed(f, task)).toEqual([expect.objectContaining({ waiver_id: created.waiver_id })]);
          expect(createdEvents()).toHaveLength(1);
        } else {
          refusal(create(f, task), /official failed verification log.*max_parser_input_mb/i);
          expect(listed(f, task)).toEqual([]);
          expect(createdEvents()).toEqual([]);
        }
      }),
    timeout,
  );
}
