// Schemas for the identity lifecycle procedures (plans/identity-lifecycle.md): users.disable,
// users.enable, users.delete, users.merge (src/contract/admin.ts), account.delete (src/contract/account.ts) and
// audit.notices. Kept here so those files only name the procedures. Same shapes for Web, CLI, MCP.
// The notice and revoke rows are derived from their tables in @schema (plans/typed-data.md).
import { providerRevocation, securityEventDelivery } from "@schema";
import { createSelectSchema } from "void/drizzle-zod";
import { z } from "zod";
import { DELIVERY_STATUSES, SECURITY_EVENT_TYPES } from "../lib/auth/security-event-types";
import { CappedCountSchema, PageInputSchema, pageOf } from "./paging";

const AppRefSchema = z.object({ clientId: z.string(), name: z.string() });

/** Who was told (apps with an events URL) and who couldn't be (apps without one). */
const NoticeSummaryShape = {
  notified: z.array(AppRefSchema),
  noEventsUri: z.array(AppRefSchema),
};

export const UserDisableInputSchema = z.object({
  userId: z.string().min(1),
  /** For admins only (audit log); never sent to apps. */
  reason: z.string().max(500).optional(),
});

export const UserDisableResultSchema = z.object({
  ok: z.literal(true),
  userId: z.string(),
  email: z.string(),
  disabledAt: z.number(),
  sessions: z.number(),
  accessTokens: z.number(),
  refreshTokens: z.number(),
  ...NoticeSummaryShape,
});

export const UserRefInputSchema = z.object({ userId: z.string().min(1) });

export const UserEnableResultSchema = z.object({
  ok: z.literal(true),
  userId: z.string(),
  email: z.string(),
  ...NoticeSummaryShape,
});

export const ProviderRevokeSchema = z.object({
  provider: z.string(),
  label: z.string(),
  ok: z.boolean(),
  error: z.string().nullable(),
});

export const UserDeleteResultSchema = z.object({
  ok: z.literal(true),
  userId: z.string(),
  email: z.string(),
  sessions: z.number(),
  accounts: z.number(),
  accessTokens: z.number(),
  refreshTokens: z.number(),
  consents: z.number(),
  providers: z.array(ProviderRevokeSchema),
  ...NoticeSummaryShape,
});

export const UserMergeInputSchema = z.object({
  /** The Remy ID that stays (its `sub` is the one apps keep). */
  keepUserId: z.string().min(1),
  /** The Remy ID merged into it and deleted. */
  mergeUserId: z.string().min(1),
  /** Staff confirmed merging although one of the two is disabled (the second step). */
  includeDisabled: z.boolean().optional(),
});

const UserRefShape = z.object({ userId: z.string(), email: z.string() });

export const UserMergeResultSchema = z.object({
  ok: z.literal(true),
  kept: UserRefShape,
  merged: UserRefShape,
  links: z.number(),
  apps: z.number(),
  sessions: z.number(),
  accessTokens: z.number(),
  refreshTokens: z.number(),
  consents: z.number(),
  ...NoticeSummaryShape,
});

export const AccountDeleteInputSchema = z.object({
  /** The person's own email address, typed to confirm. */
  confirm: z.string().min(1).max(320),
});

export const DeliveryStatusSchema = z.enum(DELIVERY_STATUSES);
export const SecurityEventTypeSchema = z.enum(SECURITY_EVENT_TYPES);

/** `audit.notices` input: a page of notices (src/contract/paging.ts), of one status or all. */
export const NoticeListInputSchema = PageInputSchema.extend({
  status: DeliveryStatusSchema.optional(),
});

/**
 * A notice to an app (a `security_event_delivery` row, never its token), with the app's name, the
 * event and status as their known values, and nextAttemptAt only while it is pending.
 */
export const NoticeSchema = createSelectSchema(securityEventDelivery)
  .pick({
    id: true,
    clientId: true,
    subject: true,
    email: true,
    attempts: true,
    lastStatus: true,
    lastError: true,
    createdAt: true,
    lastAttemptAt: true,
    deliveredAt: true,
  })
  .extend({
    appName: z.string(),
    event: SecurityEventTypeSchema,
    status: DeliveryStatusSchema,
    nextAttemptAt: z.number().nullable(),
  });

/**
 * An Apple revoke a deletion could not finish, retried by the 5-minute cron for 24 hours
 * (src/lib/provider-revocations.ts): a `provider_revocation` row, never its token. `clientId` is
 * the client the token was issued to (Apple: Services ID or an app's bundle id).
 */
export const ProviderRevocationSchema = createSelectSchema(providerRevocation)
  .pick({
    id: true,
    provider: true,
    clientId: true,
    userId: true,
    email: true,
    attempts: true,
    lastError: true,
    createdAt: true,
    lastAttemptAt: true,
    nextAttemptAt: true,
  })
  .extend({ providerLabel: z.string() });

/** A page of notices, newest first, plus counts by status (capped, COUNT_CAP). */
export const NoticeListSchema = pageOf(NoticeSchema).extend({
  /**
   * The oldest provider revokes still being retried after a deletion (at most 50; empty almost
   * always): not paged, they are gone within the 24-hour retry window.
   */
  revocations: z.array(ProviderRevocationSchema).default([]),
  /** Notices matching the status filter (all notices without one). */
  matched: CappedCountSchema,
  summary: z.object({
    pending: CappedCountSchema,
    delivered: CappedCountSchema,
    failed: CappedCountSchema,
    superseded: CappedCountSchema,
  }),
});

export type UserDisableResult = z.infer<typeof UserDisableResultSchema>;
export type UserEnableResult = z.infer<typeof UserEnableResultSchema>;
export type UserDeleteResult = z.infer<typeof UserDeleteResultSchema>;
export type UserMergeResult = z.infer<typeof UserMergeResultSchema>;
export type NoticeItem = z.infer<typeof NoticeSchema>;
export type NoticeList = z.infer<typeof NoticeListSchema>;
export type ProviderRevocationItem = z.infer<typeof ProviderRevocationSchema>;
