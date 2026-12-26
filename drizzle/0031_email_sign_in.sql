CREATE TABLE `account_email` (
	`user_id` text PRIMARY KEY NOT NULL,
	`email` text NOT NULL,
	`verified_at` text NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `account_email_address` ON `account_email` (`email`);--> statement-breakpoint
CREATE TABLE `email_links` (
	`id` text PRIMARY KEY NOT NULL,
	`email` text NOT NULL,
	`user_id` text,
	`expires_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `email_link_address` ON `email_links` (`email`);--> statement-breakpoint
CREATE INDEX `email_link_user` ON `email_links` (`user_id`);--> statement-breakpoint
CREATE INDEX `email_link_expires` ON `email_links` (`expires_at`);--> statement-breakpoint
CREATE TABLE `terms_acceptance` (
	`id` text PRIMARY KEY NOT NULL,
	`account` text NOT NULL,
	`version` text NOT NULL,
	`words` text NOT NULL,
	`language` text NOT NULL,
	`accepted_at` text NOT NULL,
	`closed_at` text
);
--> statement-breakpoint
CREATE UNIQUE INDEX `terms_account_version` ON `terms_acceptance` (`account`,`version`);--> statement-breakpoint
CREATE INDEX `terms_closed` ON `terms_acceptance` (`closed_at`);