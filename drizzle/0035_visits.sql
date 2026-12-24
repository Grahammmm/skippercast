CREATE TABLE `score_day` (
	`day` text PRIMARY KEY NOT NULL,
	`spend_cents` integer,
	`minutes` integer
);
--> statement-breakpoint
CREATE TABLE `visit_total` (
	`day` text NOT NULL,
	`code` text NOT NULL,
	`page` text NOT NULL,
	`phone` text NOT NULL,
	`visits` integer NOT NULL,
	PRIMARY KEY(`day`, `code`, `page`, `phone`)
);
--> statement-breakpoint
CREATE TABLE `visit_way` (
	`day` text NOT NULL,
	`code` text NOT NULL,
	`way` text NOT NULL,
	`visits` integer NOT NULL,
	PRIMARY KEY(`day`, `code`, `way`)
);
--> statement-breakpoint
ALTER TABLE `plan_order` ADD `source` text;