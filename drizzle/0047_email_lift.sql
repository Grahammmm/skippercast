CREATE TABLE `email_stopped_by` (
	`bounce` integer NOT NULL,
	`address_hash` text NOT NULL,
	`scope` text NOT NULL,
	PRIMARY KEY(`bounce`, `address_hash`, `scope`)
);
--> statement-breakpoint
ALTER TABLE `email_stop` ADD `news` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
INSERT INTO email_stopped_by (bounce, address_hash, scope)
  SELECT b.id, email.address_hash, IIF(email.bulk, 'bulk', 'all') FROM email_bounce b JOIN email ON email.id = b.email_id;--> statement-breakpoint
UPDATE email_sweep SET turn = turn + 1, read_to = MIN(read_to, 1796083200000)
  WHERE EXISTS (SELECT 1 FROM email_stop WHERE scope = 'all');
