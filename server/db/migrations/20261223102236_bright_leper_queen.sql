CREATE TABLE IF NOT EXISTS `client_event_receiver` (
	`clientId` text PRIMARY KEY NOT NULL,
	`eventsUri` text NOT NULL,
	`updatedAt` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `disabled_user` (
	`userId` text PRIMARY KEY NOT NULL,
	`disabledAt` integer NOT NULL,
	`disabledBy` text,
	`reason` text
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `security_event_delivery` (
	`id` text PRIMARY KEY NOT NULL,
	`clientId` text NOT NULL,
	`event` text NOT NULL,
	`subject` text NOT NULL,
	`email` text,
	`token` text NOT NULL,
	`status` text NOT NULL,
	`attempts` integer DEFAULT 0 NOT NULL,
	`lastStatus` integer,
	`lastError` text,
	`createdAt` integer NOT NULL,
	`lastAttemptAt` integer,
	`nextAttemptAt` integer NOT NULL,
	`deliveredAt` integer
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `security_event_delivery_due_idx` ON `security_event_delivery` (`status`,`nextAttemptAt`);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `security_event_delivery_subject_idx` ON `security_event_delivery` (`clientId`,`subject`);--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `user_client_link` (
	`userId` text NOT NULL,
	`clientId` text NOT NULL,
	`firstSeenAt` integer NOT NULL,
	`lastSeenAt` integer NOT NULL,
	PRIMARY KEY(`userId`, `clientId`)
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `user_client_link_clientId_idx` ON `user_client_link` (`clientId`);