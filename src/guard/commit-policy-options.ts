import type { ShellWord } from "../command-analysis/shell-words";

type SourceKind = "message" | "file";
export type CommitSource = { kind: SourceKind; word?: ShellWord; value?: string };

const valueOptions = new Set([
  "message",
  "file",
  "author",
  "date",
  "reedit-message",
  "reuse-message",
  "fixup",
  "squash",
  "trailer",
  "template",
  "cleanup",
  "unified",
  "inter-hunk-context",
  "pathspec-from-file",
]);
const optionalValueOptions = new Set(["gpg-sign", "untracked-files"]);
const statusFormats = new Set(["short", "porcelain", "long"]);
const longOptions = [
  ...valueOptions,
  ...optionalValueOptions,
  ...statusFormats,
  "help",
  "quiet",
  "verbose",
  "reset-author",
  "signoff",
  "edit",
  "status",
  "all",
  "interactive",
  "patch",
  "include",
  "only",
  "verify",
  "dry-run",
  "branch",
  "ahead-behind",
  "null",
  "amend",
  "post-rewrite",
  "pathspec-file-nul",
  "allow-empty",
  "allow-empty-message",
];
const shortValues: Readonly<Record<string, string>> = {
  m: "message",
  F: "file",
  c: "reedit-message",
  C: "reuse-message",
  t: "template",
  U: "unified",
  S: "gpg-sign",
  u: "untracked-files",
};

/** Resolve full names and unambiguous abbreviations as in Git's long-option parser. */
function longOption(name: string) {
  if (longOptions.includes(name)) return name;
  const candidates = longOptions.filter((entry) => entry.startsWith(name));
  return candidates.length === 1 ? candidates[0] : undefined;
}

/** Consume Git option values at their original argv positions and retain effective option state. */
export function parseCommitOptions(words: ShellWord[]) {
  const supplied: CommitSource[] = [];
  let messages: CommitSource[] = [];
  let files: CommitSource[] = [];
  const enabled = new Set<string>();
  let statusFormat = false;
  for (let i = 0; i < words.length; i++) {
    const word = words[i];
    const arg = word.value;
    if (arg === "--" && !word.hasExpansion) break;
    if (!arg.startsWith("-") || arg === "-") continue;

    if (arg === "--help-all" && !word.hasExpansion) {
      enabled.add("help");
      continue;
    }
    if (arg.startsWith("--")) {
      const equals = arg.indexOf("=");
      const spelling = arg.slice(2, equals < 0 ? undefined : equals);
      const negated = spelling.startsWith("no-");
      const name = longOption(negated ? spelling.slice(3) : spelling);
      if (!name) continue;
      if (valueOptions.has(name)) {
        const operand = negated ? undefined : equals < 0 ? words[++i] : word;
        const value = operand === word ? arg.slice(equals + 1) : operand?.value;
        setValue(name, negated, operand, value);
      } else if (!word.hasExpansion && equals < 0) {
        if (statusFormats.has(name)) statusFormat = !negated;
        else if (name === "edit") {
          if (negated) enabled.add("no-edit");
          else enabled.delete("no-edit");
        } else if (negated) enabled.delete(name);
        else enabled.add(name);
      }
      continue;
    }

    for (let j = 1; j < arg.length; j++) {
      const flag = arg[j];
      const name = shortValues[flag];
      if (name) {
        if (valueOptions.has(name)) {
          const operand = j + 1 < arg.length ? word : words[++i];
          setValue(name, false, operand, operand === word ? arg.slice(j + 1) : operand?.value);
        }
        break;
      }
      if (flag === "h" && !word.hasExpansion) enabled.add("help");
      if (flag === "e" && !word.hasExpansion) enabled.delete("no-edit");
      if (flag === "z" && !word.hasExpansion) enabled.add("null");
    }
  }
  return {
    supplied,
    messages,
    files,
    readOnly: statusFormat || ["help", "dry-run", "null"].some((key) => enabled.has(key)),
    noEdit: enabled.has("no-edit"),
    allowEmptyMessage: enabled.has("allow-empty-message"),
    reuse: ["amend", "reuse-message", "reedit-message"].some((key) => enabled.has(key)),
  };

  function setValue(name: string, negated: boolean, word?: ShellWord, value?: string) {
    if (name === "message" || name === "file") {
      if (negated) {
        if (name === "message") messages = [];
        else files = [];
        return;
      }
      const source = { kind: name, word, value } satisfies CommitSource;
      supplied.push(source);
      (name === "message" ? messages : files).push(source);
    }
    if (negated) enabled.delete(name);
    else enabled.add(name);
  }
}
