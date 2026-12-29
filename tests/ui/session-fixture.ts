import { expect } from "bun:test";
import { join } from "node:path";
import { appendEventInTx } from "../../src/ledger/base/transactions";
import type { Ledger } from "../../src/ledger/store";
import { message, row, timestamp } from "../helpers/audit-cli";
import { httpFixture, taskPath, writeFixtureFile } from "./http-fixture";
import type { ArtifactProbe, FileProbe } from "./session-fixture-probe";

export { message, row, timestamp };

type RecordLine = ReturnType<typeof row> | string;
type SessionOptions = {
  alias?: string;
  archived?: boolean;
  directory?: string;
  file?: string;
  parent?: string;
  role?: string;
  start?: number;
};

export const sessionListPath = (instance: string, taskId: string) => `${taskPath(instance, taskId)}/sessions`;

export const transcriptPath = (
  instance: string,
  taskId: string,
  sessionId: string,
  params: Record<string, string> = {},
) => {
  const query = new URLSearchParams(params).toString();
  return `${sessionListPath(instance, taskId)}/${encodeURIComponent(sessionId)}/transcript${query ? "?" + query : ""}`;
};

export const encodeRecord = (record: RecordLine) =>
  (typeof record === "string" ? record : JSON.stringify(record)) + "\n";

export function rolloutBody(id: string, records: RecordLine[], options: SessionOptions = {}) {
  const meta = row(options.start ?? 0, "session_meta", {
    id,
    session_id: options.alias ?? id,
    timestamp: timestamp(options.start ?? 0),
    parent_thread_id: options.parent,
    agent_role: options.role,
    source: options.parent ? { subagent: { thread_spawn: { parent_thread_id: options.parent } } } : "cli",
  });
  return [meta, ...records].map(encodeRecord).join("");
}

export const turn = (at: number, id: string, kind: "task_started" | "task_complete" | "turn_aborted") =>
  row(at, "event_msg", { type: kind, turn_id: id });

export const toolCall = (at: number, id: string, args = "{}") =>
  row(at, "response_item", { type: "function_call", call_id: id, name: "shell", arguments: args });

export const toolOutput = (at: number, id: string, output: string, failed = false) =>
  row(at, "response_item", { type: "function_call_output", call_id: id, output, failed, is_error: failed });

export type SessionNode = {
  session_id: string;
  parent_session_id: string | null;
  role: string;
  model: string | null;
  effort: string | null;
  status: string;
  started_at: string | null;
  ended_at: string | null;
  duration_ms: number | null;
  turns: number | null;
  tool_calls: number | null;
  encrypted_count: number | null;
  usage: {
    uncached_input_tokens: number | null;
    cached_input_tokens: number | null;
    output_tokens: number | null;
    total_tokens: number | null;
    cache_hit_rate: number | null;
  };
  transcript_available: boolean | null;
};

export type SessionList = { task_id: string; source: string; sessions: SessionNode[]; warnings: string[] };
export type Entry = {
  line?: number;
  ordinal?: number;
  turn_index?: number | null;
  reasoning_count?: number;
  ts: string | null;
  type?: string;
  kind?: string;
  text?: string;
  markdown?: unknown;
  tool_name?: string;
  arguments?: unknown;
  output?: unknown;
  failed?: boolean;
  truncated?: boolean;
  payload?: unknown;
};
export type Transcript = {
  items: Entry[];
  next_cursor: string | null;
  total_encrypted?: number;
  warnings?: string[];
};

export function taskWithSession(
  ledger: Ledger,
  id: string,
  options: { session?: string; start?: number; end?: number; status?: string } = {},
) {
  ledger.openTask({
    task_id: id,
    title: id,
    endpoint: "local",
    depth: "targeted",
    session_id: options.session ?? null,
  });
  ledger.db
    .query("UPDATE tasks SET created_at=?, closed_at=?, status=? WHERE task_id=?")
    .run(
      timestamp(options.start ?? -10),
      options.end === undefined ? null : timestamp(options.end),
      options.status ?? "OPEN",
      id,
    );
}

export function eventAnchor(ledger: Ledger, taskId: string, session: string, reviewRole?: string) {
  appendEventInTx(ledger.db, {
    task_id: taskId,
    event_type: reviewRole ? "EVIDENCE_CAPTURED" : "DECISION_RECORDED",
    actor: reviewRole ? "subagent" : "user",
    session_id: reviewRole ? null : session,
    payload: reviewRole
      ? {
          kind: "review",
          source: "subagent",
          meta: { session_id: session, role: reviewRole, report_sha256: "fixture" },
        }
      : { key: "fixture", summary: "fixture" },
    ts: timestamp(0),
  });
}

/** Assert security markers without printing response data when a check fails. */
export function noMarkers(text: string, markers: string[]) {
  for (const [index, marker] of markers.entries()) {
    expect(text.includes(marker), `marker ${index} leaked`).toBe(false);
  }
}

/** Start the real M1 server entry in a new process so homedir and Codex roots are isolated at startup. */
export function sessionFixture() {
  const f = httpFixture();
  const sessions = join(f.root, "override", "sessions");
  const codexHome = join(f.root, "codex-home");
  const children: { stop(): Promise<string> }[] = [];
  async function start(
    selection: "override" | "codexHome" | "default" = "override",
    artifact?: ArtifactProbe,
    markdownProbe = false,
  ) {
    const env: Record<string, string> = { ...f.env, HOME: join(f.root, "home") };
    if (markdownProbe) env.FORGE_FIXTURE_MARKDOWN_PROBE = "1";
    if (selection !== "default") env.CODEX_HOME = codexHome;
    if (selection === "override") env.FORGE_CODEX_SESSIONS_DIR = sessions;
    const { promise, resolve, reject } = Promise.withResolvers<number>();
    let resolveProbe: ((probe: FileProbe) => void) | undefined;
    const child = Bun.spawn(
      [
        process.execPath,
        join(import.meta.dir, "session-fixture-server.ts"),
        f.root,
        f.registryPath,
        f.staticRoot,
        ...(artifact ? [JSON.stringify(artifact)] : []),
      ],
      {
        cwd: f.root,
        env,
        stdout: "pipe",
        stderr: "pipe",
        ipc(message) {
          if (typeof message === "number") resolve(message);
          else if (resolveProbe) resolveProbe(message as FileProbe);
        },
      },
    );
    const stdout = new Response(child.stdout).text();
    const stderr = new Response(child.stderr).text();
    const startup = setTimeout(() => reject(new Error("Isolated UI server startup timed out")), 3500);
    void child.exited.then(() => reject(new Error("Isolated UI server exited before startup")));
    const stop = async () => {
      if (child.exitCode === null) {
        child.send("stop");
        const fallback = setTimeout(() => child.kill(), 1000);
        try {
          await child.exited;
        } finally {
          clearTimeout(fallback);
        }
      }
      return (await stdout) + (await stderr);
    };
    children.push({ stop });
    const port = await promise.finally(() => clearTimeout(startup));
    async function probe(message: "probe" | "probeArtifactReader" = "probe") {
      const { promise, resolve, reject } = Promise.withResolvers<FileProbe>();
      resolveProbe = resolve;
      const expiry = setTimeout(() => reject(new Error("Timed out reading fixture I/O probe")), 3500);
      child.send(message);
      return promise.finally(() => {
        clearTimeout(expiry);
        resolveProbe = undefined;
      });
    }
    return { port, stop, probe };
  }

  function rollout(id: string, records: RecordLine[], options: SessionOptions = {}) {
    const directory =
      options.directory ?? (options.archived ? join(f.root, "override", "archived_sessions") : sessions);
    const path = join(
      directory,
      options.file ?? `${options.archived ? "" : "2026/01/01/"}rollout-${id}.jsonl`,
    );
    writeFixtureFile(path, rolloutBody(id, records, options));
    return path;
  }

  function summary(instanceRoot: string, id: string, value: unknown, malformed = false) {
    const path = join(instanceRoot, ".workbench/audit", id, "summary.json");
    writeFixtureFile(path, malformed ? String(value) : JSON.stringify(value));
    return path;
  }

  // The M1 HTTP and SSE clients only read the listening port from the server handle.
  type ServerAddress = Parameters<typeof f.exchange>[0];
  const address = (server: { port: number }) => server as ServerAddress;
  async function json<T>(server: { port: number }, path: string, status = 200): Promise<T> {
    const result = await f.exchange(address(server), path);
    const safeCode = result.status !== status && /"code":"([a-z_]+)"/.exec(result.body)?.[1];
    expect(result.status, `status for ${path.split("?")[0]}${safeCode ? " (" + safeCode + ")" : ""}`).toBe(
      status,
    );
    expect(result.headers["content-type"]).toMatch(/^application\/json/);
    return JSON.parse(result.body);
  }

  return {
    ...f,
    start,
    sessions,
    codexHome,
    defaultCodexHome: join(f.root, "home", ".codex"),
    rollout,
    summary,
    address,
    json,
    exchange: (server: { port: number }, path: string, options?: Parameters<typeof f.exchange>[2]) =>
      f.exchange(address(server), path, options),
    async close() {
      try {
        await Promise.all(children.map((child) => child.stop()));
      } finally {
        await f.close();
      }
    },
  };
}
