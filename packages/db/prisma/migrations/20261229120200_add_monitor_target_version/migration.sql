-- Goes up by one each time the target is changed.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE "monitors" ADD COLUMN "target_version" INTEGER NOT NULL DEFAULT 1;
COMMIT;
