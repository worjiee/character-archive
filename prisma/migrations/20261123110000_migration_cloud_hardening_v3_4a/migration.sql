ALTER TABLE "RemoteMigrationSession"
  ADD COLUMN "batchQuota" INTEGER NOT NULL DEFAULT 64,
  ADD COLUMN "batchesReserved" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "workerCheckpoint" JSONB;

ALTER TABLE "RemoteMigrationSession"
  ADD CONSTRAINT "RemoteMigrationSession_batch_quota_check"
  CHECK ("batchQuota" > 0 AND "batchesReserved" >= 0 AND "batchesReserved" <= "batchQuota");

ALTER TABLE "MigrationUpload"
  ADD COLUMN "providerUploadId" VARCHAR(512),
  ADD COLUMN "uploadMode" VARCHAR(32);

CREATE TABLE "MigrationSessionLease" (
  "sessionId" TEXT NOT NULL,
  "leaseOwner" VARCHAR(128) NOT NULL,
  "attempt" INTEGER NOT NULL DEFAULT 1,
  "acquiredAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "heartbeatAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "expiresAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "MigrationSessionLease_pkey" PRIMARY KEY ("sessionId"),
  CONSTRAINT "MigrationSessionLease_sessionId_fkey" FOREIGN KEY ("sessionId") REFERENCES "RemoteMigrationSession"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE INDEX "MigrationSessionLease_expiresAt_idx" ON "MigrationSessionLease"("expiresAt");

CREATE TABLE "MigrationCleanupLease" (
  "leaseKey" VARCHAR(64) NOT NULL,
  "leaseOwner" VARCHAR(128) NOT NULL,
  "attempt" INTEGER NOT NULL DEFAULT 1,
  "acquiredAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "heartbeatAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "expiresAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "MigrationCleanupLease_pkey" PRIMARY KEY ("leaseKey")
);

CREATE INDEX "MigrationCleanupLease_expiresAt_idx" ON "MigrationCleanupLease"("expiresAt");
