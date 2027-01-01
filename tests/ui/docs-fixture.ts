import { expect } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

export const bookChapter = "/docs/03-control-plane/observatory.html";

/** Compare the served Observatory chapter to the bytes in the selected distribution. */
export async function expectBookChapter(origin: string, dist: string) {
  const result = await fetch(origin + bookChapter, { signal: AbortSignal.timeout(5_000) });
  expect(result.status).toBe(200);
  expect(result.headers.get("content-type")).toMatch(/^text\/html\b/);
  expect(Buffer.from(await result.arrayBuffer())).toEqual(readFileSync(join(dist, bookChapter)));
}
