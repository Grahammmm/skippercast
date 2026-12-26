CREATE TABLE `plan_consent` (
	`id` text PRIMARY KEY NOT NULL,
	`order_id` text NOT NULL,
	`account` text NOT NULL,
	`version` text NOT NULL,
	`words` text NOT NULL,
	`language` text NOT NULL,
	`agreed_at` text NOT NULL,
	`closed_at` text
);
--> statement-breakpoint
CREATE INDEX `plan_consent_account` ON `plan_consent` (`account`);--> statement-breakpoint
CREATE INDEX `plan_consent_closed` ON `plan_consent` (`closed_at`);--> statement-breakpoint
CREATE TABLE `plan_lapse` (
	`trip_id` text PRIMARY KEY NOT NULL,
	`owner` text NOT NULL,
	`at` integer NOT NULL,
	`seen` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `plan_lapse_owner` ON `plan_lapse` (`owner`);--> statement-breakpoint
CREATE TABLE `plan_message` (
	`key` text PRIMARY KEY NOT NULL,
	`account` text,
	`words` text NOT NULL,
	`at` integer NOT NULL,
	`tries` integer DEFAULT 0 NOT NULL,
	`tried_at` integer,
	`told_at` integer
);
--> statement-breakpoint
CREATE INDEX `plan_message_account` ON `plan_message` (`account`);--> statement-breakpoint
CREATE INDEX `plan_message_open` ON `plan_message` (`at`) WHERE told_at IS NULL;--> statement-breakpoint
CREATE TABLE `plan_order` (
	`id` text PRIMARY KEY NOT NULL,
	`account` text NOT NULL,
	`plan` text NOT NULL,
	`price` integer NOT NULL,
	`covers_day` text,
	`covers_days` integer,
	`refund_until` text NOT NULL,
	`language` text NOT NULL,
	`created_at` integer NOT NULL,
	`paid_at` integer,
	`covers_until` integer,
	`refused` text,
	`ended_at` integer,
	`ended_why` text,
	`refund_cents` integer,
	`refund_all_at` integer
);
--> statement-breakpoint
CREATE INDEX `plan_order_account` ON `plan_order` (`account`);--> statement-breakpoint
CREATE TABLE `plan_stop` (
	`id` text PRIMARY KEY NOT NULL,
	`at` integer NOT NULL,
	`ends_at` integer NOT NULL,
	`reason` text NOT NULL,
	`case_name` text,
	`by_admin` text NOT NULL
);
