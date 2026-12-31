import type { Instance } from "../../instance-registry/registry";
import { redactUiValue } from "../../instance-registry/response-redaction";
import { listArtifacts, readArtifact, readArtifactMedia } from "./artifacts";
import { gitChanges } from "../changes/index";
import { instanceCost, taskCost } from "./cost-response";
import { invalidRequest, notFound, taskNotFound } from "./http-error";
import { projectMarkdown } from "../markdown/project";
import { withMaterializedLedger } from "../projections/ledger-reader";
import { events, verifyChain } from "../projections/projections";
import { listSessions } from "../sessions/sessions";
import { sessionTranscript, transcriptOptions } from "../sessions/transcript";
import { decodePart, taskId, query, eventQuery } from "./validation";
import { json, jsonResponse, sessionsResponse, securityHeaders } from "./response";
function taskResponse(url: URL, root: string, rawId: string, resource: string): Response {
  const id = taskId(rawId);
  const changes = resource === "changes" || resource === "diff";
  const file = resource === "artifact" || resource === "artifact-media";
  const eventOptions = resource === "events" ? eventQuery(url) : null;
  const params = eventOptions
    ? null
    : query(
        url,
        file
          ? ["scope", "path"]
          : changes
            ? ["repo", "mode", "commit", ...(resource === "diff" ? ["path"] : [])]
            : [],
      );
  const scope = params?.get("scope");
  const path = params?.get("path");
  if (file && (!scope || !path)) throw invalidRequest();
  if (!changes && !file && !["events", "verify-chain", "artifacts", "cost"].includes(resource))
    throw notFound();
  const result = withMaterializedLedger(root, (ledger) => {
    if (!ledger.getTask(id)) throw taskNotFound();
    if (resource === "verify-chain") return verifyChain(ledger, id);
    if (eventOptions) return events(ledger, id, eventOptions);
    if (changes) return gitChanges(ledger, id, params!, resource === "diff");
    return null;
  });
  if (changes) return jsonResponse(result, 200);
  if (resource === "cost") return jsonResponse(taskCost(root, id), 200);
  if (resource === "artifacts") return json(listArtifacts(root, id));
  if (resource === "artifact") {
    const artifact = readArtifact(root, id, scope!, path!);
    const safe = redactUiValue(artifact) as typeof artifact;
    if ("text" in safe && typeof safe.text === "string" && /\.m(?:d|arkdown)$/i.test(path!)) {
      const markdown = projectMarkdown(safe.text);
      if (markdown !== undefined) return jsonResponse({ ...safe, markdown }, 200);
    }
    return jsonResponse(safe, 200);
  }
  if (resource === "artifact-media") {
    const { mime, bytes } = readArtifactMedia(root, id, scope!, path!);
    return new Response(bytes, {
      headers: { ...securityHeaders, "Cache-Control": "no-store", "Content-Type": mime },
    });
  }
  return json(result);
}

/** Resolve session authorization through the same task-scoped request entry as other task resources. */
function taskSessionsResponse(url: URL, instance: Instance, rawTask: string, rest: string[]): Response {
  if (!rest.length) {
    query(url, []);
    return sessionsResponse(listSessions(instance, taskId(rawTask)));
  }
  if (rest.length !== 2 || !rest[0] || rest[1] !== "transcript") throw notFound();
  const id = taskId(rawTask);
  const session = decodePart(rest[0]);
  if (/[\/\\\0]/.test(session) || session === "." || session === "..") throw invalidRequest();
  const options = transcriptOptions(query(url, ["view", "cursor", "limit", "q", "kind"]));
  return jsonResponse(sessionTranscript(instance, id, session, options), 200);
}

/** Dispatch only the fixed legacy resources inside the isolated background process. */
export function backgroundResponse(
  instance: Instance,
  resource: string,
  params: { taskId?: string; query?: string; session?: string },
): Response {
  const url = new URL("http://localhost/" + (params.query ?? ""));
  const id = params.taskId;
  if (resource === "cost" && id === undefined)
    return jsonResponse(instanceCost(instance.root, query(url, ["days"]).get("days")), 200);
  if (id === undefined) throw invalidRequest();
  if (resource === "sessions") return taskSessionsResponse(url, instance, id, []);
  if (resource === "transcript" && params.session !== undefined)
    return taskSessionsResponse(url, instance, id, [params.session, "transcript"]);
  return taskResponse(url, instance.root, id, resource);
}
