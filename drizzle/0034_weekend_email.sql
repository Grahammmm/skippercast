CREATE TABLE `weekend_email` (
	`id` text PRIMARY KEY NOT NULL,
	`account` text NOT NULL,
	`port` text NOT NULL,
	`language` text NOT NULL,
	`version` text NOT NULL,
	`words` text NOT NULL,
	`agreed_at` text NOT NULL,
	`ended_at` text,
	`closed_at` text,
	`unnoted` text
);
--> statement-breakpoint
CREATE UNIQUE INDEX `weekend_email_account` ON `weekend_email` (`account`) WHERE ended_at IS NULL;--> statement-breakpoint
CREATE INDEX `weekend_email_port` ON `weekend_email` (`port`,`account`) WHERE ended_at IS NULL;--> statement-breakpoint
CREATE INDEX `weekend_email_closed` ON `weekend_email` (`closed_at`);--> statement-breakpoint
CREATE TABLE `weekend_sent` (
	`account` text NOT NULL,
	`week` text NOT NULL,
	`port` text NOT NULL,
	`number` integer,
	`at` integer NOT NULL,
	PRIMARY KEY(`account`, `week`)
);
--> statement-breakpoint
CREATE INDEX `weekend_sent_at` ON `weekend_sent` (`at`);--> statement-breakpoint
CREATE TABLE `weekend_text` (
	`number` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`kind` text NOT NULL,
	`week` text NOT NULL,
	`port` text NOT NULL,
	`posted` text NOT NULL,
	`forecast_at` integer NOT NULL,
	`oldest_run` integer NOT NULL,
	`letters` text NOT NULL,
	`made_at` integer NOT NULL,
	`told_at` integer,
	`approved_at` integer
);
--> statement-breakpoint
CREATE UNIQUE INDEX `weekend_text_words` ON `weekend_text` (`posted`) WHERE kind='words';