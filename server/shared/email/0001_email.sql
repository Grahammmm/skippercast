-- Email sent through Postmark (shared/email). A product copies this file in as its own next migration.

-- One row per email, written before anything is sent. It never holds an address or a word of the email.
CREATE TABLE email (
  id TEXT PRIMARY KEY,           -- made from the product's own key, so the same key never sends twice; Postmark has it too
  kind TEXT NOT NULL,            -- one of the product's own
  bulk INTEGER NOT NULL,         -- 1 if an unsubscribe stops it
  about TEXT,                    -- the product's own id for whom or what it concerns
  address_hash TEXT NOT NULL,    -- keyed hash, never the address
  -- 'waiting' for its next try, 'sending' until we know whether it went, then 'sent', 'stopped', 'failed' or 'unknown'
  state TEXT NOT NULL DEFAULT 'waiting',
  kept INTEGER NOT NULL DEFAULT 0, -- 1 while the product's store may hold its address and words
  removed_at INTEGER,            -- when they were first removed; it happens once more an hour later, and then kept is 0
  attempts INTEGER NOT NULL DEFAULT 0,
  tried_at INTEGER,
  due_at INTEGER NOT NULL,       -- the next try; while 'sending' or 'unknown', when to ask Postmark whether it went
  sent_at INTEGER,
  message_id TEXT UNIQUE,        -- Postmark's
  problem TEXT,                  -- why it didn't arrive, in one word
  reported_at INTEGER            -- when the product took the problem over
);
CREATE INDEX email_by_state ON email (state, due_at);
CREATE INDEX email_to_report ON email (id) WHERE problem IS NOT NULL AND reported_at IS NULL;
CREATE INDEX email_to_forget ON email (id) WHERE kept = 1;

CREATE TABLE email_bounce (
  id INTEGER PRIMARY KEY,        -- Postmark's, so a repeat adds nothing
  email_id TEXT NOT NULL REFERENCES email (id),
  type TEXT NOT NULL,
  at INTEGER NOT NULL
);

-- How far each stream's bounces have been read.
CREATE TABLE email_sweep (
  stream TEXT PRIMARY KEY,
  read_to INTEGER NOT NULL,
  alerted_at INTEGER,            -- when the product was told that this stands still
  turn INTEGER NOT NULL DEFAULT 0, -- rises each time it has to go back, so a sweep that began before that can't move it on
  swept INTEGER NOT NULL DEFAULT 0 -- the newest turn in which a sweep read to the end
);

-- Addresses we don't send to: 'bulk' after an unsubscribe, or a hard bounce or complaint about a bulk email; 'all' after
-- one about any other.
CREATE TABLE email_stop (
  address_hash TEXT NOT NULL,
  scope TEXT NOT NULL CHECK (scope IN ('all', 'bulk')),
  reason TEXT NOT NULL,
  at INTEGER NOT NULL,
  PRIMARY KEY (address_hash, scope)
);

-- The newest restore (restore.ts). From its first call until ended_at is set nothing is sent. The row then stays, so a call
-- left over from an older restore can tell that it is the older one.
CREATE TABLE email_restore (
  only_row INTEGER PRIMARY KEY CHECK (only_row = 1),
  number INTEGER NOT NULL,        -- each restore's is higher than the last one's
  began_at INTEGER NOT NULL,
  ended_at INTEGER
);
