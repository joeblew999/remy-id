CREATE TABLE `apple_relay_off` (
	`appleSub` text PRIMARY KEY NOT NULL,
	`userId` text NOT NULL,
	`email` text NOT NULL,
	`since` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `apple_relay_off_user_idx` ON `apple_relay_off` (`userId`);