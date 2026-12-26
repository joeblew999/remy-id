CREATE TABLE `devices` (
	`id` text PRIMARY KEY NOT NULL,
	`user_sub` text NOT NULL,
	`platform` text NOT NULL,
	`token` text NOT NULL,
	`model` text NOT NULL,
	`updated_at` integer NOT NULL
);
