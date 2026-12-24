ALTER TABLE `trip_remedy` ADD `order_id` text;--> statement-breakpoint
CREATE INDEX `trip_remedy_open` ON `trip_remedy` (`owner`) WHERE done_at IS NULL;