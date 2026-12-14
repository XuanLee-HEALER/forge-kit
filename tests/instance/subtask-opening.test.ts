import { expect, test } from "bun:test";
import { sandbox } from "../helpers/sandbox";

test("S03 installed child workflow selects verification depth before opening the ledger", () => {
  const s = sandbox();
  try {
    s.fresh();
    const shown = JSON.parse(s.ok([s.forge, "instance", "show", "skill", "subtask", "--json"]));
    expect(shown).toMatchObject({ id: "subtask", source: "core" });
    const body: string = shown.value.body;
    const command = body.match(/`forge ledger open [^`]+`/);
    expect(command?.[0]).toContain("--depth <targeted|full>");
    const beforeOpen = body.slice(0, command?.index);
    expect(beforeOpen).toMatch(/轻量模式[^。]*`--depth targeted`[^。]*`scope\.md`/);
    expect(beforeOpen).toMatch(/完整模式[^。]*`--depth full`[^。]*`ssot\.md`/);
  } finally {
    s.cleanup();
  }
}, 30_000);
