// Remy ID's scope vocabulary (plans/scopes.md): the one list every access decision points at.
//   - Each oRPC procedure's access rule names one of these scopes (src/contract/access.ts).
//   - Who holds which scopes: src/lib/access.ts (browser sessions, the signed CLI, MCP tokens).
//   - Which scopes may ride on an OAuth token for the MCP connector (`bearer`), the MCP tool
//     hints (`annotationsFor(kind)`) and the words on /consent (`consent`) come from here too.
// Plain data, browser-safe: the consent page and the account/admin pages import it.

/** The OpenID Connect scopes every Remy app asks for (not Remy ID capabilities). */
export const OIDC_SCOPES = ["openid", "profile", "email", "offline_access"] as const;
export type OidcScope = (typeof OIDC_SCOPES)[number];

/** read: changes nothing · write: changes something reversibly · destructive: can't be undone. */
export type ScopeKind = "read" | "write" | "destructive";
/** self: every browser session holds it for its own account · admin: staff and the signed CLI. */
export type ScopeHolder = "admin" | "self";
/**
 * Whether the scope may be granted on an OAuth access token for the MCP connector (remy-id-mcp):
 * default (granted when the connector is set up), opt-in (`bun run setup mcp -- --grant <scope>`),
 * never (browser and terminal only).
 */
export type BearerPolicy = "default" | "opt-in" | "never";

/** What the consent screen says when an app asks for the scope. */
export interface ConsentText {
  title: string;
  detail: string;
}

export interface ScopeInfo {
  kind: ScopeKind;
  holder: ScopeHolder;
  bearer: BearerPolicy;
  /** Shown on /consent; null for scopes that never reach a consent screen. */
  consent: ConsentText | null;
}

export const SCOPES = {
  "account:read": { kind: "read", holder: "self", bearer: "never", consent: null },
  "account:write": { kind: "write", holder: "self", bearer: "never", consent: null },
  "setup:read": {
    kind: "read",
    holder: "admin",
    bearer: "default",
    consent: {
      title: "View Remy ID's setup",
      detail:
        "See which sign-in methods and settings are set up, and what to do next. Does not include secret values.",
    },
  },
  "setup:write": {
    kind: "write",
    holder: "admin",
    bearer: "default",
    consent: {
      title: "Turn setup items back on",
      detail: "Turn a removed setup item, such as email sign-in codes, back on.",
    },
  },
  "setup:remove": {
    kind: "destructive",
    holder: "admin",
    bearer: "default",
    consent: {
      title: "Remove setup items",
      detail:
        "Undo a setup item, such as turning off email sign-in codes or removing this connector's own registration.",
    },
  },
  "clients:read": {
    kind: "read",
    holder: "admin",
    bearer: "default",
    consent: {
      title: "View OAuth clients",
      detail:
        "View the apps registered with Remy ID, with their addresses and permissions. Does not include their secrets.",
    },
  },
  "clients:write": { kind: "write", holder: "admin", bearer: "never", consent: null },
  "clients:delete": {
    kind: "destructive",
    holder: "admin",
    bearer: "opt-in",
    consent: {
      title: "Delete disabled OAuth clients",
      detail:
        "Delete an app's OAuth client after it has been disabled. Everyone is signed out of that app.",
    },
  },
  // The "add app" item (plans/mobile-sign-in.md): adding and changing an app is a person's
  // decision in the Web admin or the CLI; listing and checking ride on the connector by default;
  // removing (clients already disabled) only when granted.
  "apps:read": {
    kind: "read",
    holder: "admin",
    bearer: "default",
    consent: {
      title: "View Remy apps",
      detail:
        "View the Remy apps set up for sign-in on phones and computers, and check them with Apple. Does not include secrets.",
    },
  },
  "apps:write": { kind: "write", holder: "admin", bearer: "never", consent: null },
  "apps:remove": {
    kind: "destructive",
    holder: "admin",
    bearer: "opt-in",
    consent: {
      title: "Remove Remy apps",
      detail: "Remove an app after it has been disabled. Everyone is signed out of that app.",
    },
  },
  "users:read": {
    kind: "read",
    holder: "admin",
    bearer: "default",
    consent: {
      title: "View users and sessions",
      detail:
        "View Remy ID accounts with their email address, staff status, sessions and last activity.",
    },
  },
  "users:revoke": { kind: "destructive", holder: "admin", bearer: "never", consent: null },
  // Disable/enable a Remy ID everywhere (it revokes sessions, like users:revoke) and delete a
  // disabled one: a human decision in the Web admin or CLI, never on an MCP token
  // (plans/identity-lifecycle.md).
  "users:disable": { kind: "destructive", holder: "admin", bearer: "never", consent: null },
  "users:delete": { kind: "destructive", holder: "admin", bearer: "never", consent: null },
  // Merge two Remy IDs of one person (plans/mobile-sign-in.md, "One person, several sign-in
  // methods"): the merged one is deleted and its apps told, so a person decides, never a token.
  "users:merge": { kind: "destructive", holder: "admin", bearer: "never", consent: null },
  // Staff added and removed in /admin/users (plans/product.md stage 8): who may manage Remy ID is
  // a person's decision, never a token's. Listing staff is users:read.
  "staff:write": { kind: "write", holder: "admin", bearer: "never", consent: null },
  "staff:remove": { kind: "destructive", holder: "admin", bearer: "never", consent: null },
  "audit:read": {
    kind: "read",
    holder: "admin",
    bearer: "default",
    consent: {
      title: "View the audit log",
      detail: "View sign-in events and changes made by administrators.",
    },
  },
  "audit:prune": { kind: "destructive", holder: "admin", bearer: "never", consent: null },
  "keys:read": {
    kind: "read",
    holder: "admin",
    bearer: "default",
    consent: {
      title: "View signing keys",
      detail: "View signing key IDs, dates and status. Does not include private keys.",
    },
  },
  "keys:write": { kind: "write", holder: "admin", bearer: "never", consent: null },
  "keys:prune": { kind: "destructive", holder: "admin", bearer: "never", consent: null },
  // Revoke a compromised signing key at once (every token it signed stops verifying): a person's
  // decision in the Web admin or the CLI, never on an MCP token.
  "keys:revoke": { kind: "destructive", holder: "admin", bearer: "never", consent: null },
} as const satisfies Record<string, ScopeInfo>;

type ScopeTable = typeof SCOPES;
export type Scope = keyof ScopeTable;
/** Scopes an OAuth token may carry (default or opt-in). */
export type BearerScope = {
  [S in Scope]: ScopeTable[S]["bearer"] extends "never" ? never : S;
}[Scope];
/** Scopes that never ride on a token: browser sessions and the signed CLI only. */
export type NonBearerScope = Exclude<Scope, BearerScope>;

export function isScope(value: string): value is Scope {
  return Object.hasOwn(SCOPES, value);
}

export function scopeInfo(scope: Scope): ScopeInfo {
  return SCOPES[scope];
}

/** Every Remy ID scope, in table order. */
export const ALL_SCOPES: ReadonlyArray<Scope> = Object.keys(SCOPES).filter(isScope);

export function isBearerScope(scope: Scope): scope is BearerScope {
  return SCOPES[scope].bearer !== "never";
}

export const ADMIN_SCOPES: ReadonlyArray<Scope> = ALL_SCOPES.filter(
  (s) => SCOPES[s].holder === "admin",
);
export const SELF_SCOPES: ReadonlyArray<Scope> = ALL_SCOPES.filter(
  (s) => SCOPES[s].holder === "self",
);
/** The scopes a token for the MCP connector may carry (registered on remy-id-mcp). */
export const BEARER_SCOPES: ReadonlyArray<BearerScope> = ALL_SCOPES.filter(isBearerScope);
/** What `bun run setup mcp` grants the connector unless told otherwise. */
export const DEFAULT_CONNECTOR_SCOPES: ReadonlyArray<BearerScope> = BEARER_SCOPES.filter(
  (s) => SCOPES[s].bearer === "default",
);
/** Granted only with `bun run setup mcp -- --grant <scope>`. */
export const OPT_IN_CONNECTOR_SCOPES: ReadonlyArray<BearerScope> = BEARER_SCOPES.filter(
  (s) => SCOPES[s].bearer === "opt-in",
);

export type ConnectorScopes =
  | { ok: true; scopes: Array<string>; remy: Array<BearerScope> }
  | { ok: false; problem: string };

/**
 * What `bun run setup mcp` registers the MCP connector (remy-id-mcp) for: the OIDC scopes plus its
 * Remy ID scopes. A client that has some keeps them (a scope revoked once stays revoked); a new one,
 * or one registered before scopes existed, starts from DEFAULT_CONNECTOR_SCOPES. Then
 * `--grant <scope>` adds and `--revoke <scope>` removes, token scopes only.
 */
export function connectorScopes(
  current: ReadonlyArray<string>,
  change: { grant: ReadonlyArray<string>; revoke: ReadonlyArray<string> },
): ConnectorScopes {
  for (const scope of [...change.grant, ...change.revoke]) {
    if (!isScope(scope) || !isBearerScope(scope)) {
      return {
        ok: false,
        problem: `${scope} is not a scope an MCP token may carry (one of: ${BEARER_SCOPES.join(", ")})`,
      };
    }
  }
  const held = current.filter(isScope).filter(isBearerScope);
  const start = held.length > 0 ? held : DEFAULT_CONNECTOR_SCOPES;
  const remy = BEARER_SCOPES.filter(
    (scope) =>
      (start.includes(scope) || change.grant.includes(scope)) && !change.revoke.includes(scope),
  );
  return { ok: true, scopes: [...OIDC_SCOPES, ...remy], remy };
}

/** What /consent says for the standard OpenID Connect scopes every app may ask for. */
export const OIDC_CONSENT: Readonly<Record<OidcScope, ConsentText>> = {
  openid: {
    title: "Account ID",
    detail: "Recognise you as the same person each time you sign in.",
  },
  // `profile` also carries the person's language, the `locale` claim (plans/languages.md).
  profile: {
    title: "Display name and language",
    detail: "See your display name and preferred language.",
  },
  email: {
    title: "Verified email address",
    detail: "See your email address and whether it has been verified.",
  },
  offline_access: {
    title: "Stay signed in",
    detail: "Keep you signed in without asking you to sign in again.",
  },
};

function isOidcScope(value: string): value is OidcScope {
  return Object.hasOwn(OIDC_CONSENT, value);
}

/**
 * The words /consent shows for one requested scope: an OIDC scope, a Remy ID scope a token may
 * carry (the MCP connector), else the scope name itself. The English source of /consent's words:
 * src/lib/consent-text.ts gives them in the page's language (tests/consent-text.test.ts keeps
 * the English messages equal to these).
 */
export function consentFor(scope: string): ConsentText {
  if (isOidcScope(scope)) {
    return OIDC_CONSENT[scope];
  }
  const consent = isScope(scope) ? scopeInfo(scope).consent : null;
  return (
    consent ?? { title: scope, detail: "Access basic account information requested by this app." }
  );
}

/** MCP tool hints (the MCP spec's ToolAnnotations), so clients know when to ask the person first. */
export interface McpHints {
  readOnlyHint: boolean;
  destructiveHint?: boolean;
  idempotentHint: boolean;
  openWorldHint: boolean;
}

/** The hints for a tool of this kind (every Remy ID tool is idempotent and closed-world). */
export function annotationsFor(kind: ScopeKind): McpHints {
  if (kind === "read") {
    return { readOnlyHint: true, idempotentHint: true, openWorldHint: false };
  }
  return {
    readOnlyHint: false,
    destructiveHint: kind === "destructive",
    idempotentHint: true,
    openWorldHint: false,
  };
}
