import { expect, test } from "bun:test";
import {
  message,
  noMarkers,
  row,
  sessionFixture,
  taskWithSession,
  timestamp,
  transcriptPath,
  type Transcript,
  turn,
} from "./session-fixture";

test("S03 reasoning stays within its authorized interval across an empty exclusion window", async () => {
  const fixture = sessionFixture();
  try {
    const workspace = fixture.workspace("alpha");
    const session = "sparse-shared-session";
    const task = "sparse-primary";
    for (const [taskId, start, end] of [
      [task, 1, 20],
      ["sparse-competing", 5, 7],
    ] as const) {
      taskWithSession(workspace.ledger!, taskId, { session, start, end, status: "CLOSED" });
      fixture.summary(workspace.path, taskId, {
        task_id: taskId,
        status: "CLOSED",
        shared_session: true,
        sessions: [{ session_id: session, role: "main", started_at: timestamp(0), ended_at: timestamp(20) }],
      });
    }
    const cipher = "SPARSE_ENCRYPTED_FIXTURE";
    const reasoning = (at: number) =>
      row(at, "response_item", { type: "reasoning", encrypted_content: cipher });
    fixture.rollout(session, [
      turn(1, "sparse-turn", "task_started"),
      reasoning(2),
      message(3, "assistant", "Before the gap"),
      reasoning(4),
      // The competing task overlaps from seconds 5 through 7, with no source lines in that window.
      message(8, "assistant", "After the gap"),
      reasoning(9),
      message(10, "assistant", "Within the new interval"),
    ]);
    fixture.registry();
    const server = await fixture.start();
    const page = await fixture.json<Transcript>(server, transcriptPath("alpha", task, session));
    expect(page.next_cursor).toBeNull();
    expect(page.total_encrypted).toBe(3);
    const results = page.items.filter(({ kind }) => kind === "agent_message");
    expect(
      results.map(({ line, turn_index, text, reasoning_count }) => [line, turn_index, text, reasoning_count]),
    ).toEqual([
      [4, 1, "Before the gap", 1],
      [6, 1, "After the gap", undefined],
      [8, 1, "Within the new interval", 1],
    ]);
    expect(results[1]).not.toHaveProperty("reasoning_count");
    noMarkers(JSON.stringify(page), [cipher]);
  } finally {
    await fixture.close();
  }
});
