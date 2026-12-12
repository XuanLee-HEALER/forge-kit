import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { adminFixture } from "../ui/admin-fixture";
import { httpFixture, openTask, taskPath, writeFixtureFile } from "../ui/http-fixture";

const previewLimit = 256 * 1024;
const visible = "Visible review sample";
const visibleTail = "Review sample complete";
const inputs = [
  ["compact Authorization assignment", "fixtureAuthCompact", "Authorization=Bearer fixtureAuthCompact"],
  ["spaced Authorization assignment", "fixtureAuthSpaced", "Authorization = Bearer fixtureAuthSpaced"],
  ["Basic Authorization assignment", "fixtureAuthAssignment", "Authorization=Basic fixtureAuthAssignment"],
  ["folded Bearer header", "fixtureAuthBearer", "Authorization: Bearer\n  fixtureAuthBearer"],
  ["unindented Bearer header", "fixtureAuthUnindented", "Authorization: Bearer\nfixtureAuthUnindented"],
  ["folded Basic header", "fixtureAuthBasic", "Authorization: Basic\r\n  fixtureAuthBasic"],
  ["Cookie header", "fixtureCookie", "Cookie: sid=fixtureCookieId; csrf=fixtureCookieCsrf; theme=dark"],
  ["Set-Cookie header", "fixtureSetCookie", "Set-Cookie: sid=fixtureSetCookie; Path=/"],
  ["folded Cookie header", "fixtureCookieFolded", "Cookie:\n  sid=fixtureCookieFolded"],
  [
    "literal YAML block",
    "fixtureYamlLiteral",
    "password: |\n  fixtureYamlLiteral\n  fixtureYamlLiteralSecond",
  ],
  ["folded YAML block", "fixtureYamlFolded", "token: >-\r\n  fixtureYamlFolded\r\n  fixtureYamlFoldedSecond"],
  ["quoted YAML block", "fixtureYamlQuoted", 'entry:\n  "password": |\n    fixtureYamlQuoted'],
  ["spaced password assignment", "fixturePassword", 'password = "fixturePassword"'],
  ["JSON Cookie field", "fixtureCookieJson", '{"cookie":"sid=fixtureCookieJson"}'],
  ["JSON numeric field", "3141592653589", '{"password":3141592653589}'],
  ["JSON array field", "fixtureArray", '{"token":["fixtureArray",{"nested":["fixtureArraySecond"]}]}'],
  [
    "nested JSON log",
    "fixtureNested",
    JSON.stringify({
      records: [{ message: "Authorization=Bearer fixtureNestedAuth\nCookie:\n  sid=fixtureNestedCookie" }],
    }),
  ],
] as const;

function expectHidden(body: string, sentinel: string, label: string) {
  // Keep fixture contents out of diagnostics when a regression exposes them.
  expect(body.toLowerCase().includes(sentinel.toLowerCase()), label).toBe(false);
}

function withContext(input: string) {
  return `${visible}\n${input}\n${visibleTail}\n`;
}

test("task run previews hide authorization, cookies and structured secrets", async () => {
  const f = httpFixture();
  try {
    const a = f.workspace("alpha");
    const { task } = openTask(a.ledger!, "privacy-fixture");
    const run = join(a.path, ".workbench/runs", task.task_id);
    f.registry();
    const server = f.start();
    const artifact = taskPath("alpha", task.task_id) + "/artifact?scope=run&path=";

    for (const [index, [label, sentinel, input]] of inputs.entries()) {
      const filename = `sample-${index}.txt`;
      const body = withContext(input);
      const file = join(run, filename);
      writeFixtureFile(file, body);
      const response = await f.exchange(server, artifact + filename);
      expect(response.status, label).toBe(200);
      expectHidden(response.body, sentinel, label);
      const content = JSON.parse(response.body);
      expect(content.truncated, label).toBe(false);
      expect(typeof content.text, label).toBe("string");
      expect(content.text.includes(visible) && content.text.includes(visibleTail), label).toBe(true);
      expect(readFileSync(file, "utf8") === body, label).toBe(true);
    }
  } finally {
    await f.close();
  }
});

test("raw task events hide authorization, cookies and structured secrets", async () => {
  const f = httpFixture();
  try {
    const a = f.workspace("alpha");
    const { task } = openTask(a.ledger!, "privacy-fixture");
    const recorded = inputs.map(([label, , input]) =>
      a.ledger!.recordDecision({ task_id: task.task_id, key: label, summary: withContext(input) }),
    );
    f.registry();
    const response = await f.exchange(f.start(), taskPath("alpha", task.task_id) + "/events");
    expect(response.status).toBe(200);
    const { events } = JSON.parse(response.body) as {
      events: { seq: number; payload: { summary?: string } }[];
    };
    const stored = a.ledger!.getTaskEvents(task.task_id);
    for (const [index, [label, sentinel, input]] of inputs.entries()) {
      expectHidden(response.body, sentinel, label);
      const summary = events.find(({ seq }) => seq === recorded[index].seq)?.payload.summary;
      expect(summary?.includes(visible) && summary.includes(visibleTail), label).toBe(true);
      const event = stored.find(({ seq }) => seq === recorded[index].seq);
      expect(JSON.parse(event!.payload_json).summary === withContext(input), label).toBe(true);
    }
  } finally {
    await f.close();
  }
});

test("truncated previews hide complete and partial lines of multi-line secrets", async () => {
  const f = httpFixture();
  try {
    const a = f.workspace("alpha");
    const { task } = openTask(a.ledger!, "privacy-fixture");
    const run = join(a.path, ".workbench/runs", task.task_id);
    f.registry();
    const server = f.start();
    const artifact = taskPath("alpha", task.task_id) + "/artifact?scope=run&path=";
    const yamlPrefix = `${visible}\npadding: `;
    const jsonPrefix = `{"note":"${visible}","padding":"`;
    const cases = [
      ["folded auth", "fixtureCutAuth", yamlPrefix, "\nAuthorization: Bearer\n  fixtureCutAuth", "\n"],
      [
        "YAML block",
        "fixtureCutYaml",
        yamlPrefix,
        "\npassword: |\n  fixtureCutYamlFirst\n  fixtureCutYamlSecond",
        "\n",
      ],
      [
        "JSON array",
        "fixtureCutArray",
        jsonPrefix,
        '",\n"token": [\n  "fixtureCutArrayFirst",\n  "fixtureCutArraySecond',
        '"]}\n',
      ],
    ] as const;
    for (const [index, [label, sentinel, prefix, lines, suffix]] of cases.entries()) {
      const filename = `oversized-${index}.txt`;
      const file = join(run, filename);
      const padding = "a".repeat(previewLimit - prefix.length - lines.length);
      const body = prefix + padding + lines + "b".repeat(200) + suffix;
      writeFixtureFile(file, body);
      const response = await f.exchange(server, artifact + filename);
      expect(response.status, label).toBe(200);
      expectHidden(response.body, sentinel, label);
      const result = JSON.parse(response.body);
      expect(result.truncated, label).toBe(true);
      expect(result.text, label).toContain(visible);
      expect(Buffer.byteLength(result.text), label).toBeLessThanOrEqual(previewLimit);
      expect(readFileSync(file, "utf8") === body, label).toBe(true);
    }
  } finally {
    await f.close();
  }
});

test("registration assigns a safe, deterministic ID when normalizing a name", () => {
  const f = adminFixture();
  try {
    const plain = f.workspace("plain", "Routine Workspace");
    const special = f.workspace("special", "SK International Projects");
    const register = (root: string) => f.ok(["ui", "register", root]);
    const list = () => JSON.parse(f.ok(["ui", "list", "--json"])).instances;

    register(plain);
    register(special);
    const [original, assigned] = f.read().instances;
    expect(assigned.id).toMatch(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);
    expect(assigned.id).not.toBe("sk-international-projects");
    expect(list()).toEqual([
      expect.objectContaining({ id: original.id, root: plain, online: true }),
      expect.objectContaining({ id: assigned.id, root: special, online: true }),
    ]);

    f.workspace("plain", "Renamed Workspace");
    register(plain);
    register(special);
    expect(list()).toEqual([
      expect.objectContaining({ id: original.id, root: plain, name: "Renamed Workspace" }),
      expect.objectContaining({ id: assigned.id, root: special }),
    ]);
    expect(f.read().instances[1].registered_at).toBe(assigned.registered_at);

    f.ok(["ui", "unregister", special]);
    expect(list()).toHaveLength(1);
    register(special);
    expect(list()).toEqual([
      expect.objectContaining({ id: original.id, root: plain }),
      expect.objectContaining({ id: assigned.id, root: special }),
    ]);
  } finally {
    f.cleanup();
  }
});

test("registration keeps a matching slug safe after adding its path suffix", () => {
  const f = adminFixture();
  try {
    const name = "SK abcdefghijkl";
    const first = f.workspace("first", name);
    const second = f.workspace("second", name);
    const slug = "sk-abcdefghijkl";
    const unsafeId = slug + "-" + createHash("sha256").update(second).digest("hex").slice(0, 4);
    f.ok(["ui", "register", first]);
    f.ok(["ui", "register", second]);
    const [, assigned] = f.read().instances;
    expect(assigned.id).toMatch(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);
    expect(assigned.id).not.toBe(unsafeId);
    const list = () => JSON.parse(f.ok(["ui", "list", "--json"])).instances;
    const expected = [
      expect.objectContaining({ id: slug, root: first }),
      expect.objectContaining({ id: assigned.id, root: second }),
    ];
    expect(list()).toEqual(expected);
    f.ok(["ui", "register", second]);
    expect(list()).toEqual(expected);
    expect(f.read().instances[1].registered_at).toBe(assigned.registered_at);
  } finally {
    f.cleanup();
  }
});

test("registration preserves registry bytes when a rename makes the existing ID unsafe", () => {
  const f = adminFixture();
  try {
    const root = f.workspace("rename", "API TOKEN fixtureRename");
    f.ok(["ui", "register", root]);
    const id = "api-token-fixturerename";
    expect(f.read().instances[0].id).toBe(id);
    const before = readFileSync(f.registry, "utf8");
    f.workspace("rename", "API_TOKEN=fixtureRename");
    const failed = f.run(["ui", "register", root]);
    expect(failed.code).not.toBe(0);
    expect(failed.err.length).toBeGreaterThan(0);
    expectHidden(failed.out + failed.err, "fixtureRename", "registration refusal");
    expect(readFileSync(f.registry, "utf8") === before).toBe(true);
    const listed = JSON.parse(f.ok(["ui", "list", "--json"]));
    expect(listed.instances).toEqual([
      expect.objectContaining({ id, root, name: "API TOKEN fixtureRename" }),
    ]);
  } finally {
    f.cleanup();
  }
});
