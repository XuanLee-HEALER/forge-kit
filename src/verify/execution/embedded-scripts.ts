import { dirname, join } from "node:path";

export type VerificationScripts = Record<
  "verificationGroupSource" | "verificationSupervisorSource" | "failureParserSource",
  string
>;

let scripts: VerificationScripts | undefined;

/** Compile once per source process without changing the synchronous verification entry points. */
function loadScripts(): VerificationScripts {
  if (scripts) return scripts;
  const build = Bun.spawnSync([process.execPath, join(import.meta.dir, "embedded-script-build.ts")], {
    cwd: dirname(process.execPath),
    env: { PATH: process.env.PATH },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  if (!build.success)
    throw new Error(
      "Cannot compile embedded verification scripts: " +
        (build.stderr.toString().trim() || build.signalCode || "exit " + build.exitCode),
    );
  const result = JSON.parse(build.stdout.toString()) as VerificationScripts | null;
  if (
    !result ||
    typeof result.verificationGroupSource !== "string" ||
    typeof result.verificationSupervisorSource !== "string" ||
    typeof result.failureParserSource !== "string"
  )
    throw new Error("Expected compiled verification script sources");
  scripts = result;
  return scripts;
}

/** Return the program executed by the supervisor to lead the verification process group. */
export function verificationGroupSource(): string {
  return loadScripts().verificationGroupSource;
}

/** Return the program that supervises verification and writes the redacted log. */
export function verificationSupervisorSource(): string {
  return loadScripts().verificationSupervisorSource;
}

/** Return the bounded program that runs a configured failure parser. */
export function failureParserSource(): string {
  return loadScripts().failureParserSource;
}
