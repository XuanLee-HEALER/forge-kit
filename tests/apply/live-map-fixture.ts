import { expect } from "bun:test";
import { lstatSync, mkdirSync, readdirSync, readlinkSync, rmSync } from "node:fs";
import { join } from "node:path";
import { stringify } from "yaml";
import { digest } from "../helpers/historical-kit";
import { sandbox, type Sandbox } from "../helpers/sandbox";

export function withWorkspace(run: (s: Sandbox) => void) {
  const s = sandbox();
  try {
    s.fresh();
    s.env.GIT_OPTIONAL_LOCKS = "0";
    run(s);
  } finally {
    s.cleanup();
  }
}

export function repo(s: Sandbox, name: string) {
  const path = join(s.work, name);
  mkdirSync(path, { recursive: true });
  s.git(path, "init", "-b", "main");
  s.git(path, "config", "user.name", "Forge Test");
  s.git(path, "config", "user.email", "forge-test@example.invalid");
  return path;
}

export function commit(
  s: Sandbox,
  name: string,
  subject: string,
  files: Record<string, string | null>,
  ageDays = 0,
) {
  const path = join(s.work, name);
  for (const [file, content] of Object.entries(files)) {
    if (content === null) rmSync(join(path, file));
    else s.privateFile(join(name, file), content);
  }
  s.git(path, "add", "-f", "--", ...Object.keys(files));
  const date = new Date(Date.now() - ageDays * 86_400_000).toISOString();
  s.ok([
    "env",
    "GIT_COMMITTER_DATE=" + date,
    "git",
    "-C",
    path,
    "commit",
    "--date",
    date,
    "-m",
    subject,
    "--",
    ...Object.keys(files),
  ]);
  return s.git(path, "rev-parse", "HEAD").trim();
}

export function card(
  s: Sandbox,
  repo: string,
  domain: string,
  sha: string,
  paths: string[],
  fields: object = {},
) {
  const slug = repo === "." ? "root" : repo;
  return s.privateFile(
    `.workbench/domains/${slug}/${domain}.md`,
    "---\n" +
      stringify({
        repo,
        domain,
        anchored_paths: paths,
        last_verified_sha: sha,
        ...fields,
      }) +
      "---\n# Fixture domain\n\nCatalog owner.\n",
  );
}

export function apply(s: Sandbox, ...args: string[]) {
  return JSON.parse(s.ok([s.forge, "apply", ...args, "--json"]));
}

export function register(s: Sandbox, path: string) {
  return JSON.parse(s.ok([s.forge, "add-repo", path, "--workbench", s.work]));
}

export function snapshots(root: string, relative = ""): string[] {
  const path = join(root, relative);
  const meta = lstatSync(path);
  const prefix = `${relative} ${meta.mode} ${meta.mtimeMs} ${meta.ctimeMs}`;
  if (meta.isSymbolicLink()) return [prefix + " " + readlinkSync(path)];
  if (meta.isFile()) return [prefix + " " + digest(path)];
  if (!meta.isDirectory() || !(meta.mode & 0o444)) return [prefix];
  return [
    prefix,
    ...readdirSync(path)
      .sort()
      .flatMap((item) => snapshots(root, join(relative, item))),
  ];
}

export function contains(data: unknown, values: (RegExp | string)[]) {
  const json = JSON.stringify(data);
  for (const value of values) expect(json).toMatch(value);
}

export function omits(data: unknown, values: string[]) {
  const json = JSON.stringify(data);
  for (const value of values) expect(json).not.toContain(value);
}
