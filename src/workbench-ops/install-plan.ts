import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  loadModelsConfig,
  loadWorkbenchConfig,
  parseTomlFile,
  reviewRoleModel,
  reviewModelRoles,
} from "../workbench/config";
import { ensurePrivateIgnored } from "../shared/audit-ignore";
import { runGit } from "../git/git";
import { localPath, readRequired, resolveInstance } from "../workbench/instance";
import { installAssets, wrapper, type Asset, type InstallLock } from "../assets/managed-assets";
import { skillDocument } from "../assets/skills";

interface KitManifest {
  kit: { name: string; version: string; runtime: string };
  managed: {
    rendered_files: string[];
    agent_files: string[];
    copied_files: string[];
    bin_bundles: string[];
    bin_wrappers: string[];
  };
  private: { init_only: string[] };
}

function loadKitManifest(kitRoot: string): KitManifest {
  const m = parseTomlFile<KitManifest>(join(kitRoot, "kit.toml"));
  if (!m) throw new Error(`Missing or invalid kit.toml in ${kitRoot}`);
  return m;
}

export function renderTemplate(content: string, vars: Record<string, string>): string {
  return content.replace(/\{\{([A-Z0-9_-]+)\}\}/g, (placeholder, key) => vars[key] ?? placeholder);
}

function loadBundles(kitRoot: string, names: string[]): Map<string, Buffer> {
  const readBundles = (dist: string) =>
    new Map(names.map((name) => [name, readRequired(localPath(dist, name))]));
  // A checkout can have stale dist files. Build current sources without modifying the checkout.
  if (!existsSync(join(kitRoot, "src/bin/cli.ts"))) return readBundles(join(kitRoot, "dist"));
  const dist = mkdtempSync(join(tmpdir(), "forge-bundle-"));
  try {
    const result = Bun.spawnSync([process.execPath, "scripts/build.ts", dist, "--cli-only"], {
      cwd: kitRoot,
    });
    if (result.exitCode !== 0)
      throw new Error("Cannot build current forge entry: " + result.stderr.toString());
    return readBundles(dist);
  } finally {
    rmSync(dist, { recursive: true, force: true });
  }
}

function mayAlias(names: string[]) {
  // Let the target filesystem decide how non-ASCII names are folded or normalized.
  if (names.some((name) => /[^\x00-\x7f]/.test(name))) return true;
  const leaves = new Set<string>(),
    parents = new Set<string>();
  for (const name of names) {
    const folded = name.toLowerCase();
    if (leaves.has(folded) || parents.has(folded)) return true;
    leaves.add(folded);
    for (let dir = dirname(folded); dir !== "."; dir = dirname(dir)) {
      if (leaves.has(dir)) return true;
      parents.add(dir);
    }
  }
  return false;
}

function checkPrependProjection(root: string, id: string, directory: string, names: string[]) {
  if (!mayAlias(names)) return;
  let parent = localPath(root, directory);
  while (!existsSync(parent)) parent = dirname(parent);
  // Probe the target volume before the installer publishes any journal or asset.
  const probe = mkdtempSync(join(parent, ".forge-skill-layout-"));
  try {
    for (const name of names) {
      const dest = join(probe, name);
      try {
        mkdirSync(dirname(dest), { recursive: true });
        writeFileSync(dest, "", { flag: "wx" });
      } catch (error) {
        if (["EEXIST", "EISDIR", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? ""))
          throw new Error(
            `Skill "${id}" resource collision at ${name}: paths alias on the installation volume`,
          );
        throw error;
      }
    }
  } finally {
    rmSync(probe, { recursive: true });
  }
}

function managedPlan(kitRoot: string, root: string, manifest: KitManifest) {
  const effective = resolveInstance(root, kitRoot);
  const cfg = loadWorkbenchConfig(root),
    models = loadModelsConfig(root);
  const vars: Record<string, string> = { WORKBENCH_NAME: cfg.name, WORKBENCH_ROOT: root };
  function modelVars(prefix: string, tier: { model: string; effort: string }) {
    // Model placeholders occur inside TOML basic strings.
    vars[prefix + "_MODEL"] = JSON.stringify(tier.model).slice(1, -1);
    vars[prefix + "_EFFORT"] = tier.effort;
  }
  for (const [key, tier] of Object.entries(models.tiers)) modelVars(key.toUpperCase(), tier);
  for (const role of reviewModelRoles)
    modelVars("REVIEW_" + role.toUpperCase(), reviewRoleModel(models, role));
  const assets = new Map<string, Asset>();
  function put(path: string, bytes: string | Buffer, mode = 0o644) {
    assets.set(path, { bytes: Buffer.from(bytes), mode });
  }
  const files = [
    ...manifest.managed.rendered_files,
    ...manifest.managed.agent_files.map((f) => ".codex/agents/" + f),
  ];
  for (const rel of files)
    put(rel, renderTemplate(readRequired(localPath(kitRoot, "core/" + rel)).toString(), vars));
  for (const [id, plan] of effective.skillPlans) {
    const directory = dirname(skillDocument(id));
    if (plan.customization?.mode === "prepend")
      checkPrependProjection(root, id, directory, [...plan.files.keys()]);
    for (const [rel, file] of plan.files) assets.set(join(directory, rel), file);
  }
  // A selected skill plan owns its resources; copied assets provide the fallback.
  for (const rel of manifest.managed.copied_files) {
    if (!assets.has(rel))
      put(rel, renderTemplate(readRequired(localPath(kitRoot, "core/" + rel)).toString(), vars));
  }
  if ((assets.get("AGENTS.md")?.bytes.length ?? 0) >= 8000)
    throw new Error(
      "Rendered AGENTS.md must be under 8000 bytes; shorten the workbench name or core instructions",
    );
  for (const [name, bytes] of loadBundles(kitRoot, manifest.managed.bin_bundles))
    put(".workbench/bin/" + name, bytes);
  for (const b of manifest.managed.bin_wrappers) put(".workbench/bin/" + b, wrapper(b), 0o755);
  const skill_overrides: NonNullable<InstallLock["skill_overrides"]> = {};
  const skill_customizations: NonNullable<InstallLock["skill_customizations"]> = {};
  for (const [id, { customization }] of effective.skillPlans) {
    if (!customization) continue;
    skill_customizations[id] = customization;
    if (customization.mode === "override") skill_overrides[id] = customization.source;
  }
  return { assets, vars, skill_overrides, skill_customizations };
}

export function install(root: string, kitRoot: string, previous?: InstallLock, force = false) {
  const manifest = loadKitManifest(kitRoot);
  const { assets, vars, skill_overrides, skill_customizations } = managedPlan(kitRoot, root, manifest);
  const head = runGit(kitRoot, ["rev-parse", "HEAD"]);
  const lock: InstallLock = {
    kit_name: manifest.kit.name,
    kit_version: manifest.kit.version,
    kit_root: kitRoot,
    kit_commit: head.code === 0 ? head.stdout.trim() : null,
    workbench_name: vars.WORKBENCH_NAME,
    skill_overrides,
    ...(Object.keys(skill_customizations).length ? { skill_customizations } : {}),
    updated_at: new Date().toISOString(),
  };
  ensurePrivateIgnored(root, ["domains", "audit"]);
  const preserved = installAssets(root, assets, lock, previous, force);
  return { root, lock, preserved };
}
