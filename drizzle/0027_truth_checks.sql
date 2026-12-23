CREATE TABLE `truth_checks` (
	`day` text PRIMARY KEY NOT NULL,
	`finished_at` text,
	`answered` integer,
	`total` integer,
	`green` integer,
	`misses` text,
	`ages` text,
	`message` text,
	`opened_at` text,
	`opened_by` text
);
