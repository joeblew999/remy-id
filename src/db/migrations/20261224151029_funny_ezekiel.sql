CREATE TABLE `registration_credential` (
	`id` text PRIMARY KEY NOT NULL,
	`clientId` text NOT NULL,
	`tokenHash` text NOT NULL,
	`label` text,
	`createdAt` integer NOT NULL,
	`createdBy` text,
	`lastUsedAt` integer,
	`revokedAt` integer,
	`revokedBy` text
);
--> statement-breakpoint
CREATE UNIQUE INDEX `registration_credential_tokenHash_idx` ON `registration_credential` (`tokenHash`);--> statement-breakpoint
CREATE INDEX `registration_credential_createdAt_id_idx` ON `registration_credential` (`createdAt`,`id`);--> statement-breakpoint
CREATE INDEX `registration_credential_clientId_createdAt_id_idx` ON `registration_credential` (`clientId`,`createdAt`,`id`);--> statement-breakpoint
ALTER TABLE `client_policy` ADD `firstParty` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
-- Every client registered before the first-party flag keeps the `staff` claim it always had
-- (plans/product.md stage 7): one policy row each, marked first party. New registrations start at 0.
-- remy-id:allow-rebuild oauthClient stays small (staff register each client by hand): this copies one row per client, not per person.
INSERT INTO `client_policy` (`clientId`, `staffOnly`, `testSignIn`, `firstParty`, `updatedAt`) SELECT `clientId`, 0, 0, 1, CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER) FROM `oauthClient` WHERE true ON CONFLICT(`clientId`) DO UPDATE SET `firstParty` = 1;
