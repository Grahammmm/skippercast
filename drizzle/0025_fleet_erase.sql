CREATE TABLE `fleet_do_not_collect` (
	`key` text PRIMARY KEY NOT NULL,
	`kind` text NOT NULL,
	`subject` text NOT NULL
);
--> statement-breakpoint
CREATE INDEX `dnc_subject` ON `fleet_do_not_collect` (`subject`);--> statement-breakpoint
CREATE TABLE `fleet_erasure_jobs` (
	`erasure_id` text NOT NULL,
	`store` text NOT NULL,
	`due_at` text NOT NULL,
	`done_at` text,
	`removed_n` integer,
	`detail_json` text,
	PRIMARY KEY(`erasure_id`, `store`)
);
--> statement-breakpoint
CREATE INDEX `erasure_job_open` ON `fleet_erasure_jobs` (`done_at`,`due_at`);--> statement-breakpoint
CREATE TABLE `fleet_erasures` (
	`id` text PRIMARY KEY NOT NULL,
	`requested_at` text NOT NULL,
	`requested_by` text NOT NULL,
	`rows_n` integer DEFAULT 0 NOT NULL,
	`finished_at` text
);
--> statement-breakpoint
CREATE TABLE `fleet_legal_holds` (
	`vessel_id` text PRIMARY KEY NOT NULL,
	`reason` text NOT NULL,
	`before_json` text NOT NULL,
	`held_at` text NOT NULL,
	`held_by` text NOT NULL,
	`released_at` text,
	`released_by` text
);
