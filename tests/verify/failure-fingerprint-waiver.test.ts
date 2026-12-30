import { afterAll, beforeAll, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { parse, stringify } from "yaml";
import { bindFailureParser } from "../../src/verification-runtime/failure-parser/failure-parser-execution";
import { fingerprintVerificationFailure } from "../../src/verification-runtime/failure-parser/failure-parser";
import { releaseCLI } from "../helpers/historical-kit";
import {
  approveWaiver,
  configure as requireEvidence,
  gaps,
  readiness,
  ready,
  showsWaiver,
  type Fixture,
  type Repo,
} from "../helpers/evidence-fixture";
import { refusal, success, withLifecycle } from "../helpers/lifecycle-fixture";
import { bootstrap, sandbox } from "../helpers/sandbox";
import { verificationEntry, verificationModes, type VerificationMode } from "../helpers/verification-cli";
import {
  fixture,
  create,
  listed,
  approve,
  targeted,
  full,
  blocked,
  protocol,
  timeout,
} from "../helpers/verification-waiver";

const bundle = sandbox();
let candidate: string;
beforeAll(() => {
  candidate = releaseCLI(bundle);
}, 60_000);
afterAll(() => bundle.cleanup());
const entry = verificationEntry(() => candidate);

function withParserCli(mode: VerificationMode, run: (f: Fixture) => void) {
  let cli: ReturnType<typeof entry>;
  withLifecycle(
    mode === "source" ? bootstrap : candidate,
    (f) => {
      try {
        run(f);
      } finally {
        cli.check();
      }
    },
    (root) => {
      cli = entry(mode, root);
      return cli.argv;
    },
  );
}

const hash = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
const expectedFingerprint = (...identifiers: string[]) => ({
  version: 1 as const,
  features: [...new Set(identifiers)].map(hash).sort(),
});
const parserProgram = `
  import { readFileSync, writeFileSync } from "node:fs";
  const text = readFileSync(0, "utf8");
  writeFileSync(1, JSON.stringify({version: 1, failures: text.trimEnd().split("\\n")}));
`;
const parserError = /failure_parser|fingerprint|指纹/i;

function instanceParser(f: Fixture, program: string, inputs?: string[]) {
  f.s.privateFile("parser-fixture/parser.ts", program);
  return { argv: ["bun", "./parser.ts"], cwd: "parser-fixture", inputs };
}

function trackedParser(repo: Repo, program: string) {
  writeFileSync(join(repo.dir, "parser.ts"), program);
  repo.git("add", "--", "parser.ts");
  repo.git("commit", "-m", "Add fixture parser");
  return { argv: ["bun", "./parser.ts"], cwd: repo.name };
}

test(
  "F01 direct protocol hashes trimmed UTF-8 identifiers deterministically",
  () =>
    withLifecycle(candidate, (f) => {
      const control = fixture(f);
      const task = f.open(f.initRepo("service"), "direct-protocol", "push");
      const expected = expectedFingerprint("alpha", "检查", "beta");
      for (const names of [
        ["检查", "alpha", "beta", " alpha "],
        [" beta ", "检查", "检查", "alpha", "beta"],
      ]) {
        const bytes = protocol(names);
        control.output(bytes);
        const stage = full(task);
        expect(readFileSync(stage.log_path, "utf8")).toBe(bytes);
        expect(stage.failure_fingerprint).toEqual(expected);
      }
    }),
  timeout,
);

const invalidUtf8 = Buffer.concat([
  Buffer.from('{"version":1,"failures":["alpha","'),
  Buffer.from([0xc3, 0x28]),
  Buffer.from('"]}'),
]);
const badProtocols = {
  "invalid UTF-8": invalidUtf8,
  "invalid JSON": '{"version":1,"failures":["alpha"]',
  "non-object": '["alpha"]',
  "wrong version": '{"version":2,"failures":["alpha"]}',
  "missing version": '{"failures":["alpha"]}',
  "missing failures": '{"version":1}',
  "non-array": '{"version":1,"failures":"alpha"}',
  "empty failures": protocol([]),
  "non-string": protocol(["alpha", 7]),
  "blank identifier": protocol(["alpha", " \t"]),
  "redacted identifier": '{"version":1,"failures":["alpha","key:\\u002a**"]}',
  "redacted PEM": protocol(["alpha", "key:[redacted PEM]"]),
  "truncated identifier": protocol(["alpha", "[output truncated]"]),
  "ordinary diagnostics": "ERROR: Invalid fixture contract\n",
};

test(
  "F02 malformed and ordinary diagnostics cannot create a precise fingerprint",
  () =>
    withLifecycle(candidate, (f) => {
      const control = fixture(f);
      const task = f.open(f.initRepo("service"), "invalid-direct-protocol", "push");
      for (const [label, bytes] of Object.entries(badProtocols)) {
        control.output(bytes);
        const stage = full(task);
        expect(stage.failure_fingerprint, label).toBeUndefined();
        if (label === "invalid UTF-8") expect(readFileSync(stage.log_path)).toEqual(invalidUtf8);
        const legacy = success(create(f, task));
        expect(legacy.status, label).toBe("PENDING");
        expect(legacy.failure_fingerprint, label).toBeUndefined();
      }
      expect(listed(f, task)).toHaveLength(Object.keys(badProtocols).length);
      expect(
        listed(f, task).every((row) => row.status === "PENDING" && row.failure_fingerprint === undefined),
      ).toBe(true);
      blocked(f, task);
    }),
  timeout,
);

const miB = 1_048_576;
const byteLimit = 4 * miB;

function parserInputConfig(f: Fixture, global?: number, repos?: Record<string, number>) {
  const path = ".workbench/workbench.yaml";
  const document = parse(f.s.read(path));
  const verification = document.extensions.verification;
  if (global !== undefined) verification.max_parser_input_mb = global;
  for (const [repo, limit] of Object.entries(repos ?? {})) {
    verification.repos ??= {};
    verification.repos[repo] = { ...verification.repos[repo], max_parser_input_mb: limit };
  }
  f.s.privateFile(path, stringify(document));
}

function paddedProtocol() {
  const payload = protocol(["检查"]);
  return payload + " ".repeat(byteLimit - Buffer.byteLength(payload));
}

test(
  "F03 direct protocol applies inclusive byte and unique-feature limits",
  () =>
    withLifecycle(candidate, (f) => {
      const control = fixture(f);
      parserInputConfig(f, 8);
      const task = f.open(f.initRepo("service"), "protocol-limits", "push");
      const names = Array.from({ length: 4096 }, (_, index) => "failure-" + index);
      control.output(protocol([...names, names[0], names[0], names[100]]));
      expect(full(task).failure_fingerprint).toEqual(expectedFingerprint(...names));

      control.output(protocol([...names, "one-more"]));
      expect(full(task).failure_fingerprint).toBeUndefined();

      const atLimit = paddedProtocol();
      expect(Buffer.byteLength(atLimit)).toBe(byteLimit);
      control.output(atLimit);
      expect(full(task).failure_fingerprint).toEqual(expectedFingerprint("检查"));

      const aboveLimit = atLimit + " ";
      expect(Buffer.byteLength(aboveLimit)).toBe(byteLimit + 1);
      control.output(aboveLimit);
      expect(full(task).failure_fingerprint).toBeUndefined();
      expect(listed(f, task)).toEqual([]);
    }),
  timeout,
);

const largeDiagnosticTail = "verified 尾部 feature";
const largeLogParser = `
  import { readFileSync, writeFileSync } from "node:fs";
  const text = readFileSync(0, "utf8").trimEnd();
  const tail = text.slice(text.lastIndexOf("\\n") + 1);
  if (tail !== ${JSON.stringify(largeDiagnosticTail)}) process.exit(5);
  writeFileSync(1, JSON.stringify({version: 1, failures: [tail]}));
`;

/** Fill with UTF-8 diagnostics while keeping the parsed sentinel at the final byte boundary. */
function largeDiagnostic(bytes: number) {
  const line = "检查 fixture output " + "x".repeat(256) + "\n";
  const tail = "\n" + largeDiagnosticTail + "\n";
  const remaining = bytes - Buffer.byteLength(tail);
  const lines = Math.floor(remaining / Buffer.byteLength(line));
  return line.repeat(lines) + "x".repeat(remaining % Buffer.byteLength(line)) + tail;
}

const inputLimitMessage = /max_parser_input_mb|input limit|matching fingerprint|有效.*指纹/i;

for (const { global, overrides, limit } of [
  { global: undefined, overrides: undefined, limit: 4 },
  { global: 8, overrides: { sibling: 16 }, limit: 8 },
  { global: 8, overrides: { service: 16 }, limit: 16 },
] as const) {
  test(
    `P01 accepts exactly ${limit} MiB of real UTF-8 stage output and rejects one more byte`,
    () =>
      withLifecycle(candidate, (f) => {
        const control = fixture(f);
        control.configure({ parser: instanceParser(f, largeLogParser) });
        parserInputConfig(f, global, overrides);
        const task = f.open(f.initRepo("service"), "parser-input-boundary", "push");
        const atLimit = largeDiagnostic(limit * miB);
        for (const [extra, diagnostic] of [atLimit, atLimit + "\n"].entries()) {
          const bytes = limit * miB + extra;
          expect(Buffer.byteLength(diagnostic)).toBe(bytes);
          expect(diagnostic.length).toBeLessThan(bytes);
          control.output(diagnostic);
          const stage = full(task);
          const log = readFileSync(stage.log_path);
          expect(log.byteLength).toBe(bytes);
          expect(stage.output_boundary.sha256).toBe(hash(log));
          expect(stage.output_sha256).toBe(hash(diagnostic));
          expect(stage.output_excerpt).toContain(largeDiagnosticTail);
          if (extra === 0) {
            expect(stage.failure_fingerprint).toEqual(expectedFingerprint(largeDiagnosticTail));
          } else {
            expect(stage.failure_fingerprint).toBeUndefined();
            refusal(create(f, task), inputLimitMessage);
            expect(listed(f, task)).toEqual([]);
          }
        }
      }),
    timeout,
  );
}

test(
  "P02 reproduces a large official log and binds the separate baseline attachment by digest",
  () =>
    withLifecycle(candidate, (f) => {
      const control = fixture(f);
      control.configure({ parser: instanceParser(f, largeLogParser) });
      parserInputConfig(f, 8);
      const task = f.open(f.initRepo("service"), "large-waiver-log", "push");
      task.review();

      const diagnostic = largeDiagnostic(5 * miB);
      control.output(diagnostic);
      const stage = full(task);
      const reported = task.evidence().at(-1)!;
      expect(stage.output_sha256).toBe(hash(diagnostic));
      expect(stage.failure_fingerprint).toEqual(expectedFingerprint(largeDiagnosticTail));

      const attachment = Buffer.alloc(8 * miB, "a");
      const path = f.s.privateFile("baseline-attachment.log", "");
      const createWithAttachment = () => create(f, task, task.repo, "baseline", ["--baseline-log", path]);
      writeFileSync(path, attachment);
      const first = success(createWithAttachment());
      expect(first.waiver_id).toMatch(/^bw-\d{4}-[0-9a-f]{4}$/);
      expect(first).toMatchObject({
        failure_seq: reported.seq,
        failure_fingerprint: stage.failure_fingerprint,
        baseline_log_sha256: hash(attachment),
      });
      attachment[0] = "b".charCodeAt(0);
      writeFileSync(path, attachment);
      const second = success(createWithAttachment());
      expect(second).toMatchObject({
        failure_seq: reported.seq,
        failure_fingerprint: first.failure_fingerprint,
        baseline_log_sha256: hash(attachment),
      });
      expect(second.baseline_log_sha256).not.toBe(first.baseline_log_sha256);

      const ledgerBefore = listed(f, task);
      expect(ledgerBefore).toContainEqual(expect.objectContaining({ waiver_id: first.waiver_id }));
      expect(ledgerBefore).toContainEqual(expect.objectContaining({ waiver_id: second.waiver_id }));
      writeFileSync(path, Buffer.concat([attachment, Buffer.from("c")]));
      refusal(createWithAttachment(), /baseline log[^\n]*max_parser_input_mb/i);
      expect(listed(f, task)).toEqual(ledgerBefore);

      writeFileSync(path, attachment);
      writeFileSync(stage.log_path, "changed" + diagnostic.slice("changed".length));
      refusal(createWithAttachment(), /fingerprint|identity|身份/i);
      expect(listed(f, task)).toEqual(ledgerBefore);
      writeFileSync(stage.log_path, diagnostic);

      f.approve(first.waiver_id);
      const approval = listed(f, task).find((row) => row.waiver_id === first.waiver_id)!;
      expect(approval?.status).toBe("APPROVED");
      expect(typeof approval.approval_seq).toBe("number");
      const testReceipt = targeted(task);
      expect(full(task, { waiver: first.waiver_id })).toMatchObject({
        failure_fingerprint: first.failure_fingerprint,
        waiver_approval_seq: approval.approval_seq,
        targeted_seq: testReceipt.seq,
      });
      showsWaiver(ready(f, task), first.waiver_id, "baseline");

      const oversized = largeDiagnostic(8 * miB) + "\n";
      control.output(oversized);
      const unmodified = full(task);
      expect(unmodified.failure_fingerprint).toBeUndefined();
      expect(hash(readFileSync(unmodified.log_path))).toBe(unmodified.output_boundary.sha256);
      expect(unmodified.output_sha256).toBe(hash(oversized));
      const approved = listed(f, task);
      refusal(createWithAttachment(), inputLimitMessage);
      expect(listed(f, task)).toEqual(approved);
    }),
  timeout,
);

test.each(verificationModes)(
  "%s: F04 parser receives complete log bytes and the stage checkout without a direct-protocol fallback",
  (mode) =>
    withParserCli(mode, (f) => {
      const control = fixture(f);
      const repo = f.initRepo("service");
      const task = f.open(repo, "parser-input", "push");
      const secret = "SyntheticParserToken4276";
      const diagnostic = Buffer.from("failure=检查\r\n\x1b[31mfixture\x1b[0m API_TOKEN=*** end\n");
      const parser = `
  import { readFileSync, realpathSync, writeFileSync } from "node:fs";
  const bytes = readFileSync(0);
  if (bytes.toString("hex") !== ${JSON.stringify(diagnostic.toString("hex"))}) process.exit(5);
  if (realpathSync(process.env.FORGE_VERIFY_CHECKOUT) !== realpathSync(${JSON.stringify(repo.dir)})) process.exit(6);
  if (process.env.FORGE_SESSION_ID || process.env.PROBE_LOG) process.exit(7);
  writeFileSync(2, "Parser stderr is separate from the official log");
  writeFileSync(1, ${JSON.stringify(protocol(["检查", "alpha", "beta"]))});
`;
      control.configure({ parser: instanceParser(f, parser) });
      control.output(diagnostic.toString().replace("***", secret));
      const observed = full(task);
      expect(readFileSync(observed.log_path)).toEqual(diagnostic);
      expect(observed.output_excerpt).toContain("API_TOKEN=*** end");
      expect(JSON.stringify(task.evidence())).not.toContain(secret);
      expect(observed.failure_fingerprint).toEqual(expectedFingerprint("检查", "alpha", "beta"));

      control.output(protocol(["alpha"]));
      expect(full(task).failure_fingerprint).toBeUndefined();
      refusal(create(f, task), parserError);
      expect(listed(f, task)).toEqual([]);
      blocked(f, task);
    }),
  timeout,
);

test.each(verificationModes)(
  "%s: F05 parser execution and protocol failures cannot create a stage waiver",
  (mode) =>
    withParserCli(mode, (f) => {
      const control = fixture(f);
      const task = f.open(f.initRepo("service"), "parser-fail-closed", "push");
      const names = Array.from({ length: 4096 }, (_, index) => "parser-failure-" + index);
      const outputs = {
        "at limit": paddedProtocol(),
        "features at limit": protocol(names),
        "too many features": protocol([...names, "one-more"]),
        nonzero: protocol(["alpha"]),
        timeout: protocol(["alpha"]),
        oversize: paddedProtocol() + " ",
        empty: badProtocols["empty failures"],
        "invalid JSON": badProtocols["invalid JSON"],
        "invalid UTF-8": invalidUtf8,
        redacted: protocol(["alpha", "***"]),
        "redacted PEM": badProtocols["redacted PEM"],
        truncated: badProtocols["truncated identifier"],
      };
      const responsePath = f.s.privateFile(
        "parser-fixture/parser-responses.json",
        JSON.stringify(
          Object.fromEntries(
            Object.entries(outputs).map(([key, value]) => [key, Buffer.from(value).toString("base64")]),
          ),
        ),
      );
      const parser = `
  import { readFileSync, writeFileSync } from "node:fs";
  const mode = readFileSync(0, "utf8").trim();
  const output = JSON.parse(readFileSync(${JSON.stringify(responsePath)}, "utf8"))[mode];
  writeFileSync(1, Buffer.from(output, "base64"));
  if (mode === "timeout") await Bun.sleep(30000);
  if (mode === "nonzero") process.exit(7);
`;
      control.configure({ parser: instanceParser(f, parser, ["parser-responses.json"]) });
      parserInputConfig(f, 8);
      function denied(label: string) {
        control.output(label + "\n");
        const started = performance.now();
        const stage = full(task);
        expect(stage.failure_fingerprint, label).toBeUndefined();
        expect(readFileSync(stage.log_path, "utf8")).toBe(label + "\n");
        const elapsed = performance.now() - started;
        if (label === "timeout") expect(elapsed).toBeGreaterThanOrEqual(4_500);
        expect(elapsed, label).toBeLessThan(12_000);
        refusal(create(f, task), parserError);
        expect(performance.now() - started, label).toBeLessThan(24_000);
        expect(listed(f, task), label).toEqual([]);
      }
      control.output("at limit\n");
      expect(full(task).failure_fingerprint).toEqual(expectedFingerprint("检查"));
      control.output("features at limit\n");
      expect(full(task).failure_fingerprint).toEqual(expectedFingerprint(...names));
      // Isolate failed captures from the prior valid official failure for the same HEAD.
      task.amend();
      for (const mode of Object.keys(outputs).filter((mode) => !mode.endsWith("at limit"))) denied(mode);

      const launch = f.s.privateFile("parser-fixture/broken-parser", "#!/nonexistent/fixture-interpreter\n");
      chmodSync(launch, 0o755);
      control.configure({ parser: { argv: ["./broken-parser"], cwd: "parser-fixture" } });
      denied("unlaunchable");
      blocked(f, task);

      control.configure({ parser: instanceParser(f, parserProgram) });
      control.output("parser recovered\n");
      expect(full(task).failure_fingerprint).toEqual(expectedFingerprint("parser recovered"));
    }),
  timeout,
);

test(
  "F06 configuration requires a parse action and guards parser side effects",
  () =>
    withLifecycle(candidate, (f) => {
      const control = fixture(f);
      const task = f.open(f.initRepo("service"), "parser-boundaries", "push");
      control.output(protocol(["alpha"]));
      const rejected = [
        { parser: "missing", error: /failure_parser.*registered action.*purpose parse/i },
        {
          parser: { argv: ["bun", "-e", "process.exit(0)"], purpose: "verify" },
          error: /failure_parser.*parse/i,
        },
        { parser: { argv: ["./.workbench/bin/forge", "--help"] }, error: /recursively invokes Forge/i },
        { parser: { argv: ["sh", "./.workbench/bin/forge", "--help"] }, error: /recursively invokes Forge/i },
      ] as const;
      for (const { parser, error } of rejected) {
        control.configure({ parser: parser === "missing" ? parser : { ...parser, argv: [...parser.argv] } });
        refusal(f.call("instance", "list", "--json"), error);
        refusal(task.verify(), error);
        refusal(create(f, task), error);
        expect(task.events().filter((event) => event.event_type === "BASELINE_WAIVER_CREATED")).toEqual([]);
      }

      const server = Bun.listen({
        hostname: "127.0.0.1",
        port: 0,
        socket: {
          open(socket) {
            socket.end();
          },
          data() {},
        },
      });
      try {
        const sentinel = join(task.repo.dir, "parser-side-effect.txt");
        const parser = `
      import { readFileSync, writeFileSync } from "node:fs";
      readFileSync(0);
      try { writeFileSync(${JSON.stringify(sentinel)}, "fixture write"); }
      catch (error) {
        if (!["EACCES", "EPERM", "EROFS"].includes(error.code)) process.exit(8);
      }
      let connected = false;
      try {
        const socket = await Bun.connect({
          hostname: "127.0.0.1", port: ${server.port}, socket: {data() {}},
        });
        socket.end("fixture request");
        connected = true;
      } catch {}
      if (connected) process.exit(9);
      writeFileSync(1, ${JSON.stringify(protocol(["alpha"]))});
    `;
        const probe = Bun.spawnSync([process.execPath, "-e", parser], {
          cwd: f.s.work,
          stdin: Buffer.from("fixture"),
        });
        expect(probe.exitCode, probe.stderr.toString()).toBe(9);
        expect(readFileSync(sentinel, "utf8")).toBe("fixture write");
        rmSync(sentinel);
        control.configure({ parser: instanceParser(f, parser) });
        success(f.call("instance", "list", "--json"));
        expect(full(task).failure_fingerprint).toEqual(expectedFingerprint("alpha"));
        expect(existsSync(sentinel)).toBe(false);
      } finally {
        server.stop(true);
      }
    }),
  timeout,
);

test(
  "F07 parser-based waivers require targeted evidence and an approved subset",
  () =>
    withLifecycle(candidate, (f) => {
      const control = fixture(f);
      control.configure({ parser: instanceParser(f, parserProgram) });
      const task = f.open(f.initRepo("service"), "parser-waiver-lifecycle", "push");
      task.review();
      const diagnose = (...names: string[]) => control.output(names.join("\n") + "\n");
      diagnose("alpha", "beta");
      expect(full(task).failure_fingerprint).toEqual(expectedFingerprint("alpha", "beta"));
      const waiver = approve(f, task);
      const approval = listed(f, task).find((row) => row.waiver_id === waiver)!;
      expect(approval.failure_fingerprint).toEqual(expectedFingerprint("alpha", "beta"));

      diagnose("alpha");
      expect(full(task).failure_fingerprint).toEqual(expectedFingerprint("alpha"));
      blocked(f, task, task.repo, waiver);
      const testReceipt = targeted(task);
      for (const names of [["beta", "alpha", "beta"], ["alpha"]]) {
        diagnose(...names);
        expect(full(task, { waiver })).toMatchObject({
          exit_code: 19,
          waiver_id: waiver,
          waiver_approval_seq: approval.approval_seq,
          targeted_seq: testReceipt.seq,
          failure_fingerprint: expectedFingerprint(...names),
        });
        showsWaiver(ready(f, task), waiver, "baseline");
      }

      diagnose("alpha", "gamma");
      expect(full(task).failure_fingerprint).toEqual(expectedFingerprint("alpha", "gamma"));
      blocked(f, task, task.repo, waiver);
      refusal(task.targeted(task.repo, true), /targeted|fail|exit/i);
      diagnose("alpha");
      expect(full(task).failure_fingerprint).toEqual(expectedFingerprint("alpha"));
      blocked(f, task, task.repo, waiver);

      targeted(task);
      control.output("fixture passed\n", 0);
      expect(full(task, { exit: 0 }).failure_fingerprint).toBeUndefined();
      expect(JSON.stringify(ready(f, task))).not.toContain(waiver);
      expect(control.runs()).toBe(7);
    }),
  timeout,
);

for (const changed of ["executable", "interpreter script", "declared input"] as const) {
  test(
    `F08 instance parser ${changed} content invalidates approvals and official receipts`,
    () =>
      withLifecycle(candidate, (f) => {
        const control = fixture(f);
        const executable = f.s.privateFile(
          "parser-fixture/parser-executable",
          "#!/bin/sh\nIFS= read -r line || exit 2\n[ \"$line\" = alpha ] || exit 3\nprintf '%s' '" +
            protocol(["alpha"]) +
            "'\n",
        );
        chmodSync(executable, 0o755);
        const script = f.s.privateFile(
          "parser-fixture/parser-program.ts",
          parserProgram + '\nreadFileSync("parser-input.txt");\n',
        );
        const input = f.s.privateFile("parser-fixture/parser-input.txt", "fixture\n");
        control.configure({
          parser:
            changed === "executable"
              ? { argv: ["./parser-executable"], cwd: "parser-fixture" }
              : { argv: ["bun", "./parser-program.ts"], cwd: "parser-fixture", inputs: ["parser-input.txt"] },
        });
        const task = f.open(f.initRepo("service"), "parser-policy", "push");
        task.review();
        targeted(task);
        const head = task.repo.head();
        const freeze = task.status().spec.freeze_seq;
        control.output("alpha\n");
        const metadata = () =>
          task
            .evidence()
            .filter((row) => row.receipt.kind === "verify")
            .at(-1)!.receipt.meta;
        expect(full(task).failure_fingerprint).toEqual(expectedFingerprint("alpha"));
        const original = metadata();
        const pending = success(create(f, task));
        const waiver = approve(f, task);
        expect(pending).toMatchObject({ status: "PENDING", policy_sha256: original.policy_sha256 });
        full(task, { waiver });
        expect(metadata().policy_sha256).toBe(original.policy_sha256);
        showsWaiver(ready(f, task), waiver, "baseline");

        const file =
          changed === "executable" ? executable : changed === "interpreter script" ? script : input;
        writeFileSync(
          file,
          changed === "interpreter script"
            ? readFileSync(file, "utf8") + "// Changed bytes\n"
            : readFileSync(file, "utf8") + "# Changed bytes\n",
        );
        const approval = f.approve(pending.waiver_id);
        expect(approval.map((item) => item.text).join("\n")).toMatch(/policy|策略/i);
        expect(listed(f, task)).toContainEqual(
          expect.objectContaining({ waiver_id: pending.waiver_id, status: "PENDING" }),
        );
        const before = listed(f, task);
        refusal(create(f, task), /policy|策略|verification|验证/i);
        expect(listed(f, task)).toEqual(before);

        expect(full(task).failure_fingerprint).toEqual(expectedFingerprint("alpha"));
        expect(task.repo.head()).toBe(head);
        expect(task.status().spec.freeze_seq).toBe(freeze);
        expect(metadata().environment).toBe(original.environment);
        expect(metadata().policy_sha256).toMatch(/^[a-f0-9]{64}$/);
        expect(metadata().policy_sha256).not.toBe(original.policy_sha256);
        blocked(f, task, task.repo, waiver);
      }),
    timeout,
  );
}

for (const mode of ["parser", "direct"] as const) {
  test(
    `F09 ${mode} replay only trusts unchanged official logs after isolated checkout cleanup`,
    () =>
      withLifecycle(candidate, (f) => {
        const control = fixture(f);
        const repo = f.initRepo("service");
        control.configure({
          environment: "isolated",
          serviceOnly: true,
          ...(mode === "parser" && { parser: trackedParser(repo, parserProgram) }),
        });
        const task = f.open(repo, "official-log-replay", "push");
        const diagnostic = mode === "parser" ? "alpha\nbeta\n" : protocol(["alpha", "beta"]);
        control.output(diagnostic);
        const stage = full(task);
        expect(stage.failure_fingerprint).toEqual(expectedFingerprint("alpha", "beta"));
        expect(stage.output_boundary.checkout).not.toBe(repo.dir);
        expect(existsSync(stage.output_boundary.checkout)).toBe(false);
        expect(readFileSync(stage.log_path, "utf8")).toBe(diagnostic);
        expect(stage.output_sha256).toBe(hash(diagnostic));
        const positive = success(create(f, task));
        expect(positive.failure_fingerprint).toEqual(stage.failure_fingerprint);
        expect(listed(f, task)).toContainEqual(
          expect.objectContaining({
            waiver_id: positive.waiver_id,
            failure_fingerprint: stage.failure_fingerprint,
          }),
        );

        const alternate = f.s.privateFile("self-provided-log.txt", diagnostic);
        const baseline = ["--baseline-log", alternate];
        writeFileSync(stage.log_path, diagnostic.replace("beta", "zeta"));
        for (const tamper of ["changed", "deleted"] as const) {
          if (tamper === "deleted") rmSync(stage.log_path);
          const previous = listed(f, task);
          const attempted = create(f, task, repo, "baseline", baseline);
          if (mode === "parser") {
            refusal(attempted, parserError);
            expect(listed(f, task)).toEqual(previous);
          } else {
            const legacy = success(attempted);
            expect(legacy).toMatchObject({ status: "PENDING" });
            expect(legacy.failure_fingerprint).toBeUndefined();
            expect(listed(f, task)).toContainEqual(
              expect.objectContaining({ waiver_id: legacy.waiver_id, status: "PENDING" }),
            );
          }
        }
      }),
    timeout,
  );
}

test(
  "F09a replay rejects a different valid fingerprint even when it is a subset",
  () =>
    withLifecycle(candidate, (f) => {
      const control = fixture(f);
      const repo = f.initRepo("service");
      const diagnostic = "fixture failure\n";
      const live = protocol(["alpha", "beta"]);
      const replay = protocol(["alpha"]);
      const parser = `
    import { readFileSync, realpathSync, writeFileSync } from "node:fs";
    if (readFileSync(0, "utf8") !== ${JSON.stringify(diagnostic)}) process.exit(7);
    const task = ${JSON.stringify(repo.dir)};
    const fromTask = process.cwd() === realpathSync(task);
    writeFileSync(1, fromTask ? ${JSON.stringify(replay)} : ${JSON.stringify(live)});
  `;
      control.configure({ environment: "isolated", serviceOnly: true, parser: trackedParser(repo, parser) });
      const task = f.open(repo, "replay-subset-denied", "push");
      const head = repo.head();
      const freeze = task.status().spec.freeze_seq;
      control.output(diagnostic);
      const stage = full(task);
      const official = readFileSync(stage.log_path);
      const policy = task.evidence().at(-1)!.receipt.meta.policy_sha256;
      expect(stage.failure_fingerprint).toEqual(expectedFingerprint("alpha", "beta"));
      expect(existsSync(stage.output_boundary.checkout)).toBe(false);
      expect(hash(official)).toBe(stage.output_sha256);

      for (const [cwd, expected] of [
        [repo.dir, replay],
        [f.s.work, live],
      ]) {
        const probe = Bun.spawnSync([process.execPath, "-e", parser], { cwd, stdin: official });
        expect(probe.exitCode, probe.stderr.toString()).toBe(0);
        expect(probe.stdout.toString()).toBe(expected);
      }
      refusal(create(f, task), parserError);
      expect(listed(f, task)).toEqual([]);
      expect(repo.head()).toBe(head);
      expect(task.status().spec.freeze_seq).toBe(freeze);
      expect(readFileSync(stage.log_path)).toEqual(official);
      expect(full(task).failure_fingerprint).toEqual(expectedFingerprint("alpha", "beta"));
      expect(task.evidence().at(-1)!.receipt.meta.policy_sha256).toBe(policy);
    }),
  timeout,
);

for (const shift of ["head", "freeze", "both"] as const) {
  test(
    `W2 current test evidence permits waiver reuse after changing ${shift}`,
    () =>
      withLifecycle(candidate, (f) => {
        const control = fixture(f);
        const task = f.open(f.initRepo("service"), "waiver-next-iteration", "push");
        task.review();
        const originalTest = targeted(task);
        control.output(protocol(["alpha", "beta"]));
        full(task);
        const waiver = approve(f, task);
        control.output(protocol(["alpha"]));
        full(task, { waiver });
        showsWaiver(ready(f, task), waiver, "baseline");

        const { sha, receipt } = originalTest;
        if (shift !== "freeze") f.bump(task.repo);
        if (shift !== "head") task.amend();
        expect(task.repo.head() === sha).toBe(shift === "freeze");
        expect(task.status().spec.freeze_seq === receipt.meta.freeze_seq).toBe(shift === "head");
        task.review();
        if (shift !== "head") {
          expect(task.evidence().filter((event) => event.receipt.kind === "test")).toEqual([originalTest]);
          full(task);
          blocked(f, task, task.repo, waiver);
        }
        targeted(task);
        full(task, { waiver });
        showsWaiver(ready(f, task), waiver, "baseline");
        if (shift === "both") {
          f.ledger("waiver", "revoke", waiver);
          expect(listed(f, task)).toContainEqual(
            expect.objectContaining({
              waiver_id: waiver,
              status: "REVOKED",
              approval_seq: expect.any(Number),
            }),
          );
          blocked(f, task);
          full(task);
          blocked(f, task, task.repo, waiver);
          const replacement = approve(f, task);
          expect(replacement).not.toBe(waiver);
          full(task, { waiver: replacement });
          showsWaiver(ready(f, task), replacement, "baseline");
        }
      }),
    timeout,
  );
}

for (const change of ["task", "repo", "branch", "stage", "policy", "environment"] as const) {
  test(
    `W3 a different ${change} keeps the same failure outside the approval scope`,
    () =>
      withLifecycle(candidate, (f) => {
        const control = fixture(f);
        const repo = f.initRepo("service");
        const sibling = change === "repo" ? f.siblingClone(repo) : undefined;
        const original = f.open(repo, "source-scope", "push", sibling ? [sibling] : []);
        original.review();
        targeted(original);
        control.output(protocol(["alpha"]));
        const observed = full(original);
        const observedPolicy = original.evidence().at(-1)!.receipt.meta.policy_sha256;
        const waiver = approve(f, original);
        full(original, { waiver });
        expect(readiness(f, original, repo).ready).toBe(true);

        let current = original;
        let checkout = repo;
        let stage = "baseline";
        switch (change) {
          case "task":
            original.detach(repo);
            current = f.open(repo, "different-task", "push");
            break;
          case "repo":
            checkout = sibling!;
            break;
          case "branch":
            checkout = f.checkout(repo, "other-branch", repo.head());
            original.detach(repo);
            original.attach(checkout);
            break;
          case "stage":
            stage = "different-stage";
            control.configure({ stage });
            break;
          case "policy":
            control.configure({ policy: true });
            break;
          case "environment":
            control.configure({ environment: "isolated" });
            break;
        }
        expect(checkout.head()).toBe(repo.head());
        current.review(checkout);
        targeted(current, checkout);
        const failure = full(current, { repo: checkout, stage });
        const observation = readFileSync(observed.log_path, "utf8");
        expect(readFileSync(failure.log_path, "utf8")).toBe(observation);
        const metadata = current.evidence().at(-1)!.receipt.meta;
        if (change === "environment") expect(metadata.environment).toBe("isolated");
        if (change === "policy") expect(metadata.policy_sha256).not.toBe(observedPolicy);
        blocked(f, current, checkout, waiver);
      }),
    timeout,
  );
}

test(
  "W3 two approvals for disjoint failures do not cover the combined failure",
  () =>
    withLifecycle(candidate, (f) => {
      const control = fixture(f);
      const task = f.open(f.initRepo("service"), "single-approval-set", "push");
      task.review();
      targeted(task);
      control.output(protocol(["alpha"]));
      full(task);
      const first = approve(f, task);
      full(task, { waiver: first });
      showsWaiver(ready(f, task), first, "baseline");

      control.output(protocol(["beta"]));
      full(task);
      const second = approve(f, task);
      full(task, { waiver: second });
      showsWaiver(ready(f, task), second, "baseline");

      control.output(protocol(["alpha", "beta"]));
      full(task);
      const denial = blocked(f, task, task.repo, first);
      expect(JSON.stringify(denial)).not.toContain(second);
      const combined = approve(f, task);
      full(task, { waiver: combined });
      showsWaiver(ready(f, task), combined, "baseline");
    }),
  timeout,
);

test(
  "F10 legacy waivers stay bound to their stage, environment and policy",
  () =>
    withLifecycle(candidate, (f) => {
      const control = fixture(f);
      const task = f.open(f.initRepo("service"), "legacy-stage-policy", "push");
      task.review();
      targeted(task);
      control.output("ERROR: Invalid fixture contract\n");
      const stage = full(task);
      expect(stage.failure_fingerprint).toBeUndefined();
      const waiver = approve(f, task);
      const original = listed(f, task).find((row) => row.waiver_id === waiver)!;
      expect(original.failure_fingerprint).toBeUndefined();
      full(task, { waiver });
      showsWaiver(ready(f, task), waiver, "baseline");

      const head = task.repo.head();
      const freeze = task.status().spec.freeze_seq;
      for (const change of [{ stage: "renamed-stage" }, { policy: true }, { environment: "isolated" }]) {
        control.configure(change);
        const failure = full(task, { stage: change.stage });
        expect(readFileSync(failure.log_path)).toEqual(readFileSync(stage.log_path));
        expect(failure.failure_fingerprint).toBeUndefined();
        expect(task.repo.head()).toBe(head);
        expect(task.status().spec.freeze_seq).toBe(freeze);
        blocked(f, task, task.repo, waiver);
      }
    }),
  timeout,
);

test(
  "W4 stage and environment evidence waivers each clear only their own gap",
  () =>
    withLifecycle(candidate, (f) => {
      const control = fixture(f);
      requireEvidence(f, ["acceptance-fixture"]);
      const task = f.open(f.initRepo("service"), "independent-waiver-bindings", "push");
      task.review();
      targeted(task);
      control.output(protocol(["alpha"]));
      full(task);

      expect(blocked(f, task).required_evidence).toContainEqual(
        expect.objectContaining({
          kind: "acceptance-fixture",
          status: "missing",
        }),
      );
      const evidence = approveWaiver(f, task, "acceptance-fixture");
      full(task);
      showsWaiver(blocked(f, task), evidence, "acceptance-fixture");
      const stage = approve(f, task);
      f.ledger("waiver", "revoke", evidence);
      full(task, { waiver: stage });
      gaps(f, task, ["acceptance-fixture"]);
      expect(JSON.stringify(readiness(f, task))).not.toContain(evidence);
      const restored = approveWaiver(f, task, "acceptance-fixture");
      showsWaiver(ready(f, task), restored, "acceptance-fixture");
      showsWaiver(ready(f, task), stage, "baseline");
    }),
  timeout,
);

test(
  "T07 rejects an implicit parser from the workbench in verification and official-log replay",
  () =>
    withLifecycle(candidate, (f) => {
      const control = fixture(f);
      const repo = f.initRepo("service");
      const task = f.open(repo, "untrusted-failure-parser", "push");
      const program = "fixture-failure-parser";
      const marker = join(f.s.root, "unexpected-parser-start");
      const expected = protocol(["external parser", "service cwd"]);
      const parser =
        '#!/bin/sh\nIFS= read -r line || exit 2\n[ "$line" = diagnostic ] || exit 3\n' +
        '[ "$PWD" = "' +
        realpathSync(repo.dir) +
        '" ] || exit 4\n' +
        "printf '%s' '" +
        expected +
        "'\n";
      const trusted = f.s.privateFile("../host-parser/" + program, parser);
      const untrusted = f.s.privateFile(
        ".workbench/runs/" + program,
        '#!/bin/sh\nprintf started > "' + marker + '"\n' + "printf '%s' '" + expected + "'\n",
      );
      for (const path of [trusted, untrusted]) chmodSync(path, 0o755);
      expect(f.s.run([untrusted], repo.dir)).toMatchObject({ code: 0, out: expected });
      expect(readFileSync(marker, "utf8")).toBe("started");
      rmSync(marker);
      const fallback = f.s.env.PATH;
      const pathFor = (file: string) => [join(file, ".."), fallback].join(":");
      control.configure({ serviceOnly: true, parser: { argv: [program], cwd: repo.name } });
      const path = ".workbench/workbench.yaml";
      const config = parse(f.s.read(path));
      config.extensions.verification.fail_fast = true;
      f.s.privateFile(path, stringify(config));
      control.output("diagnostic\n");

      f.s.env.PATH = pathFor(trusted);
      const legal = full(task);
      expect(legal.failure_fingerprint).toEqual(expectedFingerprint("external parser", "service cwd"));
      expect(readFileSync(legal.log_path, "utf8")).toBe("diagnostic\n");
      const legalVerify = task.evidence().at(-1)!;
      const beforeReplay = task.events();
      f.s.env.PATH = pathFor(untrusted);
      const check = f.s.run(["/bin/sh", "-c", "command -v fixture-failure-parser"], repo.dir);
      expect(realpathSync(check.out.trim())).toBe(realpathSync(untrusted));
      refusal(create(f, task), parserError);
      expect(task.events()).toEqual(beforeReplay);
      expect(listed(f, task)).toEqual([]);
      expect(existsSync(marker)).toBe(false);

      const denied = task.verify();
      expect(denied.code, denied.out + denied.err).toBe(1);
      expect(denied.out + denied.err).toMatch(/parser|checkout|workbench|verification program/i);
      const verification = task
        .evidence()
        .filter((row) => row.receipt.kind === "verify")
        .at(-1)!;
      expect(verification.receipt.status).toBe("fail");
      expect(verification.receipt.meta.stages.at(-1)?.stage).not.toBe("integration");
      if (verification.seq !== legalVerify.seq) {
        expect(
          verification.receipt.meta.stages.find((stage: { stage: string }) => stage.stage === "baseline")
            ?.failure_fingerprint,
        ).toBeUndefined();
      }
      expect(existsSync(marker)).toBe(false);
      expect(listed(f, task)).toEqual([]);
      blocked(f, task);

      f.s.env.PATH = pathFor(trusted);
      expect(full(task).failure_fingerprint).toEqual(legal.failure_fingerprint);
      expect(success(create(f, task))).toMatchObject({
        status: "PENDING",
        failure_fingerprint: legal.failure_fingerprint,
      });
      expect(existsSync(marker)).toBe(false);
    }),
  timeout,
);

test(
  "T07 parser execution rejects a replacement after binding and admits a fresh legal binding",
  () =>
    withLifecycle(candidate, (f) => {
      const repo = f.initRepo("service");
      const parser = f.s.privateFile(
        "../external-parser",
        "#!/bin/sh\nprintf '%s' '" + protocol(["original"]) + "'\n",
      );
      const replacement = f.s.privateFile(
        "../replacement-parser",
        "#!/bin/sh\nprintf '%s' '" + protocol(["replacement"]) + "'\n",
      );
      for (const path of [parser, replacement]) chmodSync(path, 0o755);
      const bind = () =>
        bindFailureParser(
          {
            root: f.s.work,
            repo: repo.name,
            head: repo.head(),
            selectedDir: repo.dir,
            checkout: repo.dir,
            environment: "worktree",
            repos: [repo.name],
          },
          () => ({ argv: [parser], cwd: repo.dir, target: "checkout" }),
          () => {},
        );
      const bytes = Buffer.from("diagnostic\n");
      const original = bind();
      expect(fingerprintVerificationFailure(bytes, repo.dir, () => original.recheck())).toEqual(
        expectedFingerprint("original"),
      );

      // Replace between binding and the last launch check without relying on scheduling.
      renameSync(replacement, parser);
      expect(() => original.recheck()).toThrow(/changed/i);
      expect(fingerprintVerificationFailure(bytes, repo.dir, () => original)).toBeUndefined();
      expect(fingerprintVerificationFailure(bytes, repo.dir, () => bind().recheck())).toEqual(
        expectedFingerprint("replacement"),
      );
    }),
  timeout,
);

test(
  "T07 a failing stage cannot swap the parser bound for its official log",
  () =>
    withLifecycle(candidate, (f) => {
      const control = fixture(f);
      const original = "#!/bin/sh\nprintf '%s' '" + protocol(["bound parser"]) + "'\n";
      const replacement = "#!/bin/sh\nprintf '%s' '" + protocol(["unbound parser"]) + "'\n";
      const parser = f.s.privateFile("../bound-parser", original);
      const trigger = join(f.s.root, "replace-bound-parser");
      chmodSync(parser, 0o755);
      control.configure({
        command: [
          "bun",
          "-e",
          `import { existsSync, writeFileSync } from "node:fs";
           if (existsSync(${JSON.stringify(trigger)}))
             writeFileSync(${JSON.stringify(parser)}, ${JSON.stringify(replacement)});
           process.stdout.write("official diagnostic\\n");
           process.exit(19);`,
        ],
        parser: { argv: [parser] },
      });
      const path = ".workbench/workbench.yaml";
      const config = parse(f.s.read(path));
      config.extensions.verification.fail_fast = true;
      f.s.privateFile(path, stringify(config));
      const task = f.open(f.initRepo("service"), "stage-parser-drift", "push");
      const valid = full(task);
      expect(valid.failure_fingerprint).toEqual(expectedFingerprint("bound parser"));
      task.amend();
      writeFileSync(trigger, "swap");
      const before = task.evidence();
      const rejected = f.call("verify", "--task", task.id, "--repo", task.repo.name, "--no-reuse");
      expect(rejected.code).toBe(1);
      expect(rejected.err).toMatch(/Cannot save verification receipt:.*program or inputs changed/i);
      expect(readFileSync(parser, "utf8")).toBe(replacement);
      const after = task.evidence();
      expect(after.slice(0, -1)).toEqual(before);
      const aborted = after.at(-1)!;
      expect(aborted.receipt).toMatchObject({
        status: "fail",
        meta: { startup_failure: true, failed_phase: "post-execution checks" },
      });
      const stage = aborted.receipt.meta.stages.find((row: { stage: string }) => row.stage === "baseline");
      expect(stage.exit_code).toBe(19);
      expect(stage.failure_fingerprint).toBeUndefined();
      expect(readFileSync(stage.log_path, "utf8")).toBe("official diagnostic\n");
      expect(f.trace()).toEqual(["compile:0", "compile:0"]);
      const events = task.events();
      refusal(create(f, task), /No executed failed full verification stage/);
      expect(task.events()).toEqual(events);
      expect(listed(f, task)).toEqual([]);

      rmSync(trigger);
      writeFileSync(parser, original);
      refusal(create(f, task), /No executed failed full verification stage/);
      expect(task.events()).toEqual(events);
      expect(full(task).failure_fingerprint).toEqual(valid.failure_fingerprint);
      expect(f.trace()).toEqual(["compile:0", "compile:0", "compile:0"]);
      expect(success(create(f, task))).toMatchObject({
        status: "PENDING",
        failure_fingerprint: valid.failure_fingerprint,
      });
    }),
  timeout,
);
