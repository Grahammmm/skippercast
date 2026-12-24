-- Payments through Stripe's hosted pages (shared/billing). A product copies this file in as its own next migration.
-- Ids, amounts, times and results only: never a card or bank number, a name or an email.

-- One row per page we open and per charge of a saved method, written before Stripe is asked.
CREATE TABLE billing_item (
  id TEXT PRIMARY KEY,           -- "row" in Stripe's metadata: ours for a page, the product's own row id for a charge
  order_id TEXT NOT NULL,        -- the product's own
  kind TEXT NOT NULL CHECK (kind IN ('save', 'pay', 'charge')),
  amount INTEGER NOT NULL,       -- cents; 0 for 'save'
  currency TEXT NOT NULL,
  -- 'asking': sent, answer not known. 'pending': on its way. 'unsent': Stripe never got it, or turned the call down.
  -- 'unknown': a charge still without an answer when its key grew too old to use again.
  -- 'late': paid when its place had already been given back, so it is refunded.
  state TEXT NOT NULL CHECK (state IN ('asking', 'open', 'pending', 'saved', 'paid', 'failed', 'unsent', 'unknown', 'expired', 'late')),
  attempt INTEGER NOT NULL DEFAULT 1, -- the product's count: the first charge, then one more after each decline
  tries INTEGER NOT NULL DEFAULT 1,   -- ours: a charge's key. It goes up only once the try before is known to have taken nothing
  tried_at INTEGER NOT NULL,     -- no later than the key's first use
  request TEXT,                  -- exactly what is sent, stored first. Null while 'asking': nothing was sent. Gone once answered
  closes_at INTEGER,             -- pages only: Stripe closes it then, whatever happens here
  hold_until INTEGER,            -- 'pay' only
  given_back INTEGER NOT NULL DEFAULT 0, -- 1 once a paid place is back on sale
  session_id TEXT UNIQUE,        -- this and the next three are Stripe's ids
  payment_id TEXT UNIQUE,
  customer_id TEXT,
  method_id TEXT,
  url TEXT,                      -- Stripe's page
  problem TEXT,                  -- why it failed, in Stripe's one word
  CHECK ((kind = 'save' AND amount = 0) OR (kind <> 'save' AND amount > 0)),
  CHECK (kind <> 'pay' OR hold_until IS NOT NULL),
  CHECK (kind = 'charge' OR closes_at IS NOT NULL)
);
--> statement-breakpoint
-- An order has one page at a time, and is paid once.
CREATE UNIQUE INDEX billing_one_page ON billing_item (order_id)
  WHERE kind <> 'charge' AND (state IN ('asking', 'open', 'pending') OR (kind = 'pay' AND state = 'paid'));
--> statement-breakpoint
CREATE INDEX billing_item_by_order ON billing_item (order_id);
--> statement-breakpoint
CREATE INDEX billing_item_by_state ON billing_item (state);
--> statement-breakpoint

CREATE TABLE billing_refund (
  id TEXT PRIMARY KEY,           -- the product's own, and its key at Stripe; or Stripe's id if it was made in Stripe's dashboard
  item_id TEXT NOT NULL REFERENCES billing_item (id),
  amount INTEGER NOT NULL CHECK (amount > 0),
  -- 'waiting': not sent yet. 'owed': Stripe turned it down, or the bank sent it back. It counts as not given back.
  state TEXT NOT NULL CHECK (state IN ('waiting', 'asking', 'pending', 'done', 'unknown', 'owed')),
  tried_at INTEGER NOT NULL DEFAULT 0,
  refund_id TEXT UNIQUE,         -- Stripe's
  problem TEXT
);
--> statement-breakpoint
CREATE INDEX billing_refund_by_item ON billing_refund (item_id);
--> statement-breakpoint
CREATE INDEX billing_refund_by_state ON billing_refund (state);
--> statement-breakpoint

CREATE TABLE billing_dispute (
  id TEXT PRIMARY KEY,           -- Stripe's
  item_id TEXT NOT NULL REFERENCES billing_item (id),
  amount INTEGER NOT NULL,
  status TEXT NOT NULL           -- Stripe's word
);
--> statement-breakpoint

-- What the product has still to be told. The key names what happened to which object, so a repeat adds nothing.
CREATE TABLE billing_news (
  key TEXT PRIMARY KEY,
  what TEXT NOT NULL,
  order_id TEXT,
  row_id TEXT,
  refund TEXT,
  stripe_id TEXT,
  amount INTEGER,
  currency TEXT,
  problem TEXT,
  time INTEGER,                  -- 'unknown': from when a person can free it. 'stuck': when Stripe was first asked
  at INTEGER NOT NULL,
  telling_at INTEGER,            -- a run is telling the product now, so another leaves it alone
  told_at INTEGER
);
--> statement-breakpoint
CREATE INDEX billing_news_to_tell ON billing_news (at) WHERE told_at IS NULL;
--> statement-breakpoint

-- One row from a restore until Stripe has been read. While it is there, nothing is written to Stripe, and only `run` changes a row.
CREATE TABLE billing_stop (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  restored_to INTEGER NOT NULL,  -- the time the database went back to
  stopped_at INTEGER NOT NULL,   -- reading waits until every write under way then has ended
  run INTEGER NOT NULL DEFAULT 0 -- the number of the newest run that reads Stripe: when it began. 0: none
);
