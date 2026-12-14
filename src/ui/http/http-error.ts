export type ErrorScope = "instance" | "task" | "session" | "resource";

/** An HTTP failure with a fixed message, a retry hint and an optional snapshot invalidation scope. */
export class UiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly retryable = false,
    readonly scope?: ErrorScope,
  ) {
    super(message);
  }
}

/** Report an input failure without echoing any portion of the request. */
export function invalidRequest(message = "Check the request parameters.") {
  return new UiError(400, "invalid_request", message);
}

/** Report an unknown resource without disclosing which filesystem path was checked. */
export function notFound(message = "The requested resource was not found.", scope?: ErrorScope) {
  return new UiError(404, "not_found", message, false, scope);
}

/** Report task absence for detail requests and all verified task subresources. */
export function taskNotFound() {
  return notFound("The task was not found in this instance.", "task");
}

/** Report an access failure without exposing file or request details. */
export function forbidden(scope?: ErrorScope) {
  return new UiError(403, "forbidden", "Access is not allowed.", false, scope);
}
