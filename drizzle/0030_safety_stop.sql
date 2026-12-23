CREATE TABLE `safety_check` (
	`id` text PRIMARY KEY NOT NULL,
	`trip_id` text NOT NULL,
	`which` text NOT NULL,
	`state` text NOT NULL,
	`first_at` integer NOT NULL,
	`at` integer NOT NULL,
	`seen` text NOT NULL,
	`issued` text,
	`source_late` integer,
	`stop_id` text
);
--> statement-breakpoint
CREATE INDEX `safety_check_trip` ON `safety_check` (`trip_id`);--> statement-breakpoint
CREATE TABLE `safety_stop` (
	`id` text PRIMARY KEY NOT NULL,
	`kind` text NOT NULL,
	`open` text,
	`at` integer NOT NULL,
	`seen` text NOT NULL,
	`trip_id` text,
	`set_by` text,
	`told_at` integer,
	`told` integer DEFAULT 0 NOT NULL,
	`cause` text,
	`restarted_at` integer,
	`restarted_by` text,
	`test_id` text
);
--> statement-breakpoint
CREATE UNIQUE INDEX `safety_stop_open` ON `safety_stop` (`open`);--> statement-breakpoint
CREATE TABLE `safety_test` (
	`id` text PRIMARY KEY NOT NULL,
	`at` integer NOT NULL,
	`set_by` text NOT NULL,
	`passed` integer NOT NULL,
	`arrived` text NOT NULL
);
--> statement-breakpoint
ALTER TABLE `bar_reports` ADD `restriction_since` integer;--> statement-breakpoint
ALTER TABLE `bar_reports` ADD `restriction_seen` integer;--> statement-breakpoint
ALTER TABLE `bar_reports` ADD `restriction_past` text;