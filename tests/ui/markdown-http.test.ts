import { expect, test } from "bun:test";
import { readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { embeddingMarker } from "./browser-content";
import { taskPath, writeFixtureFile } from "./http-fixture";
import {
  blockedTargets,
  fullMarkdown,
  markdownSecret,
  markdownTail,
  oversizedProjection,
  parserFailureText,
} from "./markdown-fixture";
import {
  message,
  row,
  sessionFixture,
  taskWithSession,
  toolCall,
  transcriptPath,
  type Transcript,
  turn,
} from "./session-fixture";

type Preview = { scope: string; path: string; text: string; truncated: boolean; markdown?: unknown };
const task = "markdown-task";
const session = "markdown-session";
const artifact = (path: string) => taskPath("alpha", task) + "/artifact?scope=run&path=" + path;
const transcript = (params: Record<string, string> = {}) => transcriptPath("alpha", task, session, params);

function expectStructure(tree: unknown) {
  expect(tree).toBeInstanceOf(Array);
  const nodes = tree as unknown[];
  expect(nodes.slice(0, 6)).toEqual(
    Array.from({ length: 6 }, (_, i) => ["h", i + 1, [`Fixture heading ${i + 1}`]]),
  );
  const json = JSON.stringify(nodes);
  expect(nodes.map((node) => (Array.isArray(node) ? node[0] : "text")).slice(6, 13)).toEqual([
    "p",
    "blockquote",
    "hr",
    "pre",
    "ol",
    "ul",
    "table",
  ]);
  for (const part of [
    '["em",["emphasis"]]',
    '["strong",["strong"]]',
    '["del",["deleted"]]',
    '["code","inline code"]',
    '["br"]',
    '["ol",7,',
    '["ul",[["li",null,',
    '["li",true,',
    '["li",false,',
    '["thead",[["tr",[["th","left",["Left"]],["th","center",["Center"]],["th","right",["Right"]]',
    '["tbody",[["tr",[["td","left",',
    '["td","center",["Center cell"]]',
    '["td","right",["Right cell"]]',
    '["a","#fixture",["fragment"]]',
    '["a","http://example.test/",["HTTP"]]',
    '["a","https://example.test/a%20b",["Space"]]',
    '["a","mailto:fixture@localhost",["Mail"]]',
    '["a","https://example.test/reference",["decoded word"]]',
    '["a","http://www.example.test/",["www.example.test"]]',
    "Direct alt",
    "Reference alt",
    "<script",
  ])
    expect(json).toContain(part);
  expect(json).not.toContain(embeddingMarker);
  expect(json).not.toContain(markdownSecret);
  for (const [index, target] of blockedTargets.entries()) {
    expect(json).toContain(`rejected ${index}`);
    if (target !== "www.example.test") expect(json).not.toContain(target);
    expect(json).not.toMatch(new RegExp(`\\["a","[^"]+","?\\["rejected ${index}"\\]\\]`));
  }
}

test("M1–M5 project permitted Markdown routes from the exact final visible text", async () => {
  const f = sessionFixture();
  try {
    const a = f.workspace("alpha");
    taskWithSession(a.ledger!, task, { session });
    taskWithSession(a.ledger!, "other-task", { session: "other-session" });
    const run = join(a.path, ".workbench/runs", task);
    const truncated = fullMarkdown + "full line\n".repeat(27000) + markdownTail;
    const clippedAgent = fullMarkdown + "z".repeat(10000) + markdownTail;
    const source = f.rollout(session, [
      turn(1, "markdown-turn", "task_started"),
      message(2, "user", fullMarkdown),
      message(3, "assistant", fullMarkdown),
      toolCall(4, "tool"),
      row(5, "response_item", { type: "reasoning", encrypted_content: "FIXTURE_ENCRYPTED_MARKDOWN" }),
      message(6, "assistant", parserFailureText),
      message(7, "assistant", oversizedProjection),
      message(8, "assistant", clippedAgent),
      message(9, "assistant", "**Recovery sentinel**"),
    ]);
    f.rollout("other-session", [message(1, "assistant", "**Other task**")]);
    const files = [
      ["guide.md", fullMarkdown],
      ["guide.MARKDOWN", fullMarkdown],
      ["guide.txt", fullMarkdown],
      ["blank.md", ""],
      ["truncated.md", truncated],
      ["truncated.txt", truncated],
      ["failed.md", parserFailureText],
    ] as const;
    for (const [name, text] of files) writeFixtureFile(join(run, name), text);
    writeFixtureFile(join(run, "binary.md"), Uint8Array.of(0, 255, 218));
    const before = [source, ...files.map(([name]) => join(run, name)), a.dbPath].map(
      (path) => [path, readFileSync(path)] as const,
    );
    const failure = join(f.root, "fail-markdown-parser");
    writeFileSync(failure, "");
    f.registry();
    const server = await f.start("override", undefined, true);
    const read = (name: string) => f.json<Preview>(server, artifact(name));
    const plain = await read("guide.txt");
    expect(plain).not.toHaveProperty("markdown");
    expect(plain.text).not.toContain(markdownSecret);
    for (const name of ["guide.md", "guide.MARKDOWN"]) {
      const { markdown, ...same } = await read(name);
      expect(same).toEqual({ ...plain, path: name });
      expectStructure(markdown);
    }
    expect(await read("blank.md")).toMatchObject({ text: "", markdown: [] });
    const truncatedPlain = await read("truncated.txt");
    const truncatedMd = await read("truncated.md");
    expect(truncatedMd).toMatchObject({ text: truncatedPlain.text, truncated: true });
    expect(truncatedMd.text).not.toContain(markdownTail);
    expect(JSON.stringify(truncatedMd)).not.toContain(markdownSecret);
    expect(await read("failed.md")).toMatchObject({ text: parserFailureText });
    expect(await read("failed.md")).not.toHaveProperty("markdown");
    for (const [route, status] of [
      [artifact("missing.md"), 404],
      [artifact("binary.md"), 400],
      [artifact("../outside.md"), 403],
      [transcriptPath("alpha", task, "other-session"), 404],
    ] as const) {
      const result = await f.exchange(server, route);
      expect(result.status, route).toBe(status);
      expect(result.body).not.toContain('"markdown":');
    }
    writeFixtureFile(join(run, "missing.md"), "**Found on retry**");
    expect((await read("missing.md")).markdown).toEqual([["p", [["strong", ["Found on retry"]]]]]);

    const structured = await f.json<Transcript>(server, transcript());
    const raw = await f.json<Transcript>(server, transcript({ view: "raw" }));
    expect(raw.items.every((item) => !Object.hasOwn(item, "markdown"))).toBe(true);
    const [user, agent] = structured.items.filter(
      ({ kind }) => kind === "user_message" || kind === "agent_message",
    );
    expect(user.text).toBe(plain.text);
    expect(agent.text).toBe(user.text);
    expectStructure(agent.markdown);
    for (const item of structured.items.filter(({ kind }) => kind !== "agent_message")) {
      expect(item).not.toHaveProperty("markdown");
    }
    expect((await f.json<Transcript>(server, transcript({ q: "decoded word" }))).items).toEqual([]);
    expect(
      (await f.json<Transcript>(server, transcript({ q: "Fixture heading 1", kind: "messages" }))).items.map(
        ({ kind }) => kind,
      ),
    ).toEqual(["user_message", "agent_message", "agent_message"]);
    const failed = structured.items.find(({ text }) => text === parserFailureText)!;
    expect(failed).toBeDefined();
    expect(failed).not.toHaveProperty("markdown");
    const oversized = structured.items.find(({ text }) => text === oversizedProjection)!;
    expect(oversized).toBeDefined();
    expect(oversized).not.toHaveProperty("markdown");
    const clipped = structured.items.find(({ kind, truncated }) => kind === "agent_message" && truncated)!;
    expect(clipped.text?.startsWith(plain.text)).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(clipped.text))).toBe(8192);
    expect(JSON.stringify(clipped)).not.toContain(markdownTail);
    const sentinel = structured.items.find(({ text }) => text === "**Recovery sentinel**")!;
    expect(sentinel.markdown).toEqual([["p", [["strong", ["Recovery sentinel"]]]]]);

    const parserInputs = readFileSync(join(f.root, "markdown-parser-inputs.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as string);
    expect(parserInputs.filter((text) => text === plain.text).length).toBeGreaterThanOrEqual(3);
    for (const text of [truncatedPlain.text, parserFailureText, oversizedProjection, clipped.text]) {
      expect(parserInputs).toContain(text!);
    }
    expect(parserInputs.every((text) => !text.includes(markdownSecret) && !text.includes(markdownTail))).toBe(
      true,
    );
    unlinkSync(failure);
    expect((await read("failed.md")).markdown).toEqual([
      ["h", 1, ["FIXTURE_PARSER_FAILURE"]],
      ["p", [["strong", ["same visible text"]]]],
    ]);
    const retried = await f.json<Transcript>(server, transcript());
    expect(retried.items.find(({ text }) => text === parserFailureText)?.markdown).toBeInstanceOf(Array);
    for (const [path, bytes] of before) expect(readFileSync(path)).toEqual(bytes);
  } finally {
    await f.close();
  }
});
