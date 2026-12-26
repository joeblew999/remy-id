CREATE TABLE `notes` (
	`id` text PRIMARY KEY NOT NULL,
	`user_sub` text NOT NULL,
	`text` text NOT NULL,
	`created_at` integer NOT NULL
);
