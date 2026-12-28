-- Charges the product has called off (callOff in shared/billing). A product copies this file in as its own next migration.
CREATE TABLE billing_off (
  id TEXT PRIMARY KEY,           -- the charge's row, which may not exist yet, or ever
  at INTEGER NOT NULL
);
