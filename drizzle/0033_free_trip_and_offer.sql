CREATE TABLE `free_trip` (
	`owner` text PRIMARY KEY NOT NULL,
	`trip_id` text NOT NULL,
	`began_at` text,
	`given` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `offer_answer` (
	`owner` text NOT NULL,
	`trip_id` text NOT NULL,
	`why` text,
	`at` text NOT NULL,
	PRIMARY KEY(`owner`, `trip_id`)
);
