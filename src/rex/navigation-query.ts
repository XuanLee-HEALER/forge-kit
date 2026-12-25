import { existsSync, realpathSync, statSync } from "node:fs";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import { ledgerDbPath, type TaskRecord } from "../ledger/base/types";
import { readinessCheckout } from "../ledger/readiness/readiness-checkout";
import { inspectReadiness, requiresProductionCi } from "../ledger/readiness/readiness";
import { Ledger } from "../ledger/store";
import { readRegistry, registryPath, uiHost } from "../ui/registry";
import { redactUiText } from "../ui/response-redaction";
import { findWorkbenchRoot } from "../workbench/config";

type Resource = { label: string; target: string };

/** Resolve from the terminal directory, without the CLI installation or environment fallback. */
function currentRoot(): string {
  const root = realpathSync(findWorkbenchRoot(process.cwd(), true));
  if (!["workbench.yaml", "kit-lock.json"].some((file) => existsSync(join(root, ".workbench", file))))
    throw new Error("No Forge workbench found in the terminal directory.");
  return root;
}

/** Use only the existing registration and confirm that its service currently serves this root. */
async function observatory(root: string): Promise<string | null> {
  try {
    const registry = readRegistry(registryPath());
    const instances = registry.instances.filter((entry) => entry.root === root);
    if (instances.length !== 1) return null;
    const [instance] = instances;
    const response = await fetch(`http://${uiHost}:${registry.service.port}/api/instances`, {
      redirect: "error",
      signal: AbortSignal.timeout(800),
    });
    if (!response.ok) return null;
    const data = (await response.json()) as { instances?: { id: string; root: string; online: boolean }[] };
    if (!data.instances?.some((entry) => entry.id === instance.id && entry.root === root && entry.online))
      return null;
    return `http://forge.localhost:${registry.service.port}/w/${encodeURIComponent(instance.id)}`;
  } catch {
    return null;
  }
}

/** Expose a regular file only if its canonical path stays within this workbench. */
function resource(root: string, path: string): Resource | null {
  try {
    const target = realpathSync(resolve(root, path));
    const rel = relative(root, target);
    if (!rel || isAbsolute(rel) || rel === ".." || rel.startsWith(".." + sep) || !statSync(target).isFile())
      return null;
    return { label: basename(target), target };
  } catch {
    return null;
  }
}

function taskResources(ledger: Ledger, task: TaskRecord, url: string | null): Resource[] {
  const root = ledger.workbenchRoot;
  const resources: Resource[] = [];
  if (url)
    resources.push({ label: "Observatory", target: url + "/tasks/" + encodeURIComponent(task.task_id) });
  const paths = new Set<string>();
  try {
    const spec = ledger.getSpecState(task.task_id);
    for (const path of Object.values(spec.files ?? {})) paths.add(path);
    const dir = spec.spec_dir ?? join(".workbench", "specs", task.task_id);
    for (const name of ["ssot.md", "tech-spec.md", "test-spec.md"]) paths.add(join(dir, name));
    for (const event of ledger.getTaskEvents(task.task_id)) {
      if (event.event_type !== "EVIDENCE_CAPTURED") continue;
      try {
        const payload = JSON.parse(event.payload_json);
        if (payload.kind === "review" && typeof payload.meta?.report_path === "string")
          paths.add(payload.meta.report_path);
      } catch {
        // Ignore malformed historical review metadata.
      }
    }
  } catch {
    // Historical ledgers may lack specification or review metadata.
  }
  for (const path of paths) {
    const item = resource(root, path);
    if (item && !resources.some((other) => other.target === item.target)) resources.push(item);
  }
  return resources;
}

function readinessGaps(ledger: Ledger, task: TaskRecord): string[] {
  if (task.status !== "OPEN")
    return ["Delivery readiness requires an OPEN task. Current status is " + task.status];
  const gaps = new Set<string>();
  try {
    const repos = ledger.getTaskRepos(task.task_id);
    if (!repos.length) gaps.add("Task has no attached repositories");
    for (const row of repos) {
      try {
        const candidate = readinessCheckout(ledger, row, task.endpoint);
        const { result } = inspectReadiness(
          ledger,
          {
            task_id: task.task_id,
            repo: candidate.repo,
            branch: candidate.branch,
            head_sha: candidate.head,
            checkoutDir: candidate.dir,
            postPush: !candidate.registered,
            checkEndpoint: true,
            requireDeploymentCi: requiresProductionCi(ledger.workbenchRoot, task.endpoint),
          },
          false,
        );
        const current = readinessCheckout(ledger, row, task.endpoint);
        if (
          current.dir !== candidate.dir ||
          current.head !== candidate.head ||
          current.registered !== candidate.registered
        )
          throw new Error("Attached checkout changed during readiness check.");
        for (const gap of result.missing) gaps.add(redactUiText(gap));
      } catch {
        gaps.add(redactUiText(`${row.repo}:${row.branch}: Readiness unavailable for current attachment`));
      }
    }
  } catch {
    gaps.add("Readiness unavailable for this ledger.");
  }
  return [...gaps];
}

/** Project navigation without opening or modifying any resource. */
export async function readNavigation(rootOnly: boolean) {
  const root = currentRoot();
  if (rootOnly) return { workbench_root: root };
  const url = await observatory(root);
  if (!existsSync(ledgerDbPath(root)))
    return { workbench_root: root, tasks: [], parents: [], observatory: url };
  const ledger = new Ledger(root, { readonly: true });
  try {
    const rows = ledger.db
      .query<TaskRecord, []>(
        "SELECT * FROM tasks WHERE status IN ('OPEN','HANDED_OFF') ORDER BY updated_at DESC, task_id",
      )
      .all();
    const tasks = rows.map((row) => ({
      task_id: row.task_id,
      parent_task_id: row.parent_task_id ?? null,
      title: redactUiText(row.title),
      status: row.status,
      endpoint: row.endpoint,
      verification_depth: row.verification_depth,
      open_blockers: row.open_blockers,
      updated_at: row.updated_at,
      gaps: readinessGaps(ledger, row),
      resources: taskResources(ledger, row, url),
    }));
    return {
      workbench_root: root,
      tasks,
      parents: tasks.filter((task) => !task.parent_task_id),
      observatory: url,
    };
  } finally {
    ledger.closeDb();
  }
}
