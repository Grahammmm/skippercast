CREATE TABLE `incident_holds` (
	`id` text PRIMARY KEY NOT NULL,
	`trip_id` text,
	`account` text,
	`reason` text NOT NULL,
	`set_by` text NOT NULL,
	`set_at` text NOT NULL,
	`lifted_by` text,
	`lifted_at` text,
	`lift_reason` text
);
--> statement-breakpoint
CREATE INDEX `hold_trip` ON `incident_holds` (`trip_id`);--> statement-breakpoint
CREATE INDEX `hold_account` ON `incident_holds` (`account`);--> statement-breakpoint
CREATE TABLE `kept_records` (
	`id` text PRIMARY KEY NOT NULL,
	`account` text NOT NULL,
	`trip_id` text NOT NULL,
	`source` text NOT NULL,
	`body` text NOT NULL,
	`keep_until` text NOT NULL
);
--> statement-breakpoint
CREATE INDEX `kept_account` ON `kept_records` (`account`);--> statement-breakpoint
CREATE INDEX `kept_trip` ON `kept_records` (`trip_id`);--> statement-breakpoint
CREATE INDEX `kept_until` ON `kept_records` (`keep_until`);--> statement-breakpoint
ALTER TABLE `trips` ADD `terms_version` text;