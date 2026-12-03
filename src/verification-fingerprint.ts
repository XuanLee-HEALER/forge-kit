import { createHash } from "node:crypto";

export const maxFingerprintBytes = 4 * 1024 * 1024;
const maxLineBytes = 16 * 1024;
const maxFeatures = 4096;
const sha256 = /^[0-9a-f]{64}$/;

export interface FailureFingerprint {
  version: 1;
  features: string[];
}

export function validFailureFingerprint(value: unknown): value is FailureFingerprint {
  if (!value || typeof value !== "object") return false;
  const { version, features } = value as Partial<FailureFingerprint>;
  return version === 1 && Array.isArray(features) && features.length > 0 && features.length <= maxFeatures &&
    features.every((item, index) => typeof item === "string" && sha256.test(item) &&
      (index === 0 || features[index - 1] < item));
}

export function failureSubset(current: unknown, approved: unknown): boolean {
  if (!validFailureFingerprint(current) || !validFailureFingerprint(approved)) return false;
  const allowed = new Set(approved.features);
  return current.features.every(feature => allowed.has(feature));
}

type Add = (qualifying: boolean, ...fields: string[]) => void;

const bunVersion = /^bun test v\d+\.\d+\.\d+(?:[-+][\w.-]+)?(?: \([a-f0-9]+\))?$/;
const vitestVersion = /^(?:RUN|DEV)\s+v\d+\.\d+\.\d+(?:[-+][\w.-]+)?(?:\s+.*)?$/;
const testFile = /^[^\t|<>]+\.(?:test|spec)\.[cm]?[jt]sx?$/;
const goTime = /\s+\(\d+(?:\.\d+)?s\)$/;
const goTestFailure = /^--- FAIL:\s+(\S+)(?:\s+\(\d+(?:\.\d+)?s\))?$/;
const goPackageFailure = /^FAIL\s+([^\s]+)(?:\s+(?:\d+(?:\.\d+)?s|\[build failed\]|\[setup failed\]))$/;
const bunCase = /^\(fail\)\s+(.+?)(?:\s+\[\d+(?:\.\d+)?m?s\])?$/;
const vitestCase = /^FAIL\s+(.+?)(?:\s+>\s+(.+))?$/;
const wrapperExit = /^error: (?:script )?"[^"]+" exited with code \d+$/;
const standaloneDiagnostic = /^(?:(?:[A-Z][\w.]*Error|Error|Fatal|Failure|Exception|Panic)\s*:\s+\S|\s*(?:[A-Z]:)?[^:\s]*[a-z_.\/\\][^:\s]*:\d+(?::\d+)?:\s+\S)/i;
const diagnosticFile = /^(?!\s)(?:[^\t|<>:]*\/)?[^\s/|<>:][^\t/|<>:]*\.[a-z0-9]{1,12}:?$/i;
const problemSummary = /^(?:✖\s*)?(\d+) problems? \((\d+) errors?, (\d+) warnings?\)$/;
const positionedProblem = /^\s+\d+:\d+\s+(error|warning)\s+\S/;

function isDiagnostic(raw: string) {
  const line = raw.trim();
  return !wrapperExit.test(line) && (standaloneDiagnostic.test(line) || positionedProblem.exec(raw)?.[1] === "error" ||
    /^(?:panic\b|fatal\b|failed\s+to\b|undefined reference\b|segmentation fault\b|cannot\b|couldn't\b|unable\b)\s+\S/i.test(line));
}

function appendDiagnostic(records: string[], raw: string, separated: boolean) {
  if (records.length && separated) records.push("");
  records.push(raw.trimEnd());
}

function diagnosticGroups(records: string[]) {
  const groups: string[][] = [];
  for (const record of records) {
    if (diagnosticFile.test(record)) {
      groups.push([record]);
    } else if (/^\s+\S/.test(record) && groups.length) {
      groups.at(-1)!.push(record);
    } else {
      return;
    }
  }
  if (groups.length && groups.every(group => group.slice(1).some(line => positionedProblem.test(line) || isDiagnostic(line)))) return groups;
}

function addFileDiagnostics(add: Add, context: string[], file: string, lines: string[]) {
  const blocks: string[][] = [];
  for (const line of lines) {
    if (positionedProblem.test(line)) blocks.push([line]);
    else if (blocks.length) blocks.at(-1)!.push(line);
    else {
      add(lines.some(isDiagnostic), "diagnostic", ...context, file, JSON.stringify(lines));
      return;
    }
  }
  for (const block of blocks) add(isDiagnostic(block[0]), "diagnostic", ...context, file, JSON.stringify(block));
}

function addDiagnostics(add: Add, records: string[], ...context: string[]) {
  if (records.length === 0) return true;
  const lines = records.filter(Boolean);
  const summary = problemSummary.exec(lines.at(-1)!);
  const groups = diagnosticGroups(summary ? lines.slice(0, -1) : lines);
  if (summary) {
    if (!groups) return false;
    const counts = {error: 0, warning: 0};
    for (const group of groups) for (const detail of group.slice(1)) {
      const severity = positionedProblem.exec(detail)?.[1] as keyof typeof counts | undefined;
      if (severity) counts[severity]++;
    }
    if (counts.error !== Number(summary[2]) || counts.warning !== Number(summary[3]) ||
        counts.error + counts.warning !== Number(summary[1])) return false;
  }
  // Indentation, headers and unknown continuations may carry identity or
  // meaning. Only separately comparable records can be reordered or removed.
  if (groups) {
    for (const [file, ...details] of groups) addFileDiagnostics(add, context, file.replace(/^\.\//, "").replace(/:$/, ""), details);
  } else if (lines.every(line => standaloneDiagnostic.test(line))) {
    for (const line of lines) add(isDiagnostic(line), "diagnostic", ...context, line);
  } else {
    add(lines.some(isDiagnostic), "diagnostic", ...context, JSON.stringify(records));
  }
  return true;
}

function truncatedOutput(line: string) {
  const decoration = /[\[\](){}<>.=\s…-]/;
  let start = 0;
  let end = line.length;
  while (start < end && decoration.test(line[start])) start++;
  while (end > start && decoration.test(line[end - 1])) end--;
  const marker = line.slice(start, end);
  return /^(?:(?:(?:captured )?(?:output|logs?|stdout|stderr)\s+(?:(?:is|was)\s+)?)?(?:truncated|omitted)(?:\s*(?:[:;(]|\bafter\b|\bat\b)\s*.*)?|(?:\d+\s+(?:(?:more|additional)\s+)?)?(?:lines?|bytes?|characters?)\s+(?:were\s+)?(?:omitted|truncated|elided))$/i.test(marker);
}

function knownFailureSummary(line: string) {
  if (/^(?:failed|failures?|errors?)\s*:\s*\d+(?:\s+\S.*)?$/i.test(line)) return true;
  return /^(?:(?:\d+\s+)?(?:fail(?:ed|ures?)?|errors?)[.!]?|(?:fail|failed)\s+\d+\s+(?:tests?|suites?|assertions?)\b.*|(?:test(?:s|\s+files?)|suites?|errors?)\s*:?\s*\d.*\b(?:failed|errors?)\b|\d+\s+(?:test(?:s|\s+files?)\s+)?(?:failed|failures?|errors?)(?:\s+.*)?|(?:some |multiple |all )?(?:tests?|assertions?|suites?) failed[.!]?)$/i.test(line);
}

class JsTestLog {
  private file = "";
  private activeCase: string[] = [];
  private readonly cases = new Map<string, Map<string, number>>();
  private readonly countTests = new Set<number>();
  private readonly countFiles = new Set<number>();
  private readonly countSuites = new Set<number>();
  private readonly suites = new Set<string>();
  private readonly suiteErrors = new Set<string>();
  private readonly countPreview = new Map<string, number>();
  private readonly previewFiles = new Map<string, Set<string>>();
  private readonly countErrors = new Set<number>();
  private readonly detailedErrors = new Set<string>();
  private readonly pendingBunLines: string[] = [];
  private readonly pendingVitestLines: string[] = [];
  private completeDiagnostics = true;
  constructor(readonly runner: "bun" | "vitest", private readonly add: Add) {}

  private fail(file: string, name = "") {
    if (!this.cases.has(file)) this.cases.set(file, new Map());
    const cases = this.cases.get(file)!;
    cases.set(name, (cases.get(name) ?? 0) + 1);
    this.activeCase = [file, name];
    this.add(true, this.runner, file, name);
  }

  private flushBunLines(name?: string) {
    this.completeDiagnostics &&= addDiagnostics(this.add, this.pendingBunLines, "bun", this.file, name ?? "");
    this.pendingBunLines.length = 0;
  }

  private flushVitestLines() {
    this.completeDiagnostics &&= addDiagnostics(this.add, this.pendingVitestLines, "vitest", ...this.activeCase);
    this.pendingVitestLines.length = 0;
  }

  bun(line: string, raw: string, separated: boolean) {
    if (bunVersion.test(line) || line === "bun test") return true;
    if (line.endsWith(":") && testFile.test(line.slice(0, -1))) {
      this.flushBunLines();
      this.file = line.slice(0, -1).replace(/^\.\//, "");
      this.activeCase = [this.file];
      return true;
    }
    const failure = bunCase.exec(line);
    if (failure && this.file && failure[1].trim()) {
      const name = failure[1].trim();
      this.fail(this.file, name);
      this.flushBunLines(name);
      return true;
    }
    if (failure || /^\(fail\)/.test(line)) return false;
    const summary = /^(\d+)\s+(pass|fail|skip|todo|error|errors)\b\s*$/.exec(line);
    if (summary) {
      this.flushBunLines();
      this.file = "";
      this.activeCase = [];
      if (summary[2] === "fail") this.countTests.add(Number(summary[1]));
      if (summary[2].startsWith("error")) this.countErrors.add(Number(summary[1]));
      return true;
    }
    if (/^error: (?:Cannot find (?:module|package)|Could not resolve|Failed to (?:resolve|load))\b/i.test(line) &&
        this.file && this.activeCase.length === 1) {
      const key = JSON.stringify([this.file, line]);
      this.detailedErrors.add(key);
      this.add(true, this.runner, "error", this.file, line);
      return true;
    }
    if (/^(?:\((?:pass|skip|todo)\)\s+\S.*|\d+ expect\(\) calls?|Ran \d+ tests? across \d+ files?\. \[\d+(?:\.\d+)?m?s\])$/.test(line)) {
      this.flushBunLines();
      return true;
    }
    if (knownFailureSummary(line)) return false;
    if (!this.file || !this.stackFrame(line)) appendDiagnostic(this.pendingBunLines, raw, separated);
    return true;
  }

  vitest(line: string, raw: string, separated: boolean) {
    if (vitestVersion.test(line)) return true;
    const failure = vitestCase.exec(line);
    if (failure && testFile.test(failure[1])) {
      this.flushVitestLines();
      const file = failure[1].replace(/^\.\//, "");
      if (!failure[2]) this.suites.add(file);
      this.fail(file, failure[2]?.split(/\s+>\s+/).join(" > "));
      return true;
    }
    if (/^FAIL\b/.test(line)) return false;
    const section = /^[─═⎯-]{2,}\s*Failed (Tests|Suites) (\d+)\s*[─═⎯-]*$/.exec(line);
    if (section) {
      (section[1] === "Tests" ? this.countTests : this.countSuites).add(Number(section[2]));
      return true;
    }
    const file = /^[❯×✗]\s+(.+?)\s+\(\d+ tests?\s*\|\s*(\d+) failed(?:\s*\|\s*\d+ skipped)?\)(?:\s+\d+(?:\.\d+)?m?s)?$/.exec(line);
    if (file && testFile.test(file[1])) {
      this.flushVitestLines();
      this.file = file[1].replace(/^\.\//, "");
      const count = Number(file[2]);
      if (this.countPreview.has(this.file) && this.countPreview.get(this.file) !== count) return false;
      this.countPreview.set(this.file, count);
      this.activeCase = [this.file];
      return true;
    }
    const preview = /^[×✗]\s+(.+?)(?:\s+\d+(?:\.\d+)?m?s)?$/.exec(line);
    if (preview && this.file) {
      if (!this.previewFiles.has(this.file)) this.previewFiles.set(this.file, new Set());
      this.previewFiles.get(this.file)!.add(preview[1]);
      return true;
    }
    const counts = /^(Test Files|Tests|Errors)\s+(?:(\d+)\s+(?:failed|errors?)\s*(?:\|\s*)?)?(?:\d+\s+(?:passed|skipped)(?:\s*\|\s*\d+\s+skipped)?\s*)?(?:\(\d+\))?$/.exec(line);
    if (counts) {
      this.flushVitestLines();
      const counter = counts[1] === "Tests" ? this.countTests : counts[1] === "Test Files" ? this.countFiles : this.countErrors;
      counter.add(Number(counts[2] ?? 0));
      this.file = "";
      this.activeCase = [];
      return true;
    }
    return /^(?:[─═⎯-]{2,}\s*(?:\[\d+\/\d+\])?[─═⎯-]*|(?:Start at\s+\d\d:\d\d:\d\d)|(?:Duration\s+\d+(?:\.\d+)?m?s(?:\s+\([^)]*\))?)|[✓✔]\s+\S.*|❯\s+\S+:\d+:\d+)$/.test(line)
      || this.diagnostic(line, raw, separated);
  }

  private diagnostic(line: string, raw: string, separated: boolean) {
    if (knownFailureSummary(line)) return false;
    if (this.activeCase.length === 2 && this.stackFrame(line)) return true;
    if (this.activeCase.length === 2 && this.activeCase[1] === "") this.suiteErrors.add(this.activeCase[0]);
    appendDiagnostic(this.pendingVitestLines, raw, separated);
    return true;
  }

  private stackFrame(line: string) {
    return /^at (?:.*?\s+\()?(?:file:\/\/[^\s]+|[^\s]+\.[cm]?[jt]sx?|(?:node|bun):[^\s]+):\d+:\d+\)?$/.test(line);
  }

  complete() {
    this.flushBunLines();
    this.flushVitestLines();
    let distinctTests = 0, totalTests = 0, totalFiles = 0;
    for (const [file, cases] of this.cases) {
      let testCount = 0, repeatCount = 1;
      for (const [name, duplicates] of cases) {
        repeatCount = Math.max(repeatCount, duplicates);
        if (!name) continue;
        distinctTests++;
        testCount += duplicates;
      }
      totalTests += testCount;
      totalFiles += repeatCount;
      const reported = this.countPreview.get(file);
      if (reported !== undefined && reported !== cases.size - Number(cases.has("")) && reported !== testCount) return false;
    }
    for (const [file, count] of this.countPreview) {
      if (count > 0 && !this.cases.has(file)) return false;
    }
    // Match each preview test to a detailed failure in the same file.
    for (const [file, items] of this.previewFiles) {
      const names = [...(this.cases.get(file)?.keys() ?? [])];
      for (const item of items) {
        if (!names.some(name => name === item || name.endsWith(" > " + item))) return false;
      }
    }
    return this.completeDiagnostics && [...this.suites].every(file => this.suiteErrors.has(file)) &&
      [...this.countTests].every(n => n === distinctTests || n === totalTests) &&
      [...this.countFiles].every(n => n === this.cases.size || n === totalFiles) &&
      [...this.countSuites].every(n => n === this.suiteErrors.size) &&
      [...this.countErrors].every(n => n === this.detailedErrors.size);
  }
}

function goJson(lines: string[], add: Add) {
  const tests = new Set<string>();
  const packages = new Set<string>();
  const diagnostics = new Set<string>();
  const failureOutput = new Set<string>();
  const detail = new Map<string, {owner: string; test: string; records: string[]}>();
  let failures = 0;
  for (const line of lines) {
    let event: Record<string, unknown>;
    try { event = JSON.parse(line); } catch { return false; }
    if (!event || typeof event !== "object") return false;
    const { Action, Package, Test, Output, ImportPath } = event;
    const owner = Package ?? ImportPath;
    if (typeof owner !== "string" || !owner || (Test !== undefined && (typeof Test !== "string" || !Test))) return false;
    if (Action === "fail" || Action === "build-fail") {
      failures++;
      if (typeof Test === "string") tests.add(JSON.stringify([owner, Test]));
      else packages.add(owner);
      add(true, "go", owner, String(Test ?? ""), Action);
    } else if (Action === "output" || Action === "build-output") {
      if (typeof Output !== "string" || Output.includes("***") || Output.includes("[redacted PEM]")) return false;
      for (const part of Output.split("\n")) {
        if (!part.trim()) continue;
        if (truncatedOutput(part)) return false;
        const failure = goTestFailure.exec(part.trim());
        if (failure) {
          if (Test !== failure[1]) return false;
          failureOutput.add(JSON.stringify([owner, Test]));
          continue;
        }
        if (goPackageFailure.test(part.trim()) || part.trim() === "FAIL") {
          failureOutput.add(JSON.stringify([owner]));
          continue;
        }
        if (/^(?:=== (?:RUN|PAUSE|CONT|NAME)\b|--- (?:PASS|SKIP):|PASS$|ok\s+\S+\s+\d)/.test(part.trim())) continue;
        if (knownFailureSummary(part.trim())) return false;
        if (isDiagnostic(part)) diagnostics.add(owner);
        const test = String(Test ?? "");
        const key = JSON.stringify([owner, test]);
        if (!detail.has(key)) detail.set(key, {owner, test, records: []});
        detail.get(key)!.records.push(part.trimEnd());
      }
    } else if (!["start", "run", "pause", "cont", "pass", "skip", "bench"].includes(String(Action))) return false;
  }
  for (const {owner, test, records} of detail.values()) {
    if (!addDiagnostics(add, records, "go", owner, test)) return false;
  }
  return failures > 0 && [...packages].every(owner => diagnostics.has(owner) ||
    [...tests].some(key => (JSON.parse(key) as string[])[0] === owner)) && [...failureOutput].every(key => {
    const fields: string[] = JSON.parse(key);
    return fields.length === 1 ? packages.has(fields[0]) : tests.has(key);
  });
}

/**
 * All records must be from a completed, bounded and line-framed log. The
 * whole log participates: a known report does not hide subsequent diagnostics.
 */
export function extractFailureFingerprint(bytes: Buffer, checkout: string): FailureFingerprint | undefined {
  if (!bytes.length || bytes.length > maxFingerprintBytes || bytes.at(-1) !== 10) return;
  let output: string;
  try { output = new TextDecoder("utf-8", {fatal: true, ignoreBOM: true}).decode(bytes); } catch { return; }
  const lines: string[] = [];
  const separated: boolean[] = [];
  let blank = false;
  for (const record of output.split("\n")) {
    if (Buffer.byteLength(record) > maxLineBytes) return;
    const line = record.replace(/\x1b\[[0-9;]*m/g, "").replace(/\r$/, "");
    if (/[\x00-\x08\x0b-\x1f\x7f-\x9f]/.test(line) || line.includes("***") || line.includes("[redacted PEM]") || truncatedOutput(line)) return;
    const relative = checkout ? line.replaceAll(checkout + "/", "./") : line;
    if (relative.trim()) {
      lines.push(relative);
      separated.push(blank);
      blank = false;
    } else blank = true;
  }
  const features = new Set<string>();
  let hasDiagnostic = false;
  const add: Add = (qualifying, ...fields) => {
    hasDiagnostic ||= qualifying;
    if (features.size <= maxFeatures) features.add(createHash("sha256").update(JSON.stringify(fields)).digest("hex"));
  };
  const hasGoEvents = lines.some(line => /^\{.*"Action"\s*:\s*"(?:start|run|output|fail|build-output|build-fail)"/.test(line));
  if (hasGoEvents) {
    if (!goJson(lines, add)) return;
  } else {
    // Go's textual reporter flushes each package's output together, then
    // prints its terminal package record. Identify that package for its tests.
    const goOwners = new Map<number, string>();
    const packageStarts = new Map<number, number>();
    let blockStart = 0;
    for (let index = 0; index < lines.length; index++) {
      const line = lines[index].trim();
      const failed = goPackageFailure.exec(line);
      if (failed) {
        packageStarts.set(index, blockStart);
        for (let member = blockStart; member <= index; member++) goOwners.set(member, failed[1]);
        blockStart = index + 1;
      } else if (/^(?:ok|\?)\s+\S+\s+(?:\d+(?:\.\d+)?s|\(cached\)|\[no test files\])$/.test(line)) blockStart = index + 1;
    }

    let js: JsTestLog | undefined;
    let tsContext: string[] | undefined;
    let tsDetails: string[] = [];
    function flushTsDetails() {
      if (tsContext && tsDetails.length) add(false, "typescript", "detail", ...tsContext, JSON.stringify(tsDetails));
      tsDetails = [];
    }
    let tsDiagnostics = new Set<string>();
    let tsRawErrors = 0;
    let tsSourceFrame = false;
    let tsTable: Map<string, {count: number, firstLine: string}> | undefined;
    let readingTsTable = false;
    let sawTypeScript = false;
    let goFailure = false;
    const generic = new Map<string, string[]>();
    for (const [index, raw] of lines.entries()) {
      const line = raw.trim();
      const ts = /^(\S.*?)\((\d+),\s*(\d+)\):\s*(error|warning)\s+(TS\d+):\s*(.+)$/.exec(line) ??
        /^(\S.*?):(\d+):(\d+)\s*-\s*(error|warning)\s+(TS\d+):\s*(.+)$/.exec(line);
      const tsGlobal = /^(error|warning)\s+(TS\d+):\s*(.+)$/.exec(line);
      if (ts || tsGlobal) {
        flushTsDetails();
        sawTypeScript = true;
        if (readingTsTable && tsTable?.size) return;
        tsTable = undefined;
        readingTsTable = false;
        tsContext = ts ? [ts[1].replace(/^\.\//, ""), ...ts.slice(2)] : tsGlobal!.slice(1);
        if (tsContext.at(-3) === "error") {
          tsRawErrors++;
          tsDiagnostics.add(JSON.stringify(tsContext));
        }
        add(tsContext.at(-3) === "error", "typescript", ...tsContext);
        continue;
      }
      const tsSummary = /^Found (\d+) errors?(?: in (?:\d+ files?|.+?)(?:,? starting at: .+)?)?\.?$/.exec(line);
      if (tsSummary) {
        flushTsDetails();
        if (!tsDiagnostics.size || Number(tsSummary[1]) !== tsDiagnostics.size && Number(tsSummary[1]) !== tsRawErrors) return;
        if (/ in \d+ files/.test(line)) {
          tsTable = new Map();
          for (const key of tsDiagnostics) {
            const [file, location] = JSON.parse(key) as string[];
            const summary = tsTable.get(file);
            if (summary) summary.count++;
            else tsTable.set(file, {count: 1, firstLine: location});
          }
        }
        tsDiagnostics = new Set();
        tsRawErrors = 0;
        tsContext = undefined;
        continue;
      }
      if (tsTable?.size && /^Errors\s+Files$/.test(line)) {
        readingTsTable = true;
        continue;
      }
      if (readingTsTable && tsTable?.size) {
        const row = /^(\d+)\s+(.+):(\d+)$/.exec(line);
        const file = row?.[2]?.replace(/^\.\//, "");
        const expected = file && tsTable.get(file);
        if (!row || !file || !expected || Number(row[1]) !== expected.count || row[3] !== expected.firstLine) return;
        tsTable.delete(file);
        continue;
      }
      if (sawTypeScript && /^error: "(?:tsc|typecheck)" exited with code \d+$/.test(line)) {
        flushTsDetails();
        tsContext = undefined;
        continue;
      }
      if (tsSourceFrame && /^~+$/.test(line)) {
        tsSourceFrame = false;
        continue;
      }
      if (tsContext && /^\d+\s+\S/.test(line) && /^~+$/.test(lines[index + 1]?.trim() ?? "")) {
        tsSourceFrame = true;
        continue;
      }
      if (tsContext && /^\s/.test(raw)) {
        if (knownFailureSummary(line)) return;
        appendDiagnostic(tsDetails, raw, separated[index]);
        continue;
      }
      flushTsDetails();
      tsContext = undefined;

      const runner = (bunVersion.test(line) || /^bun test$/.test(line)) ? "bun" : vitestVersion.test(line) ? "vitest" : undefined;
      if (runner) {
        if (js && !js.complete()) return;
        js = new JsTestLog(runner, add);
      } else if (!js && (line.endsWith(":") && testFile.test(line.slice(0, -1)) || bunCase.test(line))) {
        js = new JsTestLog("bun", add);
      } else if (!js && (testFile.test(vitestCase.exec(line)?.[1] ?? "") || /^[❯×✗]\s+.+?\s+\(\d+ tests?/.test(line))) {
        js = new JsTestLog("vitest", add);
      }
      if (js) {
        if (!js[js.runner](line, raw, separated[index])) return;
        continue;
      }

      const test = goTestFailure.exec(line);
      const owner = goOwners.get(index);
      const pkg = goPackageFailure.exec(line);
      if (test) {
        if (!owner) return;
        goFailure = true;
        add(true, "go", owner, test[1]);
      } else if (pkg) {
        const records = lines.slice(packageStarts.get(index), index);
        const blockHasTestFailure = records.some(record => goTestFailure.test(record.trim()));
        if (!blockHasTestFailure) {
          if (!records.some(record => isDiagnostic(record) && !knownFailureSummary(record.trim()))) return;
          add(true, "go", "package", pkg[1], /\[(?:build|setup) failed\]$/.exec(line)?.[0] ?? "");
        }
        const details = generic.get(pkg[1]);
        if (details && !addDiagnostics(add, details, pkg[1])) return;
        generic.delete(pkg[1]);
        goFailure = true;
      } else if (line === "FAIL") {
        if (!owner && !goFailure) return;
      } else if (owner && /^(?:=== (?:RUN|PAUSE|CONT|NAME)\s+\S+|--- (?:PASS|SKIP):\s+\S+)$/.test(line.replace(goTime, ""))) {
        continue;
      } else if (/^(?:ok|\?)\s+\S+\s+(?:\d+(?:\.\d+)?s|\(cached\)|\[no test files\])$/.test(line)) {
        continue;
      } else if (/^(?:PASS \d+ tests?|\d+ tests? passed|PASS)$/.test(line)) {
        continue;
      } else {
        if (knownFailureSummary(line) || /^--- FAIL\b/.test(line)) return;
        const key = owner ?? "";
        if (!generic.has(key)) generic.set(key, []);
        appendDiagnostic(generic.get(key)!, raw, separated[index]);
      }
    }
    flushTsDetails();
    for (const [owner, records] of generic) if (!addDiagnostics(add, records, owner)) return;
    if (readingTsTable && tsTable?.size || js && !js.complete()) return;
  }
  return hasDiagnostic && features.size && features.size <= maxFeatures
    ? {version: 1, features: [...features].sort()} : undefined;
}
