ALTER TABLE "MigrationBatch"
  ADD COLUMN "verifiedAt" TIMESTAMP(3),
  ADD COLUMN "verificationSummary" JSONB;

ALTER TABLE "MigrationUpload"
  ADD COLUMN "authorizationExpiresAt" TIMESTAMP(3),
  ADD COLUMN "receivedBytes" BIGINT NOT NULL DEFAULT 0,
  ADD COLUMN "completedAt" TIMESTAMP(3);

CREATE TABLE "MigrationRateLimitBucket" (
  "credentialId" TEXT NOT NULL,
  "windowStart" TIMESTAMP(3) NOT NULL,
  "requestCount" INTEGER NOT NULL DEFAULT 0,
  "byteCount" BIGINT NOT NULL DEFAULT 0,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "MigrationRateLimitBucket_pkey" PRIMARY KEY ("credentialId", "windowStart"),
  CONSTRAINT "MigrationRateLimitBucket_credentialId_fkey" FOREIGN KEY ("credentialId") REFERENCES "MigrationCredential"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE INDEX "MigrationRateLimitBucket_windowStart_idx" ON "MigrationRateLimitBucket"("windowStart");

ALTER TABLE "MigrationUpload"
  ADD CONSTRAINT "MigrationUpload_receivedBytes_check" CHECK ("receivedBytes" >= 0 AND "receivedBytes" <= "declaredByteLength");
