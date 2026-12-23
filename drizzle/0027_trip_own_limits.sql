-- A limit may be blank: the three limit columns lose NOT NULL. Each is copied to a new column, then the new one takes its name. No table is dropped and
-- no trip is moved or deleted, so nothing that points at a trip can lose it. D1 applies a migration file whole or not at all; if it ever stopped
-- between two statements, every limit would still be in one of its two columns.
ALTER TABLE `trips` ADD `chop_limit` real;--> statement-breakpoint
ALTER TABLE `trips` ADD `morning_hour` integer;--> statement-breakpoint
ALTER TABLE `trips` ADD `wind_limit_0027` real;--> statement-breakpoint
ALTER TABLE `trips` ADD `gust_limit_0027` real;--> statement-breakpoint
ALTER TABLE `trips` ADD `sea_limit_0027` real;--> statement-breakpoint
UPDATE `trips` SET `wind_limit_0027`=`wind_limit`,`gust_limit_0027`=`gust_limit`,`sea_limit_0027`=`sea_limit`;--> statement-breakpoint
ALTER TABLE `trips` DROP COLUMN `wind_limit`;--> statement-breakpoint
ALTER TABLE `trips` RENAME COLUMN `wind_limit_0027` TO `wind_limit`;--> statement-breakpoint
ALTER TABLE `trips` DROP COLUMN `gust_limit`;--> statement-breakpoint
ALTER TABLE `trips` RENAME COLUMN `gust_limit_0027` TO `gust_limit`;--> statement-breakpoint
ALTER TABLE `trips` DROP COLUMN `sea_limit`;--> statement-breakpoint
ALTER TABLE `trips` RENAME COLUMN `sea_limit_0027` TO `sea_limit`;
