CREATE TABLE `trip_message` (
	`id` text PRIMARY KEY NOT NULL,
	`owner` text NOT NULL,
	`trip_id` text NOT NULL,
	`key` text NOT NULL,
	`try` integer NOT NULL,
	`kind` text NOT NULL,
	`at` integer NOT NULL,
	`push` text,
	`email` text,
	`text` text,
	`email_id` text,
	`text_id` text,
	`segments` integer NOT NULL,
	`found` text NOT NULL,
	`sending` integer
);
--> statement-breakpoint
CREATE INDEX `trip_message_owner` ON `trip_message` (`owner`,`at`);--> statement-breakpoint
CREATE INDEX `trip_message_trip` ON `trip_message` (`trip_id`);--> statement-breakpoint
CREATE INDEX `trip_message_text` ON `trip_message` (`text_id`);--> statement-breakpoint
CREATE INDEX `trip_message_email` ON `trip_message` (`email_id`);--> statement-breakpoint
CREATE TABLE `trip_remedy` (
	`id` text PRIMARY KEY NOT NULL,
	`owner` text NOT NULL,
	`trip_id` text NOT NULL,
	`remedy` text NOT NULL,
	`created_at` text NOT NULL,
	`done_at` text
);
--> statement-breakpoint
CREATE INDEX `trip_remedy_owner` ON `trip_remedy` (`owner`);--> statement-breakpoint
ALTER TABLE `trips` ADD `saved_at` text;