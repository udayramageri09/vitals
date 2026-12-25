-- CreateTable
-- PARTITION BY is added by hand. The table starts with no partitions, so it
-- accepts no rows until the partition job has run.
CREATE TABLE "check_results" (
    "monitor_id" INTEGER NOT NULL,
    "scheduled_at" TIMESTAMPTZ(3) NOT NULL,
    "started_at" TIMESTAMPTZ(3) NOT NULL,
    "ok" BOOLEAN NOT NULL,
    "failure_reason" TEXT,
    "total_ms" INTEGER NOT NULL,
    "dns_ms" INTEGER,
    "tcp_ms" INTEGER,
    "tls_ms" INTEGER,
    "ttfb_ms" INTEGER,
    "status_code" SMALLINT,
    "cert_expires_at" TIMESTAMPTZ(3),

    CONSTRAINT "check_results_pkey" PRIMARY KEY ("monitor_id","scheduled_at")
) PARTITION BY RANGE ("scheduled_at");

-- AddForeignKey
ALTER TABLE "check_results" ADD CONSTRAINT "check_results_monitor_id_fkey" FOREIGN KEY ("monitor_id") REFERENCES "monitors"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Written by hand from here on, and listed in schema.prisma.
ALTER TABLE "check_results"
    ADD CONSTRAINT "check_results_failure_reason_check"
        CHECK ("ok" = ("failure_reason" IS NULL));
