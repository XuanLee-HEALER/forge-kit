import { expect } from "bun:test";
import { join } from "node:path";
import type { Ledger } from "../../src/ledger/store";
import type { startUiServer } from "../../src/ui/http/server";
import type { httpFixture } from "./http-fixture";

type Frame = { id: string; event: string; data: Record<string, unknown>; raw: string };
const positiveWaitMs = 8000;

/** Collect real SSE frames in wire order with separate deadlines for connecting and each frame wait. */
export async function subscribe(
  server: ReturnType<typeof startUiServer>,
  id: string | null,
  lastId?: string,
  taskId?: string,
  timeoutMs = positiveWaitMs,
) {
  const controller = new AbortController();
  const expiry = setTimeout(() => controller.abort(), timeoutMs);
  const query = new URLSearchParams();
  if (id !== null) query.set("instance", id);
  if (taskId !== undefined) query.set("task", taskId);
  const response = await fetch(`http://127.0.0.1:${server.port}/api/events?${query}`, {
    signal: controller.signal,
    headers: lastId === undefined ? {} : { "Last-Event-ID": lastId },
    proxy: "",
  }).finally(() => clearTimeout(expiry));
  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).toMatch(/^text\/event-stream/);
  const reader = response.body!.getReader();
  const frames: Frame[] = [];
  const decoder = new TextDecoder();
  let buffered = "";
  let cursor = 0;
  let streamError: { error: unknown } | undefined;
  const ended = (async () => {
    try {
      for (;;) {
        const next = await reader.read();
        if (next.done) break;
        buffered += decoder.decode(next.value, { stream: true });
        let delimiter = buffered.indexOf("\n\n");
        while (delimiter !== -1) {
          const raw = buffered.slice(0, delimiter);
          buffered = buffered.slice(delimiter + 2);
          const fields = new Map(
            raw.split("\n").map((line) => {
              const separator = line.indexOf(": ");
              return [line.slice(0, separator), line.slice(separator + 2)];
            }),
          );
          const data = fields.get("data");
          if (data)
            frames.push({ id: fields.get("id")!, event: fields.get("event")!, data: JSON.parse(data), raw });
          delimiter = buffered.indexOf("\n\n");
        }
      }
    } catch (error) {
      if (!controller.signal.aborted) streamError = { error };
    } finally {
      reader.releaseLock();
    }
  })();

  return {
    frames,
    ended,
    async next(
      topic: string,
      predicate: (data: Frame["data"]) => boolean = () => true,
      timeoutMs = positiveWaitMs,
    ) {
      const start = Date.now();
      while (Date.now() - start < timeoutMs && !streamError) {
        while (cursor < frames.length) {
          const frame = frames[cursor++];
          if (frame.event === topic && predicate(frame.data)) {
            expect(frame.id).toBeTruthy();
            return frame;
          }
        }
        await Bun.sleep(15);
      }
      if (streamError) throw streamError.error;
      throw new Error(
        `Timed out waiting for ${id} ${topic}. Received topics: ${frames.map(({ event }) => event).join(", ")}`,
      );
    },
    async close() {
      controller.abort();
      await ended;
    },
  };
}

/** Use a separate Bun process like a Forge CLI writer while retaining explicit fixture inputs. */
export function externalWriter(
  f: Pick<ReturnType<typeof httpFixture>, "env">,
  path: string,
  script: string,
  args: string[] = [],
) {
  const source = join(import.meta.dir, "../../src/ledger/store.ts");
  const child = Bun.spawnSync(
    [
      process.execPath,
      "-e",
      `import { Ledger } from ${JSON.stringify(source)};
const ledger = new Ledger(process.argv[1]);
const args = process.argv.slice(2);
try { ${script} } finally { ledger.closeDb(); }`,
      path,
      ...args,
    ],
    { cwd: path, env: f.env, timeout: positiveWaitMs },
  );
  expect(child.exitCode, child.stderr.toString()).toBe(0);
}

type ApprovalFixture = {
  kind: "runbook" | "blocker" | "fast_track" | "release";
  id: string;
  taskId: string;
  status: string;
};

/** Seed independently mutable approval rows with a valid SQLite schema and no synthetic ledger events. */
export function seedApproval(ledger: Ledger, item: ApprovalFixture, revision: string) {
  const { kind, id, taskId, status } = item;
  switch (kind) {
    case "runbook":
      ledger.db
        .query(`INSERT INTO runbooks(runbook_id,task_id,title,status,actions_json,actions_hash,created_at)
        VALUES (?,?,?,?,'{}','fixture',?)`)
        .run(id, taskId, id, status, revision);
      break;
    case "blocker":
      ledger.db
        .query(`INSERT INTO task_blockers(task_id,blocker_id,status,summary,opened_at)
        VALUES (?,?,?,?,?)`)
        .run(taskId, id, status, id, revision);
      break;
    case "fast_track":
      ledger.db
        .query(`INSERT INTO fast_track_envelopes(
        envelope_id,task_id,status,target_endpoint,allowed_repos_json,allowed_path_globs_json,
        spec_hashes_json,freeze_seq,base_shas_json,policy_hash,scope_hash,ttl_minutes,created_at,updated_at
        ) VALUES (?,?,?,'pr','[]','[]','{}',1,'{}','fixture','fixture',10,?,?)`)
        .run(id, taskId, status, revision, revision);
      break;
    case "release":
      ledger.db
        .query(`INSERT INTO releases(release_id,title,status,sql_files_json,created_at,updated_at)
        VALUES (?,?,?,'[]',?,?)`)
        .run(id, id, status, revision, revision);
      break;
  }
}
