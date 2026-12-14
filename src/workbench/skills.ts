import { sha256Hex } from "../shared/hash";
import { existsSync, readdirSync, statSync } from "../shared/read-observer";
import { dirname, join } from "node:path";
import { parse, stringify } from "yaml";
import { localPath, readRequired, relativePath } from "../shared/local-files";

export const CORE_SKILLS = [
  "ready",
  "apply",
  "grill",
  "feature",
  "bugfix",
  "subtask",
  "triage",
  "review",
  "verify",
  "pr-triage",
  "ship",
] as const;

const retired: Record<string, string> = {
  "business-analysis": "grill",
  wrapup: "review, verify, ship",
  "test-environment": "verify",
  "implementation-review": "review",
  "simplicity-performance-review": "review",
  "code-simplification-review": "review",
  "comment-normalization-review": "review",
  "form-ux": "an instance-installed skill",
  dbop: "an instance-installed skill",
  "work-communication": "an instance-installed skill",
};

const discovery = ".agents/skills";
const metadata = /^---\r?\n(?:([\s\S]*?)\r?\n)?---(?:\r?\n|$)([\s\S]*)$/;
const separator = "\n\n## 工作台本地补充规则\n\n";
const supplementMarker = "（含工作台本地补充规则）";
const prependHeading = separator.trimStart();
const prependDivider = "\n\n---\n";
const resourceRoot = /^(references|assets|scripts)(?:\/|$)/;
const validId = /^[a-zA-Z0-9][\w-]*$/;

export const skillDocument = (id: string) => `${discovery}/${id}/SKILL.md`;
const isCore = (id: string) => CORE_SKILLS.some((name) => name === id);

interface SkillSource {
  mode: "prepend" | "append" | "override";
  source: string;
}

export interface SkillCustomization extends SkillSource {
  rendered_sha256: string;
  resources: Record<string, string>;
  core_base_sha256?: string;
  supplement_body_sha256?: string;
}

interface Skill {
  kind: "skill";
  id: string;
  source: string;
  value: { description: string; body: string; path: string };
}

interface SkillAsset {
  bytes: Buffer;
  mode: number;
}

function skillPath(path: string) {
  if (/^[a-z]:|\\/i.test(path)) throw new Error(`Expected a relative path: ${path}`);
  return relativePath(path);
}

export function skillSources(overrides: Record<string, unknown>, loc: string) {
  const sources = new Map<string, SkillSource>();
  for (const [id, value] of Object.entries(overrides)) {
    const field = `${loc}.${id}`;
    if (!isCore(id))
      throw new Error(
        `${field}: unknown core skill; use ${Object.hasOwn(retired, id) ? retired[id] : CORE_SKILLS.join(", ")}`,
      );
    let mode: SkillSource["mode"] = "override";
    let path: unknown = value;
    if (value && typeof value === "object" && !Array.isArray(value)) {
      const keys = Object.keys(value);
      if (keys.length !== 1 || (keys[0] !== "prepend" && keys[0] !== "append" && keys[0] !== "override"))
        throw new Error(`${field}: specify exactly one of prepend, append or override`);
      mode = keys[0];
      path = (value as Record<string, unknown>)[mode];
    }
    if (typeof path !== "string" || !path.trim()) throw new Error(`${field}: expected a nonempty path`);
    try {
      const normalized = skillPath(path);
      const source = mode === "override" ? normalized.replace(/\/$/, "") : normalized;
      if (/^\.(agents|codex)(\/|$)/.test(source))
        throw new Error("keep private skill sources outside managed discovery directories");
      sources.set(id, { mode, source });
    } catch (error) {
      throw new Error(`${field}: ${(error as Error).message}`);
    }
  }
  return sources;
}

function asset(path: string): SkillAsset {
  return { bytes: readRequired(path), mode: statSync(path).mode & 0o777 };
}

function skillItem(id: string, path: string, bytes: Buffer, source: string): Skill {
  try {
    const m = metadata.exec(bytes.toString());
    if (!m) throw new Error("Missing YAML front matter");
    const header = parse(m[1] ?? "");
    if (header?.name !== id) throw new Error(`Expected stable skill name ${id}`);
    if (typeof header.description !== "string" || !header.description.trim())
      throw new Error("description must be a nonempty string");
    if (!m[2].trim()) throw new Error("body must be a nonempty string");
    return { kind: "skill", id, source, value: { description: header.description, body: m[2], path } };
  } catch (error) {
    throw new Error(`${path}: ${(error as Error).message}`);
  }
}

function resources(body: string, source: string, append: boolean) {
  const paths = new Set<string>();
  function add(raw: string) {
    const rel = skillPath(raw);
    if (!append || resourceRoot.test(rel)) paths.add(rel);
  }
  function link(href: string) {
    const path = href.split("#", 1)[0];
    if (path && !/^[a-z][a-z0-9+.-]*:/i.test(path) && !(append && path.startsWith("//"))) {
      const unescaped = path.replace(/\\([!-/:-@\[-`{-~])/g, "$1");
      const rel = decodeURIComponent(unescaped);
      add(rel);
    }
    return "";
  }
  Bun.markdown.render(body, {
    link: (_, { href }) => link(href),
    image: (_, { src }) => link(src),
    codespan: (path) => {
      if (resourceRoot.test(path.replace(/^(?:\.\/)+/, ""))) add(path);
      return "";
    },
  });
  const files = new Map<string, SkillAsset>();
  for (const rel of paths) {
    if (rel === "SKILL.md") continue;
    files.set(rel, asset(localPath(dirname(source), rel)));
  }
  return files;
}

function sourcePath(root: string, source: SkillSource) {
  if (source.mode !== "override" && source.source.endsWith("/"))
    throw new Error(`Expected a readable ordinary file: ${source.source}`);
  return localPath(root, source.mode === "override" ? join(source.source, "SKILL.md") : source.source);
}

export function readCoreSkill(kitRoot: string, id: string) {
  const path = localPath(kitRoot, "core/" + skillDocument(id));
  return { path, doc: asset(path) };
}

function supplement(path: string) {
  const text = readRequired(path).toString();
  const body = (metadata.exec(text)?.[2] ?? text).trim();
  return { body, files: resources(body, path, true) };
}

/**
 * Build the installed document, resource set and customization digests from a core skill
 * and optional local source. Throw on invalid sources or overlapping resource paths.
 */
export function planSkill(
  root: string,
  id: string,
  core: ReturnType<typeof readCoreSkill>,
  custom?: SkillSource,
) {
  const source = custom ? sourcePath(root, custom) : "core";
  const path = custom?.mode === "override" ? source : core.path;
  const doc = custom?.mode === "override" ? asset(path) : core.doc;
  let item = skillItem(id, path, doc.bytes, source);
  const files = resources(item.value.body, path, false);
  let rendered = doc.bytes;
  let supplementBodyDigest: string | undefined;
  if (custom && custom.mode !== "override") {
    const { body, files: additions } = supplement(source);
    for (const rel of additions.keys()) {
      const collision = [...files.keys()].find(
        (coreRel) => rel === coreRel || rel.startsWith(coreRel + "/") || coreRel.startsWith(rel + "/"),
      );
      if (collision)
        throw new Error(`Skill "${id}" resource collision at ${rel} between ${path} and ${source}`);
    }
    for (const [rel, file] of additions) files.set(rel, file);
    if (custom.mode === "prepend") {
      const [, frontmatter, coreBody] = metadata.exec(doc.bytes.toString())!;
      const header = parse(frontmatter ?? "");
      if (!header.description.includes(supplementMarker)) header.description += supplementMarker;
      const headerText = stringify(header, { blockQuote: false, lineWidth: 0 });
      rendered = Buffer.from(`---\n${headerText}---\n${prependHeading}${body}${prependDivider}${coreBody}`);
      supplementBodyDigest = sha256Hex(Buffer.from(body));
    } else {
      rendered = Buffer.concat([rendered, Buffer.from(separator + body)]);
    }
    item = skillItem(id, path, rendered, source);
  }
  const customization: SkillCustomization | undefined = custom && {
    ...custom,
    rendered_sha256: sha256Hex(rendered),
    resources: Object.fromEntries([...files].map(([rel, file]) => [rel, sha256Hex(file.bytes)])),
    core_base_sha256: sha256Hex(core.doc.bytes),
    ...(supplementBodyDigest && { supplement_body_sha256: supplementBodyDigest }),
  };
  files.set("SKILL.md", { ...doc, bytes: rendered });
  return { item, files, customization };
}

export interface SkillLock {
  kit_version: unknown;
  managed_files: Record<string, unknown>;
  skill_overrides?: Record<string, unknown>;
  skill_customizations?: Record<string, unknown>;
}

/**
 * Read and validate the installed skill against its managed digest and customization binding.
 * Return undefined only for a recognized legacy install without a triage projection.
 * Missing or changed files in other cases throw.
 */
export function installedSkill(
  root: string,
  id: string,
  lock: SkillLock,
  custom?: SkillSource,
): Skill | undefined {
  const projection = skillDocument(id);
  const path = localPath(root, projection);
  // Pre-triage releases have no projection for the skill.
  if (
    id === "triage" &&
    typeof lock.kit_version === "string" &&
    /^(?:0\.5\.\d+|0\.6\.[0-2])$/.test(lock.kit_version) &&
    !custom &&
    !Object.hasOwn(lock.managed_files, projection) &&
    !Object.hasOwn(lock.skill_overrides ?? {}, id) &&
    !existsSync(path)
  )
    return;

  const bytes = readRequired(path);
  const expected = lock.managed_files[projection];
  if (expected !== sha256Hex(bytes))
    throw new Error(
      path + " differs from the installed manifest; move the edited file aside, then run forge sync",
    );

  checkSkillBinding(id, lock, custom);
  const source = custom ? sourcePath(root, custom) : undefined;
  if (source && custom?.mode === "override" && !readRequired(source).equals(bytes))
    throw new Error(source + " differs from its installed projection; run forge sync to apply the override");
  return skillItem(
    id,
    path,
    bytes,
    source ?? (lock.skill_overrides || lock.skill_customizations ? "core" : path),
  );
}

export function checkSkillBinding(id: string, lock: SkillLock, custom?: SkillSource) {
  const entry = Object.hasOwn(lock.skill_customizations ?? {}, id)
    ? (lock.skill_customizations![id] as SkillCustomization | undefined)
    : undefined;
  const legacy =
    lock.skill_overrides && Object.hasOwn(lock.skill_overrides, id) ? lock.skill_overrides[id] : undefined;
  const matches = entry
    ? entry.mode === custom?.mode && entry.source === custom?.source
    : (!custom || custom.mode === "override") &&
      ((!lock.skill_overrides && !lock.skill_customizations) || legacy === custom?.source);
  if (!matches)
    throw new Error(`extensions.skills.${id} changed since installation; run forge sync to apply it`);
  if (entry && entry.rendered_sha256 !== lock.managed_files[skillDocument(id)])
    throw new Error(
      `skill_customizations.${id} disagrees with the installed manifest; restore the matching kit-lock.json`,
    );
}

/**
 * Verify that a configured override or supplement and its resources still match the installed
 * projection and lock. Throw when source content drift requires sync.
 */
export function checkLocalSkillSource(root: string, id: string, custom: SkillSource, lock: SkillLock) {
  const path = sourcePath(root, custom);
  const installed = readRequired(localPath(root, skillDocument(id)));
  const changed = () => Error(path + " differs from its installed projection; run forge sync");
  let files: Map<string, SkillAsset>;
  if (custom.mode === "override") {
    if (!readRequired(path).equals(installed)) throw changed();
    files = resources(skillItem(id, path, installed, path).value.body, path, false);
  } else {
    const addition = supplement(path);
    if (custom.mode === "prepend") {
      const locked = lock.skill_customizations?.[id] as SkillCustomization | undefined;
      const body = skillItem(id, path, installed, path).value.body;
      if (
        locked?.supplement_body_sha256 !== sha256Hex(Buffer.from(addition.body)) ||
        !body.startsWith(prependHeading + addition.body + prependDivider)
      )
        throw changed();
    } else if (!installed.toString().endsWith(separator + addition.body)) throw changed();
    files = addition.files;
  }
  const directory = dirname(skillDocument(id));
  for (const [rel, file] of files)
    if (lock.managed_files[join(directory, rel)] !== sha256Hex(file.bytes)) throw changed();
}

export function instanceInstalledSkill(root: string, id: string) {
  if (!validId.test(id) || isCore(id)) throw new Error(`Invalid instance-installed skill name: ${id}`);
  const path = localPath(root, skillDocument(id));
  return skillItem(id, path, readRequired(path), "instance-installed");
}

export function listInstanceInstalledSkills(root: string) {
  const dir = localPath(root, discovery);
  if (!existsSync(dir)) return [];
  const items: Skill[] = [];
  for (const id of readdirSync(dir).sort()) {
    if (isCore(id)) continue;
    try {
      items.push(instanceInstalledSkill(root, id));
    } catch {
      /* Individual queries diagnose invalid entries. */
    }
  }
  return items;
}
