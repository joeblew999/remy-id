-- void:allow-destructive
-- Only destructive statement: audit_log_createdAt_idx is replaced by audit_log_createdAt_id_idx
-- below (createdAt, id). Dropping an index deletes no rows.
DROP INDEX `audit_log_createdAt_idx`;--> statement-breakpoint
CREATE INDEX `audit_log_createdAt_id_idx` ON `audit_log` (`createdAt`,`id`);--> statement-breakpoint
CREATE INDEX `account_providerId_accountId_idx` ON `account` (`providerId`,`accountId`);--> statement-breakpoint
CREATE INDEX `oauthAccessToken_expiresAt_idx` ON `oauthAccessToken` (`expiresAt`);--> statement-breakpoint
CREATE INDEX `oauthRefreshToken_expiresAt_idx` ON `oauthRefreshToken` (`expiresAt`);--> statement-breakpoint
CREATE INDEX `session_expiresAt_idx` ON `session` (`expiresAt`);--> statement-breakpoint
CREATE INDEX `user_createdAt_idx` ON `user` (`createdAt`);--> statement-breakpoint
CREATE INDEX `verification_expiresAt_idx` ON `verification` (`expiresAt`);