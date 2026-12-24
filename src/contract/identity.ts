// Schemas for the identity lifecycle procedures (plans/identity-lifecycle.md): users.disable,
// users.enable, users.delete, users.merge (src/contract/admin.ts), account.delete (src/contract/account.ts) and
// audit.notices. Kept here so those files only name the procedures. Same shapes for Web, CLI, MCP.
import { z } from "zod";
import { DELIVERY_STATUSES, SECURITY_EVENT_TYPES } from "../lib/security-event-types";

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

export const NoticeListInputSchema = z.object({
  status: DeliveryStatusSchema.optional(),
  limit: z.number().int().min(1).max(250).optional(),
});

export const NoticeSchema = z.object({
  id: z.string(),
  clientId: z.string(),
  appName: z.string(),
  event: SecurityEventTypeSchema,
  subject: z.string(),
  email: z.string().nullable(),
  status: DeliveryStatusSchema,
  attempts: z.number(),
  lastStatus: z.number().nullable(),
  lastError: z.string().nullable(),
  createdAt: z.number(),
  lastAttemptAt: z.number().nullable(),
  nextAttemptAt: z.number().nullable(),
  deliveredAt: z.number().nullable(),
});

/**
 * An Apple revoke a deletion could not finish, retried by the 5-minute cron for 24 hours
 * (src/lib/provider-revocations.ts). Never the token.
 */
export const ProviderRevocationSchema = z.object({
  id: z.string(),
  provider: z.string(),
  providerLabel: z.string(),
  /** The client the token was issued to (Apple: Services ID or an app's bundle id). */
  clientId: z.string(),
  userId: z.string(),
  email: z.string().nullable(),
  attempts: z.number(),
  lastError: z.string().nullable(),
  createdAt: z.number(),
  lastAttemptAt: z.number().nullable(),
  nextAttemptAt: z.number(),
});

export const NoticeListSchema = z.object({
  deliveries: z.array(NoticeSchema),
  /** Provider revokes still being retried after a deletion (empty almost always). */
  revocations: z.array(ProviderRevocationSchema).default([]),
  matched: z.number(),
  summary: z.object({
    pending: z.number(),
    delivered: z.number(),
    failed: z.number(),
    superseded: z.number(),
  }),
});

export type UserDisableResult = z.infer<typeof UserDisableResultSchema>;
export type UserEnableResult = z.infer<typeof UserEnableResultSchema>;
export type UserDeleteResult = z.infer<typeof UserDeleteResultSchema>;
export type UserMergeResult = z.infer<typeof UserMergeResultSchema>;
export type NoticeItem = z.infer<typeof NoticeSchema>;
export type NoticeList = z.infer<typeof NoticeListSchema>;
export type ProviderRevocationItem = z.infer<typeof ProviderRevocationSchema>;
