function hasIdLength(value: unknown): value is string {
  return typeof value === "string" && value.length >= 1 && value.length <= 200;
}

/** Session registry IDs and names start with an alphanumeric character. */
export function isSessionId(value: unknown): value is string {
  return hasIdLength(value) && /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(value);
}

/** Rex submission identities also accept leading separators and colons. */
export function isSubmissionId(value: unknown): value is string {
  return hasIdLength(value) && !/[^a-zA-Z0-9_:-]/.test(value);
}
