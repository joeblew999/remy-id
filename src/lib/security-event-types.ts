// The notice format Remy ID sends apps about an identity (plans/identity-lifecycle.md): Security
// Event Tokens (RFC 8417) with OpenID RISC event types (plus Remy ID's own `identity-merged`),
// Shared Signals style subjects (RFC 9493 iss_sub) and push delivery over HTTP (RFC 8935). Pure
// data, safe for the browser, CLI and tests.

/** RISC event types Remy ID sends (the last path segment of each event URI). */
export const RISC_EVENT_TYPES = [
  "account-disabled",
  "account-enabled",
  "account-purged",
  // The person's email address changed (account.email.use); apps read the new one from userinfo.
  "identifier-changed",
] as const;
export type RiscEventType = (typeof RISC_EVENT_TYPES)[number];

/**
 * Remy ID's own event types, for what RISC and Shared Signals have no event for: two Remy IDs of one
 * person merged into one (users.merge; plans/mobile-sign-in.md).
 */
export const REMY_ID_EVENT_TYPES = ["identity-merged"] as const;
export type RemyIdEventType = (typeof REMY_ID_EVENT_TYPES)[number];

/** Every event type Remy ID sends. */
export const SECURITY_EVENT_TYPES = [...RISC_EVENT_TYPES, ...REMY_ID_EVENT_TYPES] as const;
export type SecurityEventType = (typeof SECURITY_EVENT_TYPES)[number];

export const RISC_EVENT_TYPE_BASE = "https://schemas.openid.net/secevent/risc/event-type/";
/** Where Remy ID's own event types live (they are names, nothing is served there). */
export const REMY_ID_EVENT_TYPE_BASE = "https://remy-id.ubuntusoftware.net/secevent/";

/** The full URI of a RISC event type. */
export function riscEventUri(type: RiscEventType): string {
  return `${RISC_EVENT_TYPE_BASE}${type}`;
}

function isRemyIdEventType(type: SecurityEventType): type is RemyIdEventType {
  return (REMY_ID_EVENT_TYPES as ReadonlyArray<string>).includes(type);
}

/** The full event URI used as the key in a SET's `events` claim. */
export function securityEventUri(type: SecurityEventType): string {
  return isRemyIdEventType(type) ? `${REMY_ID_EVENT_TYPE_BASE}${type}` : riscEventUri(type);
}

/**
 * Which older undelivered notices (same person, same app) a new one makes pointless. State events
 * replace each other (the app only needs the latest state); a deletion or a merge ends the
 * identity, so it replaces everything; an email change only replaces an older email change.
 */
export const SUPERSEDES: Readonly<Record<SecurityEventType, ReadonlyArray<SecurityEventType>>> = {
  "account-disabled": ["account-disabled", "account-enabled"],
  "account-enabled": ["account-disabled", "account-enabled"],
  "account-purged": SECURITY_EVENT_TYPES,
  "identity-merged": SECURITY_EVENT_TYPES,
  "identifier-changed": ["identifier-changed"],
};

/** JWS `typ` header of every SET (RFC 8417 §2.3), so it can't be mistaken for an id_token. */
export const SET_JWT_TYP = "secevent+jwt";
/** Content-Type of a pushed SET (RFC 8935 §2). */
export const SET_MEDIA_TYPE = "application/secevent+jwt";

/** Delivery states shown to admins (`superseded`: a newer notice about the same person replaced it). */
export const DELIVERY_STATUSES = ["pending", "delivered", "failed", "superseded"] as const;
export type DeliveryStatus = (typeof DELIVERY_STATUSES)[number];

export const DELIVERY_STATUS_LABEL: Record<DeliveryStatus, string> = {
  pending: "Pending",
  delivered: "Delivered",
  failed: "Failed",
  superseded: "Superseded",
};

export const SECURITY_EVENT_LABEL: Record<SecurityEventType, string> = {
  "account-disabled": "Disabled",
  "account-enabled": "Enabled",
  "account-purged": "Deleted",
  "identifier-changed": "Email changed",
  "identity-merged": "Merged",
};

/** "that <person> <phrase>" in an audit entry about a notice an app never accepted. */
export const SECURITY_EVENT_PHRASE: Record<SecurityEventType, string> = {
  "account-disabled": "was disabled",
  "account-enabled": "was enabled",
  "account-purged": "was deleted",
  "identifier-changed": "changed their email address",
  "identity-merged": "was merged into another Remy ID",
};

/** How long Remy ID keeps retrying a notice an app did not accept. */
export const DELIVERY_RETRY_HOURS = 24;
