export interface D1PreparedResult<T = Record<string, unknown>> {
  results?: T[];
}

export interface D1DatabaseLike {
  prepare(query: string): {
    bind(...values: unknown[]): {
      first<T = Record<string, unknown>>(): Promise<T | null>;
      all<T = Record<string, unknown>>(): Promise<D1PreparedResult<T>>;
      run(): Promise<unknown>;
    };
    all<T = Record<string, unknown>>(): Promise<D1PreparedResult<T>>;
  };
}

export interface RemyIdEnv {
  ADMIN_EMAILS?: string;
  BETTER_AUTH_SECRET?: string;
  DB?: D1DatabaseLike;
}

export async function readAdminEmails(fallbackEnv?: RemyIdEnv): Promise<string[]> {
  let raw = fallbackEnv?.ADMIN_EMAILS ?? "";
  try {
    const { env: voidEnv } = await import("void/env");
    const fromVoid = (voidEnv as unknown as { ADMIN_EMAILS?: string }).ADMIN_EMAILS;
    if (fromVoid && fromVoid.trim().length > 0) {
      raw = fromVoid;
    }
  } catch {
    // Fallback to route env when void/env is unavailable.
  }
  return raw
    .split(",")
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean);
}

export async function isAdminEmail(email: string | null | undefined, fallbackEnv?: RemyIdEnv): Promise<boolean> {
  if (!email) {
    return false;
  }
  const allowlist = await readAdminEmails(fallbackEnv);
  return allowlist.includes(email.trim().toLowerCase());
}

export function safeParseStringArray(raw: unknown): string[] {
  if (Array.isArray(raw)) {
    return raw.filter((v): v is string => typeof v === "string");
  }
  if (typeof raw !== "string" || !raw.trim()) {
    return [];
  }
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === "string") : [];
  } catch {
    return [];
  }
}

export function deriveLaunchUrl(postLogoutRedirectUris: string[], redirectUris: string[]): string | null {
  const first = postLogoutRedirectUris[0] ?? redirectUris[0];
  if (!first) {
    return null;
  }
  try {
    return `${new URL(first).origin}/`;
  } catch {
    return null;
  }
}
