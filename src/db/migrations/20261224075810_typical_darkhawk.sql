CREATE INDEX `audit_log_actorEmail_idx` ON `audit_log` (`actorEmail`);--> statement-breakpoint
CREATE INDEX `audit_log_target_idx` ON `audit_log` (`target`);--> statement-breakpoint
CREATE INDEX `audit_log_action_idx` ON `audit_log` (`action`);--> statement-breakpoint
CREATE INDEX `security_event_delivery_createdAt_idx` ON `security_event_delivery` (`createdAt`);--> statement-breakpoint
CREATE INDEX `security_event_delivery_status_createdAt_idx` ON `security_event_delivery` (`status`,`createdAt`);