import { runGit } from "./git";
import { sha256Hex } from "../shared/hash";

/** Read one effective fetch URL and one push URL, rejecting empty or multi-line values. */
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

/** Hash the ordered fetch/push tuple in the JSON form used by existing pins. */
export function originUrlsHash(urls: [string, string]) {
  return sha256Hex(JSON.stringify(urls));
}

/** Pin the effective origin if both URLs can be read unambiguously. */
export function checkoutOriginHash(dir: string, timeoutMs?: number) {
  const urls = checkoutOriginUrls(dir, timeoutMs);
  return urls && originUrlsHash(urls);
}
