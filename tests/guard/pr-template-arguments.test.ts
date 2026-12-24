import { expect, test } from "bun:test";
import { parseGhPrCreateArgs, parseGhPrEditArgs } from "../../src/command-analysis/gh-remote";

const title = "feat: describe the change";
const body = "## Summary\nDescribe the change\n";
const repo = "git.example.invalid/team/app";

test("R01 PR create parsing preserves existing fields and reads template inputs", () => {
  const existing = { repo, head: "team:branch", help: true, dryRun: true, web: true, hasAttach: true };
  expect(
    parseGhPrCreateArgs([
      "--repo",
      repo,
      "--head",
      "team:branch",
      "--help",
      "--dry-run",
      "--web",
      "--attach",
      "asset.md",
      "--title",
      title,
      "--body",
      body,
      "--body-file",
      "pr.md",
      "--draft",
      "--fill",
      "--fill-first",
      "--fill-verbose",
    ]),
  ).toMatchObject({
    ...existing,
    parseError: false,
    title,
    body,
    bodyFile: "pr.md",
    draft: true,
    fill: true,
    fillFirst: true,
    fillVerbose: true,
  });
  expect(
    parseGhPrCreateArgs([
      "-R",
      repo,
      "-Hteam:branch",
      "-hwdf",
      "--dry-run=true",
      "--attach=asset.md",
      "-t" + title,
      "-b",
      body,
      "-Fpr.md",
    ]),
  ).toMatchObject({
    ...existing,
    parseError: false,
    title,
    body,
    bodyFile: "pr.md",
    draft: true,
    fill: true,
    fillFirst: false,
    fillVerbose: false,
  });
  expect(
    parseGhPrCreateArgs([
      "--title=" + title,
      "--body=" + body,
      "--draft=false",
      "--fill=false",
      "--dry-run=false",
    ]),
  ).toMatchObject({
    parseError: false,
    title,
    body,
    draft: false,
    fill: false,
    dryRun: false,
    repo: null,
    head: null,
    help: false,
    web: false,
    hasAttach: false,
  });
  for (const args of [
    ["--unknown"],
    ["--head"],
    ["-R"],
    ["--attach"],
    ["--title"],
    ["--body"],
    ["-F"],
    ["--web=invalid"],
    ["extra"],
    ["--label", '"unfinished'],
  ]) {
    expect(parseGhPrCreateArgs(args).parseError, JSON.stringify(args)).toBe(true);
  }
});

test("R02 PR edit parses identifiers, template options and existing edit flags", () => {
  for (const args of [
    ["12", "-R", repo, "-t" + title, "-b", body, "-F", "pr.md"],
    ["https://" + repo + "/pull/12", "--repo=" + repo, "--title", title, "--body", body, "--body-file=pr.md"],
  ]) {
    const edit = parseGhPrEditArgs([
      args[0],
      "--add-label",
      "sample",
      "--remove-label",
      "old",
      "--base",
      "main",
      "--milestone",
      "sample",
      ...args.slice(1),
      "--help",
    ]);
    expect(edit).toMatchObject({ repo, title, body, bodyFile: "pr.md", help: true, parseError: false });
  }
  expect(parseGhPrEditArgs(["12", "--add-label", "sample", "-t", title, "--milestone"])).toMatchObject({
    parseError: true,
    help: false,
  });
});
