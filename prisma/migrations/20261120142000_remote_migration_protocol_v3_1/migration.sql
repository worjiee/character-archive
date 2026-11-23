-- CreateEnum
CREATE TYPE "MigrationScope" AS ENUM ('SESSION_CREATE', 'BATCH_REGISTER', 'UPLOAD_AUTHORIZE', 'BATCH_SEAL', 'STATUS_READ', 'RECONCILIATION_READ', 'SESSION_FINALIZE', 'SESSION_CANCEL');

-- CreateEnum
CREATE TYPE "RemoteMigrationSessionStatus" AS ENUM ('ACTIVE', 'PAUSED', 'COMPLETED', 'FAILED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "MigrationBatchState" AS ENUM ('REGISTERED', 'UPLOADING', 'SEALED', 'VERIFYING', 'PERSISTING', 'COMMITTED', 'PAUSED', 'RETRYABLE', 'FAILED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "MigrationUploadKind" AS ENUM ('BUNDLE', 'ARTWORK', 'REPAIR');

-- CreateEnum
CREATE TYPE "MigrationUploadState" AS ENUM ('REGISTERED', 'UPLOADING', 'SEALED', 'VERIFIED', 'FAILED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "MigrationAuditOutcome" AS ENUM ('ALLOWED', 'DENIED', 'CONFLICT');

-- CreateTable
CREATE TABLE "MigrationCredential" (
    "id" TEXT NOT NULL,
    "label" VARCHAR(120) NOT NULL,
    "publicKeySpki" BYTEA NOT NULL,
    "keyFingerprint" VARCHAR(64) NOT NULL,
    "scopes" "MigrationScope"[] NOT NULL DEFAULT ARRAY[]::"MigrationScope"[],
    "allowedPlatform" "SourcePlatform" NOT NULL DEFAULT 'JANITOR_AI',
    "notBefore" TIMESTAMP(3) NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "revokedAt" TIMESTAMP(3),
    "maxSessionRecords" BIGINT NOT NULL,
    "maxSessionBytes" BIGINT NOT NULL,
    "maxBatchRecords" INTEGER NOT NULL DEFAULT 2000,
    "maxBatchBytes" BIGINT NOT NULL DEFAULT 1073741824,
    "maxRequestBytes" INTEGER NOT NULL DEFAULT 262144,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "MigrationCredential_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "RemoteMigrationSession" (
    "id" TEXT NOT NULL,
    "credentialId" TEXT NOT NULL,
    "clientSessionId" VARCHAR(96) NOT NULL,
    "protocolVersion" INTEGER NOT NULL,
    "sourcePlatform" "SourcePlatform" NOT NULL DEFAULT 'JANITOR_AI',
    "sourceContract" VARCHAR(96) NOT NULL,
    "sourceContractVersion" INTEGER NOT NULL,
    "sourceFingerprint" VARCHAR(64) NOT NULL,
    "status" "RemoteMigrationSessionStatus" NOT NULL DEFAULT 'ACTIVE',
    "recordQuota" BIGINT NOT NULL,
    "byteQuota" BIGINT NOT NULL,
    "recordsReserved" BIGINT NOT NULL DEFAULT 0,
    "bytesReserved" BIGINT NOT NULL DEFAULT 0,
    "ingestionRunId" TEXT,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "lastActivityAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "RemoteMigrationSession_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "MigrationBatch" (
    "id" TEXT NOT NULL,
    "sessionId" TEXT NOT NULL,
    "clientBatchId" VARCHAR(96) NOT NULL,
    "sequence" INTEGER NOT NULL,
    "manifestSha256" VARCHAR(64) NOT NULL,
    "payloadSha256" VARCHAR(64) NOT NULL,
    "state" "MigrationBatchState" NOT NULL DEFAULT 'REGISTERED',
    "resumeState" "MigrationBatchState",
    "recordCount" INTEGER NOT NULL,
    "declaredBytes" BIGINT NOT NULL,
    "manifest" JSONB NOT NULL,
    "failureCode" VARCHAR(96),
    "sealedAt" TIMESTAMP(3),
    "committedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "MigrationBatch_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "MigrationBatchLease" (
    "batchId" TEXT NOT NULL,
    "leaseOwner" VARCHAR(128) NOT NULL,
    "attempt" INTEGER NOT NULL DEFAULT 1,
    "acquiredAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "heartbeatAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "MigrationBatchLease_pkey" PRIMARY KEY ("batchId")
);

-- CreateTable
CREATE TABLE "MigrationUpload" (
    "id" TEXT NOT NULL,
    "batchId" TEXT NOT NULL,
    "clientUploadId" VARCHAR(96) NOT NULL,
    "kind" "MigrationUploadKind" NOT NULL,
    "state" "MigrationUploadState" NOT NULL DEFAULT 'REGISTERED',
    "stagingKey" VARCHAR(512) NOT NULL,
    "declaredSha256" VARCHAR(64) NOT NULL,
    "declaredByteLength" BIGINT NOT NULL,
    "declaredMediaType" VARCHAR(64),
    "verifiedSha256" VARCHAR(64),
    "verifiedByteLength" BIGINT,
    "verifiedMediaType" VARCHAR(64),
    "finalStorageKey" VARCHAR(512),
    "failureCode" VARCHAR(96),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "sealedAt" TIMESTAMP(3),
    "verifiedAt" TIMESTAMP(3),

    CONSTRAINT "MigrationUpload_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "MigrationRequestNonce" (
    "credentialId" TEXT NOT NULL,
    "nonceHash" VARCHAR(64) NOT NULL,
    "requestIdHash" VARCHAR(64) NOT NULL,
    "signedAt" TIMESTAMP(3) NOT NULL,
    "seenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "MigrationRequestNonce_pkey" PRIMARY KEY ("credentialId","nonceHash")
);

-- CreateTable
CREATE TABLE "MigrationAuditEvent" (
    "id" TEXT NOT NULL,
    "credentialId" TEXT,
    "credentialKeyHash" VARCHAR(64) NOT NULL,
    "sessionId" TEXT,
    "batchId" TEXT,
    "action" VARCHAR(64) NOT NULL,
    "outcome" "MigrationAuditOutcome" NOT NULL,
    "reasonCode" VARCHAR(96),
    "requestIdHash" VARCHAR(64),
    "metadata" JSONB NOT NULL,
    "occurredAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "MigrationAuditEvent_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "MigrationCredential_keyFingerprint_key" ON "MigrationCredential"("keyFingerprint");

-- CreateIndex
CREATE INDEX "MigrationCredential_revokedAt_expiresAt_idx" ON "MigrationCredential"("revokedAt", "expiresAt");

-- CreateIndex
CREATE UNIQUE INDEX "RemoteMigrationSession_ingestionRunId_key" ON "RemoteMigrationSession"("ingestionRunId");

-- CreateIndex
CREATE INDEX "RemoteMigrationSession_credentialId_status_idx" ON "RemoteMigrationSession"("credentialId", "status");

-- CreateIndex
CREATE INDEX "RemoteMigrationSession_status_lastActivityAt_idx" ON "RemoteMigrationSession"("status", "lastActivityAt");

-- CreateIndex
CREATE UNIQUE INDEX "RemoteMigrationSession_credentialId_clientSessionId_key" ON "RemoteMigrationSession"("credentialId", "clientSessionId");

-- CreateIndex
CREATE INDEX "MigrationBatch_sessionId_state_sequence_idx" ON "MigrationBatch"("sessionId", "state", "sequence");

-- CreateIndex
CREATE INDEX "MigrationBatch_state_updatedAt_idx" ON "MigrationBatch"("state", "updatedAt");

-- CreateIndex
CREATE UNIQUE INDEX "MigrationBatch_sessionId_clientBatchId_key" ON "MigrationBatch"("sessionId", "clientBatchId");

-- CreateIndex
CREATE UNIQUE INDEX "MigrationBatch_sessionId_sequence_key" ON "MigrationBatch"("sessionId", "sequence");

-- CreateIndex
CREATE INDEX "MigrationBatchLease_expiresAt_idx" ON "MigrationBatchLease"("expiresAt");

-- CreateIndex
CREATE UNIQUE INDEX "MigrationUpload_stagingKey_key" ON "MigrationUpload"("stagingKey");

-- CreateIndex
CREATE INDEX "MigrationUpload_batchId_state_idx" ON "MigrationUpload"("batchId", "state");

-- CreateIndex
CREATE INDEX "MigrationUpload_declaredSha256_idx" ON "MigrationUpload"("declaredSha256");

-- CreateIndex
CREATE UNIQUE INDEX "MigrationUpload_batchId_clientUploadId_key" ON "MigrationUpload"("batchId", "clientUploadId");

-- CreateIndex
CREATE INDEX "MigrationRequestNonce_expiresAt_idx" ON "MigrationRequestNonce"("expiresAt");

-- CreateIndex
CREATE UNIQUE INDEX "MigrationRequestNonce_credentialId_requestIdHash_key" ON "MigrationRequestNonce"("credentialId", "requestIdHash");

-- CreateIndex
CREATE INDEX "MigrationAuditEvent_credentialId_occurredAt_idx" ON "MigrationAuditEvent"("credentialId", "occurredAt");

-- CreateIndex
CREATE INDEX "MigrationAuditEvent_sessionId_occurredAt_idx" ON "MigrationAuditEvent"("sessionId", "occurredAt");

-- CreateIndex
CREATE INDEX "MigrationAuditEvent_batchId_occurredAt_idx" ON "MigrationAuditEvent"("batchId", "occurredAt");

-- CreateIndex
CREATE INDEX "MigrationAuditEvent_outcome_occurredAt_idx" ON "MigrationAuditEvent"("outcome", "occurredAt");

-- AddForeignKey
ALTER TABLE "RemoteMigrationSession" ADD CONSTRAINT "RemoteMigrationSession_credentialId_fkey" FOREIGN KEY ("credentialId") REFERENCES "MigrationCredential"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RemoteMigrationSession" ADD CONSTRAINT "RemoteMigrationSession_ingestionRunId_fkey" FOREIGN KEY ("ingestionRunId") REFERENCES "IngestionRun"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "MigrationBatch" ADD CONSTRAINT "MigrationBatch_sessionId_fkey" FOREIGN KEY ("sessionId") REFERENCES "RemoteMigrationSession"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "MigrationBatchLease" ADD CONSTRAINT "MigrationBatchLease_batchId_fkey" FOREIGN KEY ("batchId") REFERENCES "MigrationBatch"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "MigrationUpload" ADD CONSTRAINT "MigrationUpload_batchId_fkey" FOREIGN KEY ("batchId") REFERENCES "MigrationBatch"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "MigrationRequestNonce" ADD CONSTRAINT "MigrationRequestNonce_credentialId_fkey" FOREIGN KEY ("credentialId") REFERENCES "MigrationCredential"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "MigrationAuditEvent" ADD CONSTRAINT "MigrationAuditEvent_credentialId_fkey" FOREIGN KEY ("credentialId") REFERENCES "MigrationCredential"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "MigrationAuditEvent" ADD CONSTRAINT "MigrationAuditEvent_sessionId_fkey" FOREIGN KEY ("sessionId") REFERENCES "RemoteMigrationSession"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "MigrationAuditEvent" ADD CONSTRAINT "MigrationAuditEvent_batchId_fkey" FOREIGN KEY ("batchId") REFERENCES "MigrationBatch"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Fail closed if records are ever written outside the application service.
ALTER TABLE "MigrationCredential" ADD CONSTRAINT "MigrationCredential_limits_check" CHECK (
  "maxSessionRecords" > 0 AND "maxSessionBytes" > 0 AND
  "maxBatchRecords" > 0 AND "maxBatchBytes" > 0 AND "maxRequestBytes" > 0 AND
  "notBefore" < "expiresAt"
);
ALTER TABLE "RemoteMigrationSession" ADD CONSTRAINT "RemoteMigrationSession_quotas_check" CHECK (
  "recordQuota" > 0 AND "byteQuota" > 0 AND
  "recordsReserved" >= 0 AND "recordsReserved" <= "recordQuota" AND
  "bytesReserved" >= 0 AND "bytesReserved" <= "byteQuota"
);
ALTER TABLE "MigrationBatch" ADD CONSTRAINT "MigrationBatch_sizes_check" CHECK (
  "sequence" >= 0 AND "recordCount" > 0 AND "declaredBytes" > 0
);
ALTER TABLE "MigrationUpload" ADD CONSTRAINT "MigrationUpload_declared_size_check" CHECK ("declaredByteLength" > 0);
