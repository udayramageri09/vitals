-- Which version of the monitor's target a result belongs to. An older worker
-- doesn't know the column, so its results get 1.
--
-- "monitors" gets its column in the next migration, never in this transaction.
-- Saving a result locks check_results and then monitors, and applying one does it
-- the other way round. Holding both locks here could deadlock with a worker.
BEGIN;
-- New checks wait behind this, so rather fail than hold them up for long.
SET LOCAL lock_timeout = '5s';
ALTER TABLE "check_results" ADD COLUMN "target_version" INTEGER NOT NULL DEFAULT 1;
COMMIT;
