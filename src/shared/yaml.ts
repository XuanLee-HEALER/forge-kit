import { type Document, parseAllDocuments, parseDocument } from "yaml";

/** Parse for inspection or editing with merge support and a safe diagnostic for the first error. */
export function parseYamlDocument(text: string): Document.Parsed {
  const options = { merge: true, prettyErrors: false, logLevel: "silent" } as const;
  const document = parseDocument(text, options);
  const error = document.errors[0];
  if (error) {
    // Some messages quote malformed tokens even with prettyErrors disabled.
    error.message =
      error.code === "DUPLICATE_KEY" ? "Map keys must be unique" : "Invalid YAML (" + error.code + ")";
    throw error;
  }
  // Silent parseDocument only returns the first document. Check stream boundaries before editing.
  if (
    /(?:^|[\r\n])\uFEFF?(?:---|\.\.\.)(?=[ \t\r\n]|$)/.test(text) &&
    parseAllDocuments(text, options).length > 1
  ) {
    throw new SyntaxError("YAML configuration must contain a single document");
  }
  return document;
}

/** Decode a checked document without echoing invalid alias names or other source tokens. */
export function decodeYamlDocument(document: Document.Parsed): unknown {
  try {
    return document.toJS();
  } catch {
    throw new Error("Invalid YAML value");
  }
}

/** Decode YAML with merge support and unique keys. Empty or comment-only input becomes null. */
export function parseYamlText(text: string): unknown {
  return decodeYamlDocument(parseYamlDocument(text));
}
