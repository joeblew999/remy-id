// Turns oRPC client errors into the words admin pages and the CLI show (shared by Web and CLI).
// oRPC errors carry `code` ("UNAUTHORIZED", "FORBIDDEN", "NOT_FOUND", ...) and a human `message`.

export type AccessProblem = "signed_out" | "forbidden";

function stringField(value: unknown, key: "code" | "message"): string | null {
  if (typeof value !== "object" || value === null) {
    return null;
  }
  if (key === "code" && "code" in value && typeof value.code === "string") {
    return value.code;
  }
  if (key === "message" && "message" in value && typeof value.message === "string") {
    return value.message;
  }
  return null;
}

function issueMessages(error: unknown): Array<string> {
  if (typeof error !== "object" || error === null || !("data" in error)) {
    return [];
  }
  const { data } = error;
  if (typeof data !== "object" || data === null || !("issues" in data)) {
    return [];
  }
  const { issues } = data;
  if (!Array.isArray(issues)) {
    return [];
  }
  const list: Array<unknown> = issues;
  return list.flatMap((issue) => {
    const text = stringField(issue, "message");
    return text ? [text] : [];
  });
}

/** "signed_out" for UNAUTHORIZED, "forbidden" for FORBIDDEN (not in ADMIN_EMAILS), else null. */
export function rpcAccessProblem(error: unknown): AccessProblem | null {
  const code = stringField(error, "code");
  if (code === "UNAUTHORIZED") {
    return "signed_out";
  }
  if (code === "FORBIDDEN") {
    return "forbidden";
  }
  return null;
}

/** Human message from an oRPC error (validation issues are appended), with a fallback. */
export function rpcErrorMessage(error: unknown, fallback = "Something went wrong."): string {
  const message = stringField(error, "message");
  if (!message) {
    return fallback;
  }
  const details = issueMessages(error);
  return details.length > 0 ? `${message}: ${details.join("; ")}` : message;
}
