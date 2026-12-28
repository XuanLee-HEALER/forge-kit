import * as fs from "node:fs";

export * from "node:fs";

export let attempts = 0;

function refuse(path: fs.PathLike) {
  if (path !== process.argv[2] + "/.workbench/ledger/ledger.sqlite-wal") return;
  attempts++;
  throw Object.assign(new Error("fixture WAL state unavailable"), { code: "EIO" });
}

export function lstatSync(...args: Parameters<typeof fs.lstatSync>) {
  refuse(args[0]);
  return fs.lstatSync(...args);
}

export function statSync(...args: Parameters<typeof fs.statSync>) {
  refuse(args[0]);
  return fs.statSync(...args);
}
