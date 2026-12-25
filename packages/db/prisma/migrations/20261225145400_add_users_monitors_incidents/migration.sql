-- CreateEnum
CREATE TYPE "monitor_type" AS ENUM ('http', 'tls', 'dns', 'tcp');

-- CreateTable
CREATE TABLE "users" (
    "id" SERIAL NOT NULL,
    "github_id" BIGINT NOT NULL,
    "login" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "users_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "monitors" (
    "id" SERIAL NOT NULL,
    "user_id" INTEGER NOT NULL,
    "name" TEXT NOT NULL,
    "type" "monitor_type" NOT NULL,
    "target" TEXT NOT NULL,
    "interval_seconds" INTEGER NOT NULL DEFAULT 30,
    "timeout_ms" INTEGER NOT NULL DEFAULT 10000,
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "monitors_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "incidents" (
    "id" SERIAL NOT NULL,
    "monitor_id" INTEGER NOT NULL,
    "opened_at" TIMESTAMPTZ(3) NOT NULL,
    "closed_at" TIMESTAMPTZ(3),
    "cause" TEXT NOT NULL,

    CONSTRAINT "incidents_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "users_github_id_key" ON "users"("github_id");

-- CreateIndex
CREATE INDEX "monitors_user_id_idx" ON "monitors"("user_id");

-- CreateIndex
CREATE INDEX "incidents_monitor_id_opened_at_idx" ON "incidents"("monitor_id", "opened_at");

-- AddForeignKey
ALTER TABLE "monitors" ADD CONSTRAINT "monitors_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "incidents" ADD CONSTRAINT "incidents_monitor_id_fkey" FOREIGN KEY ("monitor_id") REFERENCES "monitors"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Written by hand from here on: Prisma can't express these rules. They are
-- listed in schema.prisma.
ALTER TABLE "monitors"
    ADD CONSTRAINT "monitors_interval_check"
        CHECK ("interval_seconds" BETWEEN 30 AND 86400),
    ADD CONSTRAINT "monitors_timeout_check"
        CHECK ("timeout_ms" BETWEEN 1000 AND 30000
            AND "timeout_ms" < "interval_seconds" * 1000);

ALTER TABLE "incidents"
    ADD CONSTRAINT "incidents_closed_after_opened_check"
        CHECK ("closed_at" >= "opened_at");

-- At most one open incident per monitor.
CREATE UNIQUE INDEX "incidents_one_open_key"
    ON "incidents" ("monitor_id") WHERE "closed_at" IS NULL;
