CREATE TABLE `feed_host_calls` (
	`id` text PRIMARY KEY NOT NULL,
	`at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `feed_host_call_at` ON `feed_host_calls` (`at`);--> statement-breakpoint
CREATE TABLE `feed_hosts` (
	`host` text PRIMARY KEY NOT NULL,
	`reported_at` integer NOT NULL,
	`state` text NOT NULL,
	`told_at` integer
);
--> statement-breakpoint
CREATE TABLE `feed_lease` (
	`id` integer PRIMARY KEY NOT NULL,
	`holder` text NOT NULL,
	`number` integer NOT NULL,
	`since` integer NOT NULL,
	`renewed_at` integer NOT NULL,
	`published_at` integer,
	`ready` integer DEFAULT 0 NOT NULL
);
