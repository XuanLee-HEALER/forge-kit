import { redactAuditText } from "../../shared/redact";
import { indexRollouts, mergedRecords, type SessionFile } from "./rollout-files";
import { usageIdentityKey } from "./rollout-requests";
import { rolloutUsage } from "./rollout-usage";
import type { MirrorIdentity } from "./rollout-usage-types";

/** Read mirror keys only for unambiguous sessions with complete, non-conflicting usage evidence. */
export function readMirrorIdentities(sessions: Set<string>) {
  const result = new Map<string, { mirrors: MirrorIdentity[]; observed: Map<string, string | null> }>();
  const selected = new Map<string, SessionFile[] | null>();
  for (const [id, files] of indexRollouts(() => {})) {
    const session = redactAuditText(id);
    if (sessions.has(session)) selected.set(session, selected.has(session) ? null : files);
  }
  for (const [session, files] of selected) {
    if (!files) continue;
    let incomplete = false;
    const records = mergedRecords(
      files,
      (message) => {
        if (message !== "Duplicate rollout files") incomplete = true;
      },
      () => {
        incomplete = true;
      },
    );
    if (incomplete || !records.length) continue;
    const mirrors: MirrorIdentity[] = [];
    const id = files[0].id!;
    const { increments } = rolloutUsage(
      records,
      id,
      "main",
      (message) => {
        if (message.startsWith("Conflicting")) incomplete = true;
      },
      (mirror) => mirrors.push(mirror),
    );
    if (incomplete) continue;
    const observed = new Map<string, string | null>();
    for (const { identity, ts } of increments) {
      const key = usageIdentityKey(session, identity);
      if (key) observed.set(key, observed.has(key) ? null : ts);
    }
    result.set(session, { mirrors, observed });
  }
  return result;
}
