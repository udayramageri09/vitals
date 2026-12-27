ALTER TABLE "users" ADD COLUMN "monitor_limit" INTEGER NOT NULL DEFAULT 20;

-- Written by hand from here on, and listed in schema.prisma.
ALTER TABLE "users"
    ADD CONSTRAINT "users_monitor_limit_check" CHECK ("monitor_limit" >= 0);

-- Refuses a monitor that puts its user over their limit. Paused ones count.
CREATE FUNCTION "check_monitor_limit"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
    max_monitors INTEGER;
BEGIN
    -- The user stays the same, so nothing is added.
    IF TG_OP = 'UPDATE' AND NEW."user_id" = OLD."user_id" THEN
        RETURN NULL;
    END IF;
    -- At these levels, the count below would miss a monitor that another
    -- transaction saved while this one waited.
    IF current_setting('transaction_isolation')
        IN ('repeatable read', 'serializable') THEN
        RAISE EXCEPTION 'Monitors must be added at the level read committed.';
    END IF;

    -- One at a time per user: a second insert waits here until the first has
    -- ended. FOR UPDATE could cause a deadlock, because both already hold the
    -- weaker lock of the foreign key.
    SELECT "monitor_limit" INTO max_monitors FROM "users"
        WHERE "id" = NEW."user_id" FOR NO KEY UPDATE;
    -- A query of its own, so it sees what was saved during the wait.
    IF (SELECT count(*) FROM "monitors" WHERE "user_id" = NEW."user_id")
        > max_monitors THEN
        -- packages/db/src/monitor-limit.ts looks for this code.
        RAISE EXCEPTION 'User % can have at most % monitors.',
            NEW."user_id", max_monitors USING ERRCODE = 'VT001';
    END IF;
    RETURN NULL;
END $$;

-- AFTER, so that it counts all rows of an insert with several.
CREATE TRIGGER "monitors_limit_trigger"
    AFTER INSERT OR UPDATE OF "user_id" ON "monitors"
    FOR EACH ROW EXECUTE FUNCTION "check_monitor_limit"();
