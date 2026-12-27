-- Where a run that had no more room stopped (shared/billing/turns.ts). A product copies this file in as its own next migration.
CREATE TABLE billing_turn (
  name TEXT PRIMARY KEY,         -- which round
  list INTEGER NOT NULL,         -- which of its lists
  after NOT NULL                 -- the last one done: a row's number, or Stripe's id
);
