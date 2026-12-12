import { redactAuditOutputLabels, redactAuditText, sensitiveRuntimeKey } from "../shared/redact";

/** Apply shared audit redaction for plaintext displayed by the UI. */
export function redactUiText(text: string): string {
  return redactAuditOutputLabels(redactAuditText(text));
}

/** Redact strings, sensitive object members, and field names before JSON encoding. */
export function redactUiValue(value: unknown): unknown {
  if (typeof value === "string") return redactUiText(value);
  if (Array.isArray(value)) return value.map(redactUiValue);
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, content]) => [
      redactUiText(key),
      sensitiveRuntimeKey(key) && content != null ? "***" : redactUiValue(content),
    ]),
  );
}
