CREATE TABLE `plan_link` (
	`id` text PRIMARY KEY NOT NULL,
	`order_id` text NOT NULL,
	`expires_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `plan_link_order` ON `plan_link` (`order_id`);--> statement-breakpoint
ALTER TABLE `plan_message` ADD `mail` text;--> statement-breakpoint
ALTER TABLE `plan_order` ADD `covers_months` integer;--> statement-breakpoint
ALTER TABLE `plan_order` ADD `renews` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `plan_order` ADD `renew_ended_at` integer;--> statement-breakpoint
ALTER TABLE `plan_order` ADD `renew_ended_why` text;--> statement-breakpoint
ALTER TABLE `plan_order` ADD `renew_noted_at` integer;--> statement-breakpoint
ALTER TABLE `plan_order` ADD `first_order` text;--> statement-breakpoint
ALTER TABLE `plan_order` ADD `prior` text;--> statement-breakpoint
ALTER TABLE `plan_order` ADD `starts_at` integer;--> statement-breakpoint
ALTER TABLE `plan_order` ADD `open_until` integer;--> statement-breakpoint
ALTER TABLE `plan_order` ADD `looked_at` integer;--> statement-breakpoint
ALTER TABLE `plan_order` ADD `asked_at` integer;--> statement-breakpoint
ALTER TABLE `plan_order` ADD `kept` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
CREATE INDEX `plan_order_first` ON `plan_order` (`first_order`);--> statement-breakpoint
CREATE UNIQUE INDEX `plan_order_prior` ON `plan_order` (`prior`);--> statement-breakpoint
ALTER TABLE `plan_stop` ADD `noted_at` integer;