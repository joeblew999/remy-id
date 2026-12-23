CREATE TABLE IF NOT EXISTS `runtime_setting` (
	`key` text PRIMARY KEY NOT NULL,
	`value` text NOT NULL,
	`updatedAt` integer NOT NULL,
	`updatedBy` text
);
