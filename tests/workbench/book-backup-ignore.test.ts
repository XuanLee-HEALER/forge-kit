import { expect, test } from "bun:test";
import { copyFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { kit, sandbox } from "../helpers/sandbox";

test("B5 legacy Book backups are excluded from Git and Biome without excluding adjacent directories", () => {
  const s = sandbox();
  try {
    for (const file of [".gitignore", "biome.json"]) copyFileSync(join(kit, file), join(s.work, file));
    s.ok(["git", "init", "-q"]);
    const backup = "docs/.book-backup-abc123/book/searchindex.json";
    const adjacent = [
      "docs/.book-backup/book/searchindex.json",
      "src/docs/.book-backup-abc123/book/searchindex.json",
    ];
    const unformatted = '{"value":1}';
    for (const path of [backup, ...adjacent]) s.privateFile(path, unformatted);

    expect(s.run(["git", "check-ignore", "--no-index", backup]).code).toBe(0);
    for (const path of adjacent) expect(s.run(["git", "check-ignore", "--no-index", path]).code).toBe(1);

    s.ok([process.execPath, join(kit, "node_modules/.bin/biome"), "format", "--write", "."]);
    expect(readFileSync(join(s.work, backup), "utf8")).toBe(unformatted);
    for (const path of adjacent) {
      expect(readFileSync(join(s.work, path), "utf8")).toBe('{ "value": 1 }\n');
    }
  } finally {
    s.cleanup();
  }
});
