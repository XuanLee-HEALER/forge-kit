const invalidIssueId = /[\s\p{Cc},]/u;
const controlCharacter = /\p{Cc}/u;

function validIssueId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && !invalidIssueId.test(value);
}

/** Normalize a supplied CLI list, rejecting invalid IDs before any event is written. */
export function parseOpenIssues(value: string): string[] {
  const ids = value.split(",").map((id) => id.trim());
  if (controlCharacter.test(value) || !ids.every(validIssueId)) {
    throw new Error(
      "--open-issues requires comma-separated nonempty IDs without internal whitespace or control characters",
    );
  }
  return [...new Set(ids)];
}

/** Historical issue lists must match the normalized event format. */
export function validOpenIssues(value: unknown): value is string[] {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.every(validIssueId) &&
    new Set(value).size === value.length
  );
}
