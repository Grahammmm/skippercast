-- Made-up people and trips for the staging copy (docs/staging.md). Nobody here is real, and nothing here was copied
-- from the live site. Runs after every deploy: it puts these rows back as they were, with dates in the coming days,
-- and touches no other row. Nobody can sign in as these people; to use the app, make a passkey on staging.
DELETE FROM delivery_receipts WHERE event_id IN (SELECT id FROM alert_events WHERE owner IN ('staging-person-1','staging-person-2','staging-person-3'));
DELETE FROM alert_events WHERE owner IN ('staging-person-1','staging-person-2','staging-person-3');
INSERT INTO users(id,created_at,display_name) VALUES
  ('staging-person-1','2026-12-01T16:00:00.000Z','Pat Madeup'),
  ('staging-person-2','2026-12-01T16:00:00.000Z','Casey Sample'),
  ('staging-person-3','2026-12-01T16:00:00.000Z','Robin Testwell')
ON CONFLICT(id) DO UPDATE SET display_name=excluded.display_name;
-- Dates are Pacific days: UTC less eight hours.
INSERT INTO trips(id,owner,region,point,species,date,start_hour,end_hour,wind_limit,gust_limit,sea_limit,enabled,created_at,boat_name,boat_sea,boat_wind,boat_chop_period,targets,status) VALUES
  ('staging-trip-1','staging-person-1','morro-bay','central','reef',date('now','-8 hours','+1 day'),7,13,15,20,6,1,'2026-12-01T16:00:00.000Z',NULL,1,1,6,'["reef"]','planned'),
  ('staging-trip-2','staging-person-1','morro-bay','south','halibut',date('now','-8 hours','+3 days'),6,12,12,18,5,1,'2026-12-01T16:00:00.000Z',NULL,NULL,NULL,NULL,'["halibut"]','planned'),
  ('staging-trip-3','staging-person-2','morro-bay','avila','reef',date('now','-8 hours','+2 days'),8,14,10,15,4,1,'2026-12-01T16:00:00.000Z',NULL,NULL,NULL,NULL,'["reef"]','planned'),
  ('staging-trip-4','staging-person-3','morro-bay','north','reef',date('now','-8 hours','+5 days'),7,15,20,25,8,0,'2026-12-01T16:00:00.000Z',NULL,NULL,NULL,NULL,'["reef"]','draft')
ON CONFLICT(id) DO UPDATE SET date=excluded.date,enabled=excluded.enabled,status=excluded.status,boat_name=excluded.boat_name,last_assessment=NULL,final_delivered_at=NULL;
-- What server/staging-outside.ts reads and writes: the letters that went no further, whose letters are refused, and made-up warnings.
CREATE TABLE IF NOT EXISTS staging_letters(id TEXT PRIMARY KEY,at INTEGER NOT NULL,address TEXT NOT NULL,subject TEXT NOT NULL,body TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS staging_deaf(address TEXT PRIMARY KEY);
CREATE TABLE IF NOT EXISTS staging_outside(url TEXT PRIMARY KEY,type TEXT NOT NULL,body TEXT NOT NULL,until INTEGER NOT NULL,run TEXT NOT NULL);
-- The marks of the proofs whose people and rows are still there (scripts/staging/watched.mjs).
CREATE TABLE IF NOT EXISTS staging_proof(run TEXT PRIMARY KEY,at INTEGER NOT NULL);
-- The marks of the erase proofs whose boats and rows are still there (scripts/staging/erase.mjs). A table of its own: the two proofs clear different things.
CREATE TABLE IF NOT EXISTS staging_erase(run TEXT PRIMARY KEY,at INTEGER NOT NULL);
-- The clock test: one person with one trip, saved once and never moved by a later deploy. It is checked every quarter
-- hour from 72 hours before its start, and server/staging.ts writes each check down.
CREATE TABLE IF NOT EXISTS staging_checks(owner TEXT NOT NULL,slot TEXT NOT NULL,at TEXT NOT NULL,PRIMARY KEY(owner,slot));
INSERT INTO users(id,created_at,display_name) VALUES('staging-clock','2026-12-01T16:00:00.000Z','Clock Test') ON CONFLICT(id) DO NOTHING;
INSERT INTO trips(id,owner,region,point,species,date,start_hour,end_hour,wind_limit,gust_limit,sea_limit,enabled,created_at,targets,status) VALUES
  ('staging-clock-1','staging-clock','morro-bay','central','reef',date('now','-8 hours','+4 days'),7,13,15,20,6,1,'2026-12-01T16:00:00.000Z','["reef"]','planned')
ON CONFLICT(id) DO NOTHING;
-- The 288 quarter hours before that trip's start are known beforehand: how many are over, how many of them have a
-- check that ended in that same quarter hour, and the first one without. The start is Pacific time, an hour nearer to
-- UTC from the second Sunday of March to the first one of November. The proof is 288 over, 288 checked and nothing missing.
-- last_claimed is the quarter hour the timer last began (server/trip-queue.ts). It is claimed before the messages are
-- sent, so it says that the timer ran, not that a check was queued: only checked says that.
DROP VIEW IF EXISTS staging_clock;
CREATE VIEW staging_clock AS
  WITH RECURSIVE t(begin) AS (SELECT unixepoch(date||'T'||printf('%02d',start_hour)||':00:00Z',CASE WHEN date>=date(substr(date,1,4)||'-03-08','weekday 0') AND date<date(substr(date,1,4)||'-11-01','weekday 0') THEN '+7 hours' ELSE '+8 hours' END)-72*3600 FROM trips WHERE id='staging-clock-1'),
  q(n,at) AS (SELECT 0,begin FROM t UNION ALL SELECT n+1,at+900 FROM q WHERE n<287),
  s AS (SELECT q.at,c.slot FROM q LEFT JOIN staging_checks c ON c.owner='staging-clock' AND unixepoch(c.slot)=q.at AND unixepoch(c.at)>=q.at AND unixepoch(c.at)<q.at+900 WHERE q.at+900<=unixepoch('now'))
  SELECT (SELECT count(*) FROM s) AS over,(SELECT count(slot) FROM s) AS checked,(SELECT datetime(min(at),'unixepoch') FROM s WHERE slot IS NULL) AS first_missing,(SELECT datetime(begin,'unixepoch') FROM t) AS starts,
    (SELECT value FROM job_state WHERE key='trip_checks.slot') AS last_claimed;
