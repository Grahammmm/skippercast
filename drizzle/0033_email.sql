CREATE TABLE `email_bounce` (
	`id` integer PRIMARY KEY NOT NULL,
	`email_id` text NOT NULL,
	`type` text NOT NULL,
	`at` integer NOT NULL,
	FOREIGN KEY (`email_id`) REFERENCES `email`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE TABLE `email_restore` (
	`only_row` integer PRIMARY KEY NOT NULL,
	`number` integer NOT NULL,
	`began_at` integer NOT NULL,
	`ended_at` integer,
	CONSTRAINT "email_restore_one" CHECK(only_row = 1)
);
--> statement-breakpoint
CREATE TABLE `email_stop` (
	`address_hash` text NOT NULL,
	`scope` text NOT NULL,
	`reason` text NOT NULL,
	`at` integer NOT NULL,
	PRIMARY KEY(`address_hash`, `scope`),
	CONSTRAINT "email_stop_scope" CHECK(scope IN ('all', 'bulk'))
);
--> statement-breakpoint
CREATE TABLE `email_sweep` (
	`stream` text PRIMARY KEY NOT NULL,
	`read_to` integer NOT NULL,
	`alerted_at` integer,
	`turn` integer DEFAULT 0 NOT NULL,
	`swept` integer DEFAULT 0 NOT NULL
);
--> statement-breakpoint
CREATE TABLE `email` (
	`id` text PRIMARY KEY NOT NULL,
	`kind` text NOT NULL,
	`bulk` integer NOT NULL,
	`about` text,
	`address_hash` text NOT NULL,
	`state` text DEFAULT 'waiting' NOT NULL,
	`kept` integer DEFAULT 0 NOT NULL,
	`removed_at` integer,
	`attempts` integer DEFAULT 0 NOT NULL,
	`tried_at` integer,
	`due_at` integer NOT NULL,
	`sent_at` integer,
	`message_id` text,
	`problem` text,
	`reported_at` integer
);
--> statement-breakpoint
CREATE UNIQUE INDEX `email_message_id` ON `email` (`message_id`);--> statement-breakpoint
CREATE INDEX `email_by_state` ON `email` (`state`,`due_at`);--> statement-breakpoint
CREATE INDEX `email_to_report` ON `email` (`id`) WHERE problem IS NOT NULL AND reported_at IS NULL;--> statement-breakpoint
CREATE INDEX `email_to_forget` ON `email` (`id`) WHERE kept = 1;