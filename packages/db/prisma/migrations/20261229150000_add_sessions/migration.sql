-- Who is signed in. The token itself is only in the user's cookie. This has its
-- hash, so a copy of the database can't be used to sign in.
BEGIN;
-- The foreign key locks "users" for a moment.
SET LOCAL lock_timeout = '5s';

CREATE TABLE "sessions" (
    "token_hash" BYTEA NOT NULL,
    "user_id" INTEGER NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expires_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "sessions_pkey" PRIMARY KEY ("token_hash")
);

CREATE INDEX "sessions_user_id_idx" ON "sessions"("user_id");
CREATE INDEX "sessions_expires_at_idx" ON "sessions"("expires_at");

ALTER TABLE "sessions" ADD CONSTRAINT "sessions_user_id_fkey"
    FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Listed in schema.prisma, because Prisma can't express it. A SHA-256 hash has
-- 32 bytes, so a token that is saved by mistake is refused.
ALTER TABLE "sessions" ADD CONSTRAINT "sessions_token_hash_check"
    CHECK (octet_length("token_hash") = 32);

COMMIT;
