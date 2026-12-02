import { runGit } from "../git";
import { canonicalJson, sha256String } from "./types";

export function checkoutOriginHash(dir: string, timeoutMs?: number) {
  const outputs = [
    runGit(dir, ["remote", "get-url", "--all", "origin"], timeoutMs),
    runGit(dir, ["remote", "get-url", "--push", "--all", "origin"], timeoutMs),
  ];
  const urls = outputs.map(result => result.stdout.trim());
  if (outputs.some(result => result.code) || urls.some(url => !url || url.includes("\n"))) return;
  return sha256String(canonicalJson(urls));
}
