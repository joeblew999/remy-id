CREATE TABLE `app` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`webClientId` text,
	`nativeClientId` text,
	`desktopLoopback` integer,
	`createdAt` integer NOT NULL,
	`updatedAt` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `app_platform` (
	`appId` text NOT NULL,
	`platform` text NOT NULL,
	`identifier` text NOT NULL,
	`apple` integer DEFAULT 0 NOT NULL,
	`googleClientIds` text DEFAULT '[]' NOT NULL,
	`certSha1s` text DEFAULT '[]' NOT NULL,
	PRIMARY KEY(`appId`, `platform`)
);
--> statement-breakpoint
CREATE UNIQUE INDEX `app_platform_identifier_idx` ON `app_platform` (`platform`,`identifier`);--> statement-breakpoint
CREATE TABLE `apple_grant` (
	`userId` text NOT NULL,
	`appleClientId` text NOT NULL,
	`refreshToken` text NOT NULL,
	`updatedAt` integer NOT NULL,
	PRIMARY KEY(`userId`, `appleClientId`)
);
--> statement-breakpoint
CREATE INDEX `apple_grant_client_idx` ON `apple_grant` (`appleClientId`);--> statement-breakpoint
CREATE TABLE `provider_revocation` (
	`id` text PRIMARY KEY NOT NULL,
	`provider` text NOT NULL,
	`clientId` text NOT NULL,
	`token` text NOT NULL,
	`tokenTypeHint` text NOT NULL,
	`userId` text NOT NULL,
	`email` text,
	`attempts` integer DEFAULT 0 NOT NULL,
	`lastError` text,
	`createdAt` integer NOT NULL,
	`lastAttemptAt` integer,
	`nextAttemptAt` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `provider_revocation_due_idx` ON `provider_revocation` (`nextAttemptAt`);--> statement-breakpoint
CREATE TABLE `token_exchange_redemption` (
	`key` text PRIMARY KEY NOT NULL,
	`clientId` text NOT NULL,
	`expiresAt` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `token_exchange_redemption_expires_idx` ON `token_exchange_redemption` (`expiresAt`);--> statement-breakpoint
CREATE INDEX `token_exchange_redemption_client_idx` ON `token_exchange_redemption` (`clientId`);