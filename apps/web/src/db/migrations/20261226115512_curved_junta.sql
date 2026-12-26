CREATE TABLE `revoked_users` (
	`user_sub` text PRIMARY KEY NOT NULL,
	`reason` text NOT NULL,
	`revoked_at` integer NOT NULL
);
