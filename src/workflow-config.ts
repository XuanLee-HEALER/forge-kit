import { createHash } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { localPath, readRequired, resolveInstance, resolveVerificationForRepo, verificationDirectory, type VerificationEnvironment } from "./instance";
import { pinnedTreeFiles } from "./ledger/locked-tests";
import { parseYamlFile } from "./config";
import { interpreterScript } from "./shared/action-program";

export function installedInstance(root: string) {
  if (!existsSync(join(root, ".workbench/kit-lock.json"))) {
    const path = join(root, ".workbench/workbench.yaml");
    if (!existsSync(path) || !parseYamlFile<{ extensions?: unknown }>(path)?.extensions) return undefined;
  }
  return resolveInstance(root);
}

export function verificationPolicy(root: string, repo: string, head: string, config: ReturnType<typeof resolveInstance>, environment: VerificationEnvironment, checkout = localPath(root, repo)) {
  root = realpathSync(root);
  const { environment: configuredEnvironment, stages } = resolveVerificationForRepo(config, repo);
  const digests = new Map<string, string>();
  const sequence = stages.map(id => {
    const stage = config.stages.get(id)!;
    const action = config.actions.get(stage.value.action)!.value;
    const directory = verificationDirectory(root, repo, action.cwd, config.repos);
    const argv = [...action.argv, ...stage.value.options];
    const script = interpreterScript(argv);
    const paths = new Set<string>();
    const externalPrograms = new Set<string>();
    const pinned: [string, string][] = [];
    if (directory.target === "instance") {
      for (const input of action.inputs ?? []) paths.add(localPath(directory.path, input));
    } else {
      const executable = action.argv[0].includes("/") && !isAbsolute(action.argv[0]) ? action.argv[0] : undefined;
      const files = new Set(action.inputs ?? []);
      if (executable) files.add(executable);
      if (script && !isAbsolute(script)) files.add(script);
      const entries = pinnedTreeFiles(checkout, head, [...files].map(file => join(directory.path, file)));
      for (const file of files) {
        const path = join(directory.path, file);
        const entry = entries.get(path);
        if (!entry || !["100644", "100755"].includes(entry.mode)) throw Error("Missing verification file at selected commit: " + path);
        if (file === executable && entry.mode !== "100755") throw Error("Verification program is not executable at selected commit: " + path);
        pinned.push([path, entry.oid]);
      }
    }
    // Keep mutable arguments (including output paths) bound as argv values only.
    for (const [i, arg] of [argv[0], script].entries()) {
      if (!arg) continue;
      let path: string | null = null;
      if (isAbsolute(arg)) path = arg;
      else if (directory.target === "instance") path = resolve(directory.path, arg);
      if (i === 0 && !arg.includes("/")) {
        const cwd = directory.target === "instance" ? directory.path : join(checkout, directory.path);
        const executable = Bun.which(arg, { cwd, PATH: process.env.PATH });
        path = executable && realpathSync(executable);
      }
      if (!path) continue;
      const rel = relative(root, path);
      if (rel === ".." || rel.startsWith(".." + sep) || isAbsolute(rel)) externalPrograms.add(path);
      paths.add(path);
    }
    const files = [...paths].sort().map(path => {
      const target = realpathSync(path);
      const rel = relative(root, target);
      if (!externalPrograms.has(path) && (rel === ".." || rel.startsWith(".." + sep) || isAbsolute(rel)))
        throw Error("Verification input points outside the workbench: " + relative(root, path));
      let digest = digests.get(target);
      if (!digest) {
        digest = createHash("sha256").update(readRequired(target)).digest("hex");
        digests.set(target, digest);
      }
      return [relative(root, path), digest];
    });
    return [id, stage.value, action, files, pinned];
  });
  return createHash("sha256").update(JSON.stringify([environment, configuredEnvironment, sequence, config.verification.value.timeout_ms])).digest("hex");
}
