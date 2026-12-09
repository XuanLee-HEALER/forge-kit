import { runGit } from "../git/git";
import { canonicalJson, sha256String } from "./types";

export function checkoutOriginUrls(dir: string, timeoutMs?: number): [string, string] | undefined {
  const outputs = [
    runGit(dir, ["remote", "get-url", "--all", "origin"], timeoutMs),
    runGit(dir, ["remote", "get-url", "--push", "--all", "origin"], timeoutMs),
  ];
  const [fetch, push] = outputs.map((result) => result.stdout.replace(/\n$/, ""));
  const urls: [string, string] = [fetch, push];
  if (outputs.some((result) => result.code) || urls.some((url) => !url.trim() || /[\r\n]/.test(url))) return;
  return urls;
}

export function originUrlsHash(urls: [string, string]) {
  return sha256String(canonicalJson(urls));
}

export function checkoutOriginHash(dir: string, timeoutMs?: number) {
  const urls = checkoutOriginUrls(dir, timeoutMs);
  return urls && originUrlsHash(urls);
}
