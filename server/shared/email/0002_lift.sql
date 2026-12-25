-- So that a stop can be lifted (liftStop in status.ts). A product copies this file in as its own next migration.

-- Rises with everything new that stops the address. A lift asks for the number it began with, so a stop that comes in
-- meanwhile stands. A lifted row stays, with the reason 'lifted'.
ALTER TABLE email_stop ADD COLUMN news INTEGER NOT NULL DEFAULT 0;

-- Which of Postmark's bounces and complaints have stopped which address. One that is read again is no news.
CREATE TABLE email_stopped_by (
  bounce INTEGER NOT NULL,       -- Postmark's id
  address_hash TEXT NOT NULL,
  scope TEXT NOT NULL,
  PRIMARY KEY (bounce, address_hash, scope)
) WITHOUT ROWID;

-- What came in before this is no news either.
INSERT INTO email_stopped_by (bounce, address_hash, scope)
  SELECT b.id, email.address_hash, IIF(email.bulk, 'bulk', 'all') FROM email_bounce b JOIN email ON email.id = b.email_id;
-- An address may also have had bounces that we never matched to an email, and nobody kept their ids. So if anything is stopped,
-- the timer reads them all again and notes every id. Until it has, nothing is lifted. A stop's time is when we read of it, which
-- may be long after the bounce. So this starts at December 1, 2026, before any product had sent an email with this module.
UPDATE email_sweep SET turn = turn + 1, read_to = MIN(read_to, 1796083200000)
  WHERE EXISTS (SELECT 1 FROM email_stop WHERE scope = 'all');
