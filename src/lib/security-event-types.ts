// The notice format Remy ID sends apps about an identity (plans/identity-lifecycle.md): Security
// Event Tokens (RFC 8417) with OpenID RISC event types, Shared Signals style subjects (RFC 9493
// iss_sub) and push delivery over HTTP (RFC 8935). Pure data, safe for the browser, CLI and tests.

/** RISC event types Remy ID sends (the last path segment of each event URI). */
export const SECURITY_EVENT_TYPES = [
  "account-disabled",
  "account-enabled",
  "account-purged",
] as const;
export type SecurityEventType = (typeof SECURITY_EVENT_TYPES)[number];

export const RISC_EVENT_TYPE_BASE = "https://schemas.openid.net/secevent/risc/event-type/";

/** The full event URI used as the key in a SET's `events` claim. */
export function riscEventUri(type: SecurityEventType): string {
  return `${RISC_EVENT_TYPE_BASE}${type}`;
}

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
};

/** How long Remy ID keeps retrying a notice an app did not accept. */
export const DELIVERY_RETRY_HOURS = 24;
