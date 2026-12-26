-- CreateEnum
CREATE TYPE "monitor_status" AS ENUM ('up', 'suspect', 'down', 'recovering');

-- CreateEnum
CREATE TYPE "close_reason" AS ENUM ('recovered', 'paused');

-- CreateEnum
CREATE TYPE "notification_kind" AS ENUM ('down', 'up');

-- AlterTable
ALTER TABLE "check_results" ADD COLUMN     "is_recheck" BOOLEAN NOT NULL DEFAULT false;

-- AlterTable
ALTER TABLE "incidents" ADD COLUMN     "close_reason" "close_reason";

-- AlterTable
ALTER TABLE "users" ADD COLUMN     "telegram_chat_id" TEXT;

-- CreateTable
CREATE TABLE "monitor_states" (
    "monitor_id" INTEGER NOT NULL,
    "status" "monitor_status" NOT NULL,
    "since" TIMESTAMPTZ(3),
    "reason" TEXT,
    "last_scheduled_at" TIMESTAMPTZ(3) NOT NULL,
    "last_closed_at" TIMESTAMPTZ(3),
    "flapping" BOOLEAN NOT NULL DEFAULT false,

    CONSTRAINT "monitor_states_pkey" PRIMARY KEY ("monitor_id")
);

-- CreateTable
CREATE TABLE "notifications" (
    "id" SERIAL NOT NULL,
    "incident_id" INTEGER NOT NULL,
    "kind" "notification_kind" NOT NULL,
    "chat_id" TEXT NOT NULL,
    "text" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "next_attempt_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "sent_at" TIMESTAMPTZ(3),
    "failed_at" TIMESTAMPTZ(3),
    "last_error" TEXT,

    CONSTRAINT "notifications_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "notifications_incident_id_kind_key" ON "notifications"("incident_id", "kind");

-- AddForeignKey
ALTER TABLE "monitor_states" ADD CONSTRAINT "monitor_states_monitor_id_fkey" FOREIGN KEY ("monitor_id") REFERENCES "monitors"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_incident_id_fkey" FOREIGN KEY ("incident_id") REFERENCES "incidents"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Written by hand from here on, and listed in schema.prisma.
ALTER TABLE "users"
    ADD CONSTRAINT "users_telegram_chat_id_check"
        CHECK ("telegram_chat_id" ~ '^-?[0-9]+$');

ALTER TABLE "incidents"
    ADD CONSTRAINT "incidents_close_reason_check"
        CHECK ("close_reason" IS NULL OR "closed_at" IS NOT NULL);

ALTER TABLE "monitor_states"
    ADD CONSTRAINT "monitor_states_since_check"
        CHECK (("status" IN ('suspect', 'recovering')) = ("since" IS NOT NULL)),
    ADD CONSTRAINT "monitor_states_reason_check"
        CHECK (("status" = 'suspect') = ("reason" IS NOT NULL));

ALTER TABLE "notifications"
    ADD CONSTRAINT "notifications_one_end_check"
        CHECK ("sent_at" IS NULL OR "failed_at" IS NULL);

-- Only the messages that still have to be sent, so it stays small.
CREATE INDEX "notifications_waiting_idx"
    ON "notifications" ("next_attempt_at")
    WHERE "sent_at" IS NULL AND "failed_at" IS NULL;
