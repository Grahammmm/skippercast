CREATE TABLE `advisor_trip_outcomes` (
	`id` text PRIMARY KEY NOT NULL,
	`contact_id` text NOT NULL,
	`port` text NOT NULL,
	`trip_date` text NOT NULL,
	`angler` text NOT NULL,
	`result` text,
	`created_at` text NOT NULL,
	`answered_at` text
);
--> statement-breakpoint
CREATE UNIQUE INDEX `trip_outcome_day` ON `advisor_trip_outcomes` (`contact_id`,`port`,`trip_date`);--> statement-breakpoint
CREATE INDEX `trip_outcome_contact` ON `advisor_trip_outcomes` (`contact_id`,`trip_date`);