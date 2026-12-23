CREATE TABLE `fleet_page_requests` (
	`id` text PRIMARY KEY NOT NULL,
	`vessel_id` text NOT NULL,
	`kind` text NOT NULL,
	`what` text,
	`reach` text,
	`source` text NOT NULL,
	`place` text,
	`sender_n` integer,
	`created_at` text NOT NULL,
	`due_at` text NOT NULL,
	`closed_at` text,
	`closed_by` text,
	`outcome` text
);
--> statement-breakpoint
CREATE INDEX `page_request_open` ON `fleet_page_requests` (`closed_at`,`due_at`);--> statement-breakpoint
CREATE INDEX `page_request_vessel` ON `fleet_page_requests` (`vessel_id`);--> statement-breakpoint
ALTER TABLE `fleet_vessels` ADD `page_yes_operator_id` text;