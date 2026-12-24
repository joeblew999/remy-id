ALTER TABLE `audit_log` ADD `status` text DEFAULT 'success' NOT NULL;--> statement-breakpoint
ALTER TABLE `audit_log` ADD `code` text;--> statement-breakpoint
ALTER TABLE `audit_log` ADD `procedure` text;--> statement-breakpoint
-- Rows written before the audit door: their outcome was read from words in the action name.
UPDATE `audit_log` SET `status` = 'failed' WHERE instr(`action`, 'failed') > 0 OR instr(`action`, 'denied') > 0 OR instr(`action`, 'blocked') > 0 OR instr(`action`, 'error') > 0;
