-- True once a check has succeeded. Nobody knows that for the monitors that
-- already have a state, so they count as having worked. New ones start as false.
ALTER TABLE "monitor_states" ADD COLUMN "was_up" BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE "monitor_states" ALTER COLUMN "was_up" SET DEFAULT false;
