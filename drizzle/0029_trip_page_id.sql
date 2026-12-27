ALTER TABLE `trips` ADD `page_id` text;--> statement-breakpoint
ALTER TABLE `trips` ADD `page_kept` text;--> statement-breakpoint
CREATE UNIQUE INDEX `trip_page` ON `trips` (`page_id`);