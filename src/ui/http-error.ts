/** An HTTP failure with a fixed, display-safe message and a retry hint. */
export class UiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly retryable = false,
  ) {
    super(message);
  }
}

/** Report an input failure without echoing any portion of the request. */
export function invalidRequest(message = "Check the request parameters.") {
  return new UiError(400, "invalid_request", message);
}

/** Report an unknown resource without disclosing which filesystem path was checked. */
export function notFound(message = "The requested resource was not found.") {
  return new UiError(404, "not_found", message);
}

/** Report an access failure without exposing file or request details. */
export function forbidden() {
  return new UiError(403, "forbidden", "Access is not allowed.");
}
