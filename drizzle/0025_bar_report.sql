CREATE TABLE `bar_reports` (
	`bar` text PRIMARY KEY NOT NULL,
	`report` text,
	`restriction` text,
	`missing` integer DEFAULT 0 NOT NULL,
	`read_at` text NOT NULL
);
--> statement-breakpoint
ALTER TABLE `trips` ADD `boat_length_ft` real;