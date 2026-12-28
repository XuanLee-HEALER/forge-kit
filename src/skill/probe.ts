import { requireThat } from "./metadata";
import type { Subprocess } from "bun";
export async function probeCodex(
  checkSignal: () => void = () => {},
  onChild: (child: Subprocess | undefined) => void = () => {},
) {
  const codex = Bun.which("codex");
  requireThat(codex, "Codex executable not found on PATH");
  checkSignal();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let child: Subprocess<"ignore", "pipe", "ignore"> | undefined;
  try {
    child = Bun.spawn([codex, "--version"], { stdout: "pipe", stderr: "ignore" });
    onChild(child);
    reader = child.stdout.getReader();
    const versionOutput = async () => {
      let output = "";
      const decoder = new TextDecoder();
      for (;;) {
        const { done, value } = await reader!.read();
        if (done) return output + decoder.decode();
        output += decoder.decode(value, { stream: true });
        requireThat(output.length <= 8192, "Codex --version returned excessive output");
      }
    };
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        child?.kill("SIGKILL");
        reject(new Error("Codex --version timed out"));
      }, 10000);
    });
    const exited = child.exited.then((code) => {
      checkSignal();
      return code;
    });
    const [output, code] = await Promise.race([Promise.all([versionOutput(), exited]), deadline]);
    checkSignal();
    requireThat(code === 0, `Codex --version failed (exit ${code})`);
    requireThat(
      /^(?:(?:codex(?:-cli)?)\s+)?v?(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.test(
        output.trim(),
      ),
      "Codex --version returned no valid version",
    );
  } finally {
    clearTimeout(timer);
    try {
      if (child && child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      if (reader) await reader.cancel().catch(() => {});
      if (child) await child.exited;
    } finally {
      onChild(undefined);
    }
  }
}
