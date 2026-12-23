CREATE TABLE `port_news` (
	`id` text PRIMARY KEY NOT NULL,
	`email` text NOT NULL,
	`port` text NOT NULL,
	`asked_at` text NOT NULL,
	`confirmed_at` text
);
--> statement-breakpoint
CREATE UNIQUE INDEX `port_news_address` ON `port_news` (`email`,`port`);