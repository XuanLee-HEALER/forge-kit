import { findWorkbenchRoot, loadDbEnvironments, loadWorkbenchConfig } from "./config";
import { redactSecrets } from "./shared/redact";
import { inspectShell } from "./shared/shell-ast";
import { sqlClientInput } from "./shared/sql-client";

export function summarizeCommand(
  cmd: string,
  workbenchRoot?: string,
): { env: string; action: string; target: string; redacted: string } {
  const redacted = redactSecrets(cmd).trim();
  const root = workbenchRoot ?? findWorkbenchRoot();
  const cfg = loadWorkbenchConfig(root);
  const envs = loadDbEnvironments(root);

  let envLabel = "";
  for (const [name, entry] of Object.entries(envs)) {
    if (entry.host && entry.host !== "localhost" && cmd.includes(entry.host)) {
      envLabel = `${name} DB`;
      break;
    }
  }
  if (!envLabel) {
    for (const h of cfg.guard.prod_db_hosts) {
      if (h && cmd.includes(h)) {
        envLabel = "prod DB";
        break;
      }
    }
  }

  let action = "";
  let target = "";

  let sql: NonNullable<ReturnType<typeof sqlClientInput>>[] = [];
  try {
    sql = inspectShell(cmd, process.cwd()).flatMap(call => sqlClientInput(call) ?? []);
  } catch {
    // Keep the redacted command as the summary if the shell parse fails.
  }
  if (sql.length) {
    const unsafe = sql.find(input => !input.classification.readOnly || input.unknownConnection || input.dynamic);
    const first = unsafe ?? sql[0];
    const {verb, target: table} = first.classification;
    const file = first.files[0];
    const access = first.unknownConnection || first.dynamic ? "needs verification" : unsafe ? "write" : "read";
    target = table ?? file ?? "";
    if (file && !verb) action = `exec file ${file} (${access})`;
    else action = `${verb ?? "SQL"}${table ? " " + table : ""} (${access})`;
  } else if (/\bkubectl\b/.test(redacted)) {
    const ns = redacted.match(/(?:-n|--namespace)(?:\s+|=)([^\s]+)/);
    envLabel = ns ? `k8s:${ns[1]}` : "k8s";
    const km = redacted.match(/\bkubectl\s+(?:(?:-\S+(?:\s+\S+)?)\s+)*([a-z-]+)(?:\s+([^\s-][^\s]*))?/);
    if (km) {
      action = `kubectl ${km[1]}${km[2] ? " " + km[2] : ""}`;
      target = km[2] ?? "";
    }
  }

  if (!action) {
    const firstLine = redacted.split("\n")[0] ?? redacted;
    action = firstLine.length > 120 ? `${firstLine.slice(0, 117)}...` : firstLine;
  }

  return { env: redactSecrets(envLabel), action: redactSecrets(action), target: redactSecrets(target), redacted };
}

export async function runCmdFmtCli(): Promise<void> {
  const raw = await Bun.stdin.text();
  const oneline = process.argv.includes("--oneline");
  try {
    const data = JSON.parse(raw) as {
      tool_name?: string;
      tool_input?: { command?: string; cmd?: string };
    };
    const cmd = data.tool_input?.command ?? data.tool_input?.cmd ?? "";
    const summary = summarizeCommand(cmd);
    if (oneline) {
      console.log([summary.env, summary.action].filter(Boolean).join(" · "));
    } else {
      console.log(JSON.stringify(summary));
    }
  } catch {
    console.log(redactSecrets(raw));
  }
}
